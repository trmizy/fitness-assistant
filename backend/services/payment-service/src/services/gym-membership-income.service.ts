import { Prisma } from '../generated/prisma';
import { prisma } from '../repositories/prisma';

/**
 * Phân tích cho chủ gym, chỉ đọc: sổ cái ví của gym ghi nó kiếm được bao nhiêu từ bán MEMBERSHIP, theo từng ngày lịch Việt Nam.
 *
 * Sổ cái là nguồn duy nhất: ở đây không gì biết tỷ lệ hoa hồng hay tính lại một phép chia. `settleContractPayment` đã ghi phần của gym (giá gộp trừ phần nền tảng) thành một khoản ghi có PENDING gắn
 * giao dịch thanh toán của membership, và mọi chuyển động sau đó của cùng số tiền (hoa hồng giới thiệu cho PT, release sang AVAILABLE, rút để hoàn, bổ sung kháng cáo) là một dòng khác của cùng ví gắn cùng giao dịch.
 * Nên với mỗi giao dịch, tổng ròng của MỌI chuyển động của ví gym trên nó là số gym thật sự giữ / nhận; cộng theo ngày thành chuỗi thu nhập ròng.
 *
 *   net                = SUM(credit - debit) các dòng ví gym trên giao dịch GYM_MEMBERSHIP, theo ngày VN của `created_at`.
 *                        Release PENDING -> AVAILABLE ròng ~0 trong ngày của nó (debit bucket pending và credit bucket available);
 *                        hoàn tiền / bổ sung kháng cáo hiện là số ÂM vào ngày xảy ra. Không bao giờ gồm khoản rút (đó là giao dịch WITHDRAWAL) hay phần hợp đồng PT (đó là giao dịch PT_CONTRACT).
 *   gymShare           = các khoản ghi có PENDING "gym share" = phần của gym trong giá lúc bán (giá trừ phần nền tảng).
 *   grossPrice         = số client đã trả cho cũng các lần bán đó (`payment_transactions.amount`).
 *   feeAtSale          = grossPrice - gymShare, lấy từ hai dữ kiện sổ cái/giao dịch ở trên (phần nền tảng lúc bán).
 *   referralCommission = các khoản debit PENDING "referral commission" = phần của gym chuyển cho PT giới thiệu.
 *   adjustments        = net - (gymShare - referralCommission): mọi thứ còn lại (rút để hoàn, hoàn lại clawback, bổ sung kháng cáo).
 *
 * Cố ý bỏ ra: nền tảng tự thu nợ từ thu nhập của gym (các chân "gym debt recovered from income"). Đó là việc thanh toán một khoản ứng trước đây, không phải bán membership, và dòng ví của nó tự nói vậy.
 *
 * Việc khớp mô tả phản chiếu wallet-entry-category.ts (`— gym share`, `— referral commission`, mảnh gym-debt); một test settle một membership thật qua settleContractPayment để câu chữ đổi sẽ lỗi ồn ào
 * thay vì lặng lẽ làm biểu đồ về 0.
 */

export const GYM_INCOME_TIME_ZONE = 'Asia/Ho_Chi_Minh';
/** Một lời gọi bao tối đa chừng này ngày sổ cái (gym-service giới hạn khoảng của nó 92 ngày tính cả hai đầu). */
export const GYM_INCOME_MAX_RANGE_MS = 93 * 24 * 60 * 60 * 1000;

const GYM_DEBT_FRAGMENT = '— gym debt recovered from income';

export interface GymIncomeDay {
  date: string;
  sales: number;
  grossPrice: number;
  gymShare: number;
  feeAtSale: number;
  referralCommission: number;
  adjustments: number;
  net: number;
}

export interface GymMembershipIncome {
  gymId: string;
  from: string;
  to: string;
  /** false = gym chưa có ví (chưa bán membership trả phí nào): mọi số bằng 0, không tạo gì. */
  walletFound: boolean;
  /** Chỉ những ngày có ít nhất một dòng, tăng dần. Caller tự điền 0 cho lịch của nó. */
  daily: GymIncomeDay[];
  totals: Omit<GymIncomeDay, 'date'>;
}

interface Row {
  day: string;
  sales: number;
  gross: number | null;
  gym_share: number | null;
  referral: number | null;
  net: number | null;
}

const num = (v: number | string | null | undefined): number => (v === null || v === undefined ? 0 : Number(v));
const round2 = (v: number): number => Math.round(v * 100) / 100;

function toDay(r: Row): GymIncomeDay {
  const grossPrice = num(r.gross);
  const gymShare = num(r.gym_share);
  const referralCommission = num(r.referral);
  const net = num(r.net);
  return {
    date: r.day,
    sales: num(r.sales),
    grossPrice,
    gymShare,
    feeAtSale: round2(grossPrice - gymShare),
    referralCommission,
    adjustments: round2(net - (gymShare - referralCommission)),
    net,
  };
}

export const gymMembershipIncomeService = {
  /** CHỈ ĐỌC: không bao giờ tạo ví (khác getOrCreateWallet). `start` bao gồm, `end` không bao gồm, cả hai là thời điểm. */
  async forGym(gymId: string, start: Date, end: Date): Promise<GymMembershipIncome> {
    const wallet = await prisma.wallet.findUnique({
      where: { ownerType_ownerId: { ownerType: 'GYM', ownerId: gymId } },
      select: { id: true },
    });
    const base = { gymId, from: start.toISOString(), to: end.toISOString() };
    if (!wallet) {
      const zero = { sales: 0, grossPrice: 0, gymShare: 0, feeAtSale: 0, referralCommission: 0, adjustments: 0, net: 0 };
      return { ...base, walletFound: false, daily: [], totals: zero };
    }

    // wallet_ledger_entries.created_at là timestamp(3) KHÔNG múi giờ chứa giờ UTC (cách Prisma ghi một Date): khai nó là UTC rồi đổi sang giờ VN.
    const rows = await prisma.$queryRaw<Row[]>(Prisma.sql`
      SELECT to_char((e.created_at AT TIME ZONE 'UTC') AT TIME ZONE ${GYM_INCOME_TIME_ZONE}, 'YYYY-MM-DD') AS day,
             (COUNT(DISTINCT e.transaction_id) FILTER (WHERE e.entry_type = 'CREDIT' AND e.bucket = 'PENDING' AND e.description LIKE '% — gym share'))::int AS sales,
             (SUM(t.amount) FILTER (WHERE e.entry_type = 'CREDIT' AND e.bucket = 'PENDING' AND e.description LIKE '% — gym share'))::float8 AS gross,
             (SUM(e.amount) FILTER (WHERE e.entry_type = 'CREDIT' AND e.bucket = 'PENDING' AND e.description LIKE '% — gym share'))::float8 AS gym_share,
             (SUM(e.amount) FILTER (WHERE e.entry_type = 'DEBIT' AND e.bucket = 'PENDING' AND e.description LIKE '%— referral commission'))::float8 AS referral,
             (SUM(CASE WHEN e.entry_type = 'CREDIT' THEN e.amount ELSE -e.amount END))::float8 AS net
        FROM wallet_ledger_entries e
        JOIN payment_transactions t ON t.id = e.transaction_id
       WHERE e.wallet_id = ${wallet.id}
         AND e.created_at >= ${start.toISOString()}::timestamp
         AND e.created_at < ${end.toISOString()}::timestamp
         AND t.purpose = 'GYM_MEMBERSHIP'
         AND COALESCE(e.description, '') NOT LIKE ${'%' + GYM_DEBT_FRAGMENT + '%'}
       GROUP BY 1
       ORDER BY 1`);

    const daily = rows.map(toDay);
    const sum = (pick: (d: GymIncomeDay) => number) => round2(daily.reduce((s, d) => s + pick(d), 0));
    return {
      ...base,
      walletFound: true,
      daily,
      totals: {
        sales: sum((d) => d.sales),
        grossPrice: sum((d) => d.grossPrice),
        gymShare: sum((d) => d.gymShare),
        feeAtSale: sum((d) => d.feeAtSale),
        referralCommission: sum((d) => d.referralCommission),
        adjustments: sum((d) => d.adjustments),
        net: sum((d) => d.net),
      },
    };
  },
};
