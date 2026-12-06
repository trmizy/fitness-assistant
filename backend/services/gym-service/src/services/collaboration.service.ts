import { logger } from '@gym-coach/shared';
import { Prisma, CollaborationStatus, CollaborationParty } from '../generated/prisma';
import type { GymBrandPtAgreement } from '../generated/prisma';
import { prisma } from '../repositories/prisma';
import { gymService } from './gym.service';
import { partnerGuard } from './partner-guard.service';
import { gymPublicWhere } from './gym-public';
import { withCollaborationLifecycle } from './collaboration-lifecycle';

function err(message: string, status: number, code?: string) {
  return Object.assign(new Error(message), { status, ...(code ? { code } : {}) });
}

const D = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v);
const ONE = D(1);

/** Trần số lần trả giá ngược, để cuộc đàm phán không đi qua đi lại mãi. */
export const MAX_ROUNDS = Number(process.env.MAX_COLLABORATION_ROUNDS ?? '5');
/** Một đề xuất còn mở bao lâu, tính từ lần đề xuất gần nhất. */
const OFFER_TTL_DAYS = Number(process.env.COLLABORATION_OFFER_TTL_DAYS ?? '7');
const MIN_PLATFORM_RATE = D(process.env.MIN_PLATFORM_RATE ?? '0.10');
/**
 * Thời gian báo trước khi chấm dứt một thỏa thuận THƯƠNG HIỆU khi caller không nêu ngày. Hợp đồng MỚI dừng ngay khi bắt
 * đầu chấm dứt; hợp đồng đã trả tiền vẫn được phục vụ cho tới khi thỏa thuận chính thức TERMINATED sau số ngày này.
 * (Dòng chi nhánh cũ vẫn mặc định "ngay lập tức" — xem terminateLegacy.)
 */
export const BRAND_TERMINATION_NOTICE_DAYS = Number(process.env.COLLABORATION_TERMINATION_NOTICE_DAYS ?? '14');
/**
 * Ngày chấm dứt do caller truyền lên mà lùi quá ít so với hiện tại vẫn tính là "bây giờ": ngày đó đi từ đồng hồ client
 * qua một chặng mạng nên "chấm dứt ngay" luôn đến hơi trễ. Cũ hơn mức này là ngày quá khứ thật và bị từ chối.
 */
const TERMINATION_DATE_GRACE_MS = 60 * 1000;

/**
 * Bảng tỷ lệ phải chính xác, không phải xấp xỉ.
 *
 * Ba con số này nằm trên mọi hợp đồng ký theo thỏa thuận và được chia chính xác đến từng đồng, nên bảng cộng ra 0.9999
 * là lỗi nhập liệu cần từ chối chứ không phải nhiễu dấu phẩy động để bỏ qua. Phản chiếu assertRatesValid của
 * payment-service.
 */
export function validateRates(ptRate: Prisma.Decimal, gymRate: Prisma.Decimal, platformRate: Prisma.Decimal): void {
  if (ptRate.lessThan(0) || gymRate.lessThan(0) || platformRate.lessThan(0)) {
    throw err('Tỷ lệ không được âm', 400, 'RATE_OUT_OF_RANGE');
  }
  if (platformRate.lessThan(MIN_PLATFORM_RATE)) {
    throw err(`Tỷ lệ nền tảng không được nhỏ hơn ${MIN_PLATFORM_RATE.toString()}`, 400, 'PLATFORM_RATE_TOO_LOW');
  }
  const sum = ptRate.plus(gymRate).plus(platformRate);
  if (!sum.equals(ONE)) {
    throw err(`Tổng ba tỷ lệ phải bằng đúng 1, hiện là ${sum.toString()}`, 400, 'RATES_MUST_SUM_TO_ONE');
  }
}

/**
 * Thỏa thuận chia doanh thu nào (nếu có) chi phối hợp đồng PT-gắn-gym MỚI tại một chi nhánh — MỘT định nghĩa, dùng
 * chung bởi ô chọn gym của client (listAcceptedGymsForPt) và lần tra tỷ lệ khi tạo hợp đồng (activeRates), nên ô chọn
 * không bao giờ đưa ra chi nhánh mà lần tra rồi sẽ từ chối. Cả hai đều đi qua branchAcceptsNewContracts() +
 * pickAgreement() bên dưới; không bên nào có bộ lọc riêng.
 *
 * Với chi nhánh G và huấn luyện viên PT, hợp đồng mới khả thi khi TẤT CẢ đều đúng:
 *   1. G đang APPROVED (admin duyệt) VÀ OPEN (công tắc của chính chủ gym). Chi nhánh đóng tạm/vĩnh viễn vẫn APPROVED và không được nhận hợp đồng MỚI.
 *   2. Chủ của G đang nhận tiền mới — partnerGuard.assertAcceptsNewMoney, chính là kiểm tra mà việc mua membership dùng (partner SUSPENDED / TERMINATED bị từ chối; chủ không có hồ sơ partner, tức chủ gym trước mô hình partner, được phép).
 *   3. Có một thỏa thuận áp dụng, tìm theo thứ tự:
 *        a. BRAND: G có brandId và (brand, PT) có GymBrandPtAgreement ACCEPTED chưa bắt đầu chấm dứt (terminationInitiatedAt VÀ effectiveAt đều null). Nó bao MỌI chi nhánh của brand, kể cả chi nhánh chưa từng có dòng legacy.
 *        b. BRANCH (legacy): một GymPtCollaboration đúng cho (G, PT) ở trạng thái ACCEPTED, chưa bắt đầu chấm dứt, và KHÔNG bị thỏa thuận brand thay thế. Nhờ vậy các cặp chưa được backfill chuyển, các cặp xung đột (nhiều chi nhánh khác tỷ lệ) và gym không có brand vẫn chạy theo điều khoản cũ của riêng chúng, từng chi nhánh.
 *
 * Dòng legacy đã bị THAY THẾ (superseded) không bao giờ là một thỏa thuận nữa. Điều khoản của nó đã được gộp vào thỏa
 * thuận brand; nếu thỏa thuận đó sau này bị chấm dứt, dòng chi nhánh cũ không được lặng lẽ sống lại với tỷ lệ cũ — cặp
 * đó đơn giản không có thỏa thuận cho tới khi lập cái mới.
 *
 * Hợp đồng đã ký không bao giờ quay lại đây: tỷ lệ của chúng là bản chụp (snapshot).
 */
const BRAND_AGREEMENT_USABLE = {
  status: 'ACCEPTED',
  terminationInitiatedAt: null,
  effectiveAt: null,
} as const satisfies Prisma.GymBrandPtAgreementWhereInput;

const LEGACY_AGREEMENT_USABLE = {
  status: 'ACCEPTED',
  terminationInitiatedAt: null,
  effectiveAt: null,
  supersededByAgreementId: null,
} as const satisfies Prisma.GymPtCollaborationWhereInput;

const RESOLUTION_GYM_SELECT = {
  id: true,
  name: true,
  city: true,
  latitude: true,
  longitude: true,
  ownerId: true,
  brandId: true,
  status: true,
  operationalStatus: true,
} as const satisfies Prisma.GymSelect;
type ResolutionGym = Prisma.GymGetPayload<{ select: typeof RESOLUTION_GYM_SELECT }>;

interface ResolvedAgreement {
  /** GymBrandPtAgreement.id cho BRAND, GymPtCollaboration.id cho BRANCH. */
  id: string;
  scope: 'BRAND' | 'BRANCH';
  ptRate: string;
  gymRate: string;
  platformRate: string;
  acceptedAt: Date | null;
}

type AgreementRow = {
  id: string;
  proposedPtRate: Prisma.Decimal;
  proposedGymRate: Prisma.Decimal;
  platformRate: Prisma.Decimal;
  acceptedAt: Date | null;
};

function toResolved(row: AgreementRow, scope: 'BRAND' | 'BRANCH'): ResolvedAgreement {
  return {
    id: row.id,
    scope,
    ptRate: row.proposedPtRate.toString(),
    gymRate: row.proposedGymRate.toString(),
    platformRate: row.platformRate.toString(),
    acceptedAt: row.acceptedAt,
  };
}

/** Điều kiện 1 và 2. `ownerOk` ghi nhớ lần tra partner theo chủ (một truy vấn mỗi chủ, không phải mỗi chi nhánh). */
async function branchAcceptsNewContracts(gym: ResolutionGym, ownerOk: Map<string, boolean>): Promise<boolean> {
  if (gym.status !== 'APPROVED' || gym.operationalStatus !== 'OPEN') return false;
  let ok = ownerOk.get(gym.ownerId);
  if (ok === undefined) {
    // Dạng không ném lỗi của cổng membership: chỉ lời từ chối của chính nó mới đọc là "không"; lỗi database thì nổi
    // lên, để sự cố không bao giờ bị nhầm là "chi nhánh này không đủ điều kiện".
    ok = await partnerGuard.acceptsNewMoney(gym.ownerId);
    ownerOk.set(gym.ownerId, ok);
  }
  return ok;
}

/** Điều kiện 3: thỏa thuận brand thắng; dòng legacy chỉ là dự phòng, và chỉ khi nó tự dùng được. */
function pickAgreement(brandAgreement: AgreementRow | null | undefined, legacy: AgreementRow | null | undefined): ResolvedAgreement | null {
  if (brandAgreement) return toResolved(brandAgreement, 'BRAND');
  if (legacy) return toResolved(legacy, 'BRANCH');
  return null;
}

function offerDeadline(): Date {
  return new Date(Date.now() + OFFER_TTL_DAYS * 24 * 60 * 60 * 1000);
}

/**
 * Lười (lazy) kết thúc một đề xuất đã hết hạn.
 *
 * Một cron sweep cũng được, nhưng mọi lần đọc đã có sẵn dòng trong tay và hạn chỉ là một phép so sánh — hết hạn tại đây
 * nghĩa là đề xuất cũ không bao giờ được chấp nhận, kể cả trong khoảng trước khi sweep kịp bắt.
 *
 * ⚠️ Đây là hàm trông như GET mà GHI dữ liệu. Có chủ đích — hãy để ý nếu bạn đọc nó mà tưởng chỉ đọc. Việc ghi là
 * `updateMany` có điều kiện (status phải còn PENDING/COUNTERED), không phải `update` thường: hai request có thể gọi hàm
 * này trên cùng một dòng cùng lúc (một bên sắp chấp nhận, một bên chỉ liệt kê), và `update` thường sẽ vô điều kiện đóng
 * dấu EXPIRED lên trạng thái đã kịp chuyển sang ACCEPTED/REJECTED giữa lần đọc và lần gọi này — lặng lẽ đảo ngược một
 * quyết định thật. Điều kiện chặn đó làm điều ấy không thể xảy ra: việc lật chỉ có hiệu lực nếu dòng vẫn còn mở lúc
 * ghi.
 */
async function expireIfStale<T extends { id: string; status: CollaborationStatus; expiresAt: Date }>(row: T): Promise<T> {
  const open = row.status === 'PENDING' || row.status === 'COUNTERED';
  if (!open || row.expiresAt > new Date()) return row;
  const { count } = await prisma.gymPtCollaboration.updateMany({
    where: { id: row.id, status: { in: ['PENDING', 'COUNTERED'] } },
    data: { status: 'EXPIRED' },
  });
  if (count === 0) {
    // Ghi của bên khác (accept/reject/counter) tới trước. Trộn các cột scalar thật trở lại `row` thay vì thay thế hẳn —
    // các caller như `listFor` đưa vào dòng mang quan hệ `gym` được `include`, mà lần đọc lại thường không có, mất nó ở
    // đây sẽ lặng lẽ làm hỏng dạng trả về của họ.
    const real = await prisma.gymPtCollaboration.findUniqueOrThrow({ where: { id: row.id } });
    return { ...row, ...real };
  }
  return { ...row, status: 'EXPIRED' as CollaborationStatus };
}

/**
 * Vòng 4 / Phase E3 — phản chiếu expireIfStale ở trên, nhưng cho cộng tác mà thời gian báo trước chấm dứt thực sự đã
 * tới: status giữ 'ACCEPTED' khi effectiveAt còn ở tương lai (hiển thị affiliation/roster hiện có không đổi trong lúc
 * thu hẹp), và chỉ chuyển TERMINATED (+ khóa affiliation, như terminate() tức thì) khi effectiveAt đã qua. Được gọi từ
 * mọi đường đọc trả về dòng cộng tác, giống expireIfStale, nên ACCEPTED cũ không bao giờ lọt ra chỉ vì chưa có gì ghi
 * vào dòng kể từ khi effectiveAt qua.
 */
async function finalizeIfEffective<T extends { id: string; gymId: string; ptUserId: string; status: CollaborationStatus; effectiveAt: Date | null }>(
  row: T,
): Promise<T> {
  if (row.status !== 'ACCEPTED' || !row.effectiveAt || row.effectiveAt > new Date()) return row;
  const { count } = await prisma.gymPtCollaboration.updateMany({
    where: { id: row.id, status: 'ACCEPTED' },
    data: { status: 'TERMINATED', terminatedAt: row.effectiveAt },
  });
  if (count > 0) {
    await prisma.gymTrainerAffiliation.updateMany({
      where: { gymId: row.gymId, ptId: row.ptUserId },
      data: { status: 'SUSPENDED' },
    });
  }
  const real = await prisma.gymPtCollaboration.findUniqueOrThrow({ where: { id: row.id } });
  return { ...row, ...real };
}

const RATE_LABELS = { ptRate: 'PT', gymRate: 'phòng gym', platformRate: 'nền tảng' } as const;

/**
 * C1-04 — một tỷ lệ từ body request -> Decimal. Giá trị thiếu / rỗng / không phải số từng chạm `new Decimal(undefined)`
 * và hiện thành lỗi 500 "[DecimalError]"; nay là 400 có mã. Mỗi tỷ lệ phải nằm trong [0, 1] (chúng là các phần của một
 * tổng thể).
 */
function parseRate(raw: unknown, field: keyof typeof RATE_LABELS): Prisma.Decimal {
  const label = RATE_LABELS[field];
  if (raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '')) {
    throw err(`Thiếu tỷ lệ của ${label}`, 400, 'RATE_REQUIRED');
  }
  if (typeof raw !== 'string' && typeof raw !== 'number' && !(raw instanceof Prisma.Decimal)) {
    throw err(`Tỷ lệ của ${label} phải là một con số`, 400, 'RATE_INVALID');
  }
  const text = raw.toString().trim();
  if (!/^-?\d+(\.\d+)?$/.test(text)) throw err(`Tỷ lệ của ${label} phải là một con số, ví dụ 0.25`, 400, 'RATE_INVALID');
  const value = D(text);
  if (value.lessThan(0) || value.greaterThan(1)) throw err(`Tỷ lệ của ${label} phải nằm trong khoảng từ 0 đến 1`, 400, 'RATE_OUT_OF_RANGE');
  return value;
}

/** Parse + kiểm bảng tỷ lệ ở một chỗ — luồng legacy và brand không bao giờ được lệch nhau ở điểm này. */
function parseRates(ptRate: unknown, gymRate: unknown, platformRate: unknown) {
  const rates = { ptRate: parseRate(ptRate, 'ptRate'), gymRate: parseRate(gymRate, 'gymRate'), platformRate: parseRate(platformRate, 'platformRate') };
  validateRates(rates.ptRate, rates.gymRate, rates.platformRate);
  return rates;
}

/** Dùng chung cho cả hai luồng: chỉ trả lời được khi đề xuất còn mở. `fresh` đã đi qua bước hết hạn. */
function assertOpen(fresh: { status: CollaborationStatus }) {
  if (fresh.status === 'EXPIRED') throw err('Đề xuất đã hết hạn', 409);
  if (fresh.status !== 'PENDING' && fresh.status !== 'COUNTERED') {
    throw err(`Không thể phản hồi đề xuất ở trạng thái ${fresh.status}`, 409);
  }
}

/** Thiếu kiểm này thì bên đưa ra đề xuất có thể tự "chấp nhận" đề xuất của mình và ràng buộc bên kia. */
function assertMyTurn(fresh: { proposedBy: CollaborationParty }, actor: CollaborationParty) {
  if (fresh.proposedBy === actor) throw err('Đang chờ phía bên kia phản hồi, không phải lượt của bạn', 409);
}

/**
 * Một COUNTER làm gì với dòng, dưới dạng dữ liệu update thuần — dùng chung cho luồng legacy và brand để trần số vòng,
 * quy tắc "bắt buộc có tỷ lệ" và validateRates chạy giống hệt nhau. Quá MAX_ROUNDS thì cuộc đàm phán bị kết thúc thay
 * vì tiếp tục (vẫn là 200 bình thường với caller, như trước nay).
 */
function planCounter(
  fresh: { round: number; platformRate: Prisma.Decimal; note: string | null },
  params: { ptRate?: string; gymRate?: string; platformRate?: string; note?: string },
  actor: CollaborationParty,
) {
  if (fresh.round >= MAX_ROUNDS) {
    return { status: 'EXPIRED' as const, note: `Quá ${MAX_ROUNDS} vòng thương thảo mà chưa thống nhất` };
  }
  if (params.ptRate === undefined || params.gymRate === undefined) {
    throw err('Đề xuất lại phải kèm tỷ lệ mới', 400, 'RATE_REQUIRED');
  }
  const { ptRate, gymRate, platformRate } = parseRates(params.ptRate, params.gymRate, params.platformRate ?? fresh.platformRate);
  return {
    proposedPtRate: ptRate,
    proposedGymRate: gymRate,
    platformRate,
    status: 'COUNTERED' as const,
    proposedBy: actor,
    round: fresh.round + 1,
    expiresAt: offerDeadline(),
    note: params.note ?? fresh.note,
  };
}

// Thỏa thuận thương hiệu (GymBrandPtAgreement)

/** expireIfStale cho thỏa thuận brand — cùng cách ghi có điều kiện, cùng lý do (xem ở trên). */
async function expireBrandIfStale<T extends { id: string; status: CollaborationStatus; expiresAt: Date }>(row: T): Promise<T> {
  const open = row.status === 'PENDING' || row.status === 'COUNTERED';
  if (!open || row.expiresAt > new Date()) return row;
  const { count } = await prisma.gymBrandPtAgreement.updateMany({
    where: { id: row.id, status: { in: ['PENDING', 'COUNTERED'] } },
    data: { status: 'EXPIRED' },
  });
  if (count === 0) {
    const real = await prisma.gymBrandPtAgreement.findUniqueOrThrow({ where: { id: row.id } });
    return { ...row, ...real };
  }
  return { ...row, status: 'EXPIRED' as CollaborationStatus };
}

/**
 * Thỏa thuận brand bị chấm dứt thì ngừng phục vụ mọi chi nhánh của brand, nên các dòng affiliation của PT ở đó cũng
 * thôi cấp quyền vào sàn — cùng trạng thái SUSPENDED mà luồng legacy áp cho một gym của nó, nhưng trải ra các gym của
 * brand. Chỉ đụng các dòng ACTIVE: lời mời PENDING hay dòng chủ đã từ chối không phải việc của thỏa thuận này. `db` là
 * transaction khi caller có, để lật status và khóa affiliation cùng thành công.
 */
async function suspendBrandAffiliations(db: Prisma.TransactionClient, brandId: string, ptUserId: string) {
  await db.gymTrainerAffiliation.updateMany({
    where: { ptId: ptUserId, status: 'ACTIVE', gym: { brandId } },
    data: { status: 'SUSPENDED' },
  });
}

/**
 * finalizeIfEffective cho thỏa thuận brand: khi thời gian báo trước hết, status mới thực sự chuyển TERMINATED (có điều
 * kiện, nên hai bên đọc đua nhau không thể cùng làm) và các affiliation ACTIVE của PT tại gym của brand bị khóa. Trước
 * đó status giữ ACCEPTED — hợp đồng đã ký vẫn được phục vụ — trong khi đường đọc đã từ chối hợp đồng MỚI vì
 * terminationInitiatedAt đã được đặt.
 */
async function finalizeBrandIfEffective<
  T extends { id: string; brandId: string; ptUserId: string; status: CollaborationStatus; effectiveAt: Date | null },
>(row: T): Promise<T> {
  if (row.status !== 'ACCEPTED' || !row.effectiveAt || row.effectiveAt > new Date()) return row;
  await prisma.$transaction(async (tx) => {
    const { count } = await tx.gymBrandPtAgreement.updateMany({
      where: { id: row.id, status: 'ACCEPTED' },
      data: { status: 'TERMINATED', terminatedAt: row.effectiveAt },
    });
    if (count > 0) await suspendBrandAffiliations(tx, row.brandId, row.ptUserId);
  });
  const real = await prisma.gymBrandPtAgreement.findUniqueOrThrow({ where: { id: row.id } });
  return { ...row, ...real };
}

/**
 * Gộp mọi dòng chi nhánh legacy còn sống của (brand, PT) vào thỏa thuận mới: chúng được đánh dấu superseded và từ đó
 * đường đọc bỏ qua chúng (kể cả khi thỏa thuận sau này bị chấm dứt). Cố ý dùng SQL thô — @updatedAt của Prisma sẽ làm
 * nhích updated_at của những dòng mà điều khoản không đổi, mà "dòng legacy nào được đụng gần nhất" là dữ liệu audit
 * (script backfill làm y vậy, cùng lý do). Tỷ lệ không bao giờ bị ghi đè. Các dòng đang thu hẹp (ACCEPTED với
 * effectiveAt ở tương lai) cũng được gộp: sau đó thỏa thuận brand là sự thật duy nhất cho cặp.
 */
async function supersedeLegacyRows(tx: Prisma.TransactionClient, brandId: string, ptUserId: string, agreementId: string, now: Date) {
  await tx.$executeRaw`
    UPDATE gym_pt_collaborations c
    SET superseded_by_agreement_id = ${agreementId}, superseded_at = ${now}
    FROM gyms g
    WHERE g.id = c.gym_id AND g.brand_id = ${brandId}
      AND c.pt_user_id = ${ptUserId} AND c.status = 'ACCEPTED' AND c.superseded_by_agreement_id IS NULL`;
}

type BrandAgreementRow = GymBrandPtAgreement;
/** Một chi nhánh mà thỏa thuận brand bao, như cả hai bên thấy. */
export interface CoveredBranch {
  id: string;
  name: string;
  city: string | null;
  /** 'OPEN' | 'TEMPORARILY_CLOSED' | 'PERMANENTLY_CLOSED' — chi nhánh đóng vẫn được liệt kê nhưng không nhận hợp đồng mới. */
  operationalStatus: string;
}
interface BrandContext {
  brand: { id: string; name: string };
  /** "Chi nhánh đại diện" hiển thị cho các client chỉ biết dòng cấp chi nhánh — quy tắc trong brandContexts(). */
  gym: { id: string; name: string; city: string | null };
  /**
   * Mọi chi nhánh APPROVED của brand (cũ nhất trước). Thỏa thuận brand áp cho tất cả — kể cả chi nhánh mở sau khi ký —
   * nên đây là một danh sách, không phải tỷ lệ cho từng chi nhánh: chỉ có đúng một bộ điều khoản. Chi nhánh còn đang
   * duyệt / bị từ chối / bị khóa không được liệt kê (không hiển thị công khai và không nhận hợp đồng).
   */
  coveredBranches: CoveredBranch[];
}

/**
 * Chi nhánh đại diện của mỗi brand: chi nhánh APPROVED được TẠO SỚM NHẤT, nếu không thì chi nhánh được tạo sớm nhất ở
 * bất kỳ trạng thái nào (hòa thì xét id, nên ổn định). Các app ngoài thực địa render `row.gym.name` và đọc `row.gymId`,
 * mà thỏa thuận brand không có một chi nhánh duy nhất; cách này giữ cả hai khác null. Brand không còn chi nhánh nào (đã
 * xóa hết) thì dùng tên brand với id rỗng. Một truy vấn cho bao nhiêu brand cũng được.
 */
async function brandContexts(brandIds: string[]): Promise<Map<string, BrandContext>> {
  const out = new Map<string, BrandContext>();
  if (brandIds.length === 0) return out;
  const brands = await prisma.gymBrand.findMany({
    where: { id: { in: brandIds } },
    select: {
      id: true,
      name: true,
      branches: {
        select: { id: true, name: true, city: true, status: true, operationalStatus: true },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      },
    },
  });
  for (const b of brands) {
    const rep = b.branches.find((g) => g.status === 'APPROVED') ?? b.branches[0];
    out.set(b.id, {
      brand: { id: b.id, name: b.name },
      gym: rep ? { id: rep.id, name: rep.name, city: rep.city } : { id: '', name: b.name, city: null },
      coveredBranches: b.branches
        .filter((g) => g.status === 'APPROVED')
        .map((g) => ({ id: g.id, name: g.name, city: g.city, operationalStatus: g.operationalStatus })),
    });
  }
  return out;
}

/** Thỏa thuận brand ở dạng mà mọi client hiện có đã đọc, cộng thêm các trường bổ sung. */
function presentBrandAgreement(row: BrandAgreementRow, ctx: BrandContext | undefined) {
  const c = ctx ?? { brand: { id: row.brandId, name: '' }, gym: { id: '', name: '', city: null }, coveredBranches: [] };
  return { ...row, gymId: c.gym.id, gym: c.gym, scope: 'BRAND' as const, brand: c.brand, coveredBranches: c.coveredBranches };
}

async function presentBrandAgreements(rows: BrandAgreementRow[]) {
  const ctx = await brandContexts([...new Set(rows.map((r) => r.brandId))]);
  return rows.map((r) => presentBrandAgreement(r, ctx.get(r.brandId)));
}

async function proposeForBrand(
  brandId: string,
  gym: { id: string; status: string },
  params: { ptUserId: string; proposedBy: CollaborationParty; note?: string },
  rates: { ptRate: Prisma.Decimal; gymRate: Prisma.Decimal; platformRate: Prisma.Decimal },
) {
  if (gym.status !== 'APPROVED') throw err('Phòng gym chưa được duyệt nên chưa thể đề xuất hợp tác', 409);

  const existing = await prisma.gymBrandPtAgreement.findFirst({
    where: { brandId, ptUserId: params.ptUserId, status: { in: ['PENDING', 'COUNTERED', 'ACCEPTED'] } },
    orderBy: { createdAt: 'desc' },
  });
  if (existing) {
    // Kết thúc trước những gì thời gian đã kết thúc, để đề xuất lỡ hạn hay thời gian báo trước đã hết không bao giờ
    // chặn một đề xuất mới. Thỏa thuận ACCEPTED chỉ đang thu hẹp vẫn chặn (database cũng ép mỗi cặp một ACCEPTED).
    const fresh = await finalizeBrandIfEffective(await expireBrandIfStale(existing));
    if (fresh.status === 'ACCEPTED') {
      throw err(
        fresh.terminationInitiatedAt
          ? 'Thoả thuận hợp tác hiện tại đang trong thời gian báo trước chấm dứt — chỉ có thể đề xuất lại sau khi nó kết thúc'
          : 'Đã có thoả thuận hợp tác đang hiệu lực với thương hiệu này',
        409,
      );
    }
    if (fresh.status === 'PENDING' || fresh.status === 'COUNTERED') {
      throw err('Đang có một đề xuất chờ phản hồi — hãy trả lời đề xuất đó trước', 409);
    }
  }

  try {
    const created = await prisma.gymBrandPtAgreement.create({
      data: {
        brandId,
        ptUserId: params.ptUserId,
        proposedPtRate: rates.ptRate,
        proposedGymRate: rates.gymRate,
        platformRate: rates.platformRate,
        proposedBy: params.proposedBy,
        status: 'PENDING',
        round: 1,
        expiresAt: offerDeadline(),
        note: params.note,
        origin: 'NATIVE',
      },
    });
    return (await presentBrandAgreements([created]))[0];
  } catch (e) {
    // Các unique index một phần là chốt cuối mà phép kiểm ở trên không đóng được: hai đề xuất đồng thời cho cùng
    // (brand, PT) có thể cùng qua nó.
    if ((e as { code?: string }).code === 'P2002') {
      throw err('Đang có một đề xuất hoặc thoả thuận hợp tác khác với thương hiệu này', 409);
    }
    throw e;
  }
}

async function respondToBrandAgreement(
  row: BrandAgreementRow,
  params: {
    actor: CollaborationParty;
    action: 'ACCEPT' | 'REJECT' | 'COUNTER';
    ptRate?: string;
    gymRate?: string;
    platformRate?: string;
    note?: string;
  },
) {
  const fresh = await expireBrandIfStale(row);
  assertOpen(fresh);
  assertMyTurn(fresh, params.actor);

  const reload = async () =>
    (await presentBrandAgreements([await prisma.gymBrandPtAgreement.findUniqueOrThrow({ where: { id: fresh.id } })]))[0];
  // Mọi lần ghi đều có điều kiện "còn mở", như bước claim ACCEPT: REJECT/COUNTER đua với ACCEPT không được ghi đè nó.
  const openWhere = { id: fresh.id, status: { in: ['PENDING', 'COUNTERED'] as CollaborationStatus[] } };
  const raced = () => err('Đề xuất đã được xử lý bởi một yêu cầu khác', 409);

  if (params.action === 'REJECT') {
    const { count } = await prisma.gymBrandPtAgreement.updateMany({
      where: openWhere,
      data: { status: 'REJECTED', note: params.note ?? fresh.note },
    });
    if (count === 0) throw raced();
    return reload();
  }

  if (params.action === 'ACCEPT') {
    try {
      const accepted = await prisma.$transaction(async (tx) => {
        const now = new Date();
        const claimed = await tx.gymBrandPtAgreement.updateMany({
          where: openWhere,
          data: { status: 'ACCEPTED', acceptedAt: now },
        });
        if (claimed.count === 0) throw raced();

        await supersedeLegacyRows(tx, fresh.brandId, fresh.ptUserId, fresh.id, now);
        // Bất đồng của cặp này được giải quyết bởi chính thỏa thuận này.
        await tx.gymPtAgreementConflict.updateMany({
          where: { brandId: fresh.brandId, ptUserId: fresh.ptUserId, status: 'OPEN' },
          data: { status: 'RESOLVED', resolvedAgreementId: fresh.id, resolvedAt: now },
        });
        // Cố ý KHÔNG tạo GymTrainerAffiliation ở đây: luồng accept legacy upsert một dòng ACTIVE có visibility mặc định
        // PUBLIC, sẽ đưa PT lên mọi danh sách công khai ngay khi lập thỏa thuận. Ai muốn PT hiện ở một chi nhánh thì
        // mời họ rõ ràng.
        return tx.gymBrandPtAgreement.findUniqueOrThrow({ where: { id: fresh.id } });
      });
      logger.info(
        `[Collaboration] brand ${accepted.brandId} ↔ PT ${accepted.ptUserId} accepted at pt=${accepted.proposedPtRate} gym=${accepted.proposedGymRate}`,
      );
      return (await presentBrandAgreements([accepted]))[0];
    } catch (e) {
      if ((e as { code?: string }).code === 'P2002') {
        throw err('Đã có một hợp tác khác được chấp nhận cho cặp PT–thương hiệu này', 409);
      }
      throw e;
    }
  }

  // COUNTER
  const plan = planCounter(fresh, params, params.actor);
  const { count } = await prisma.gymBrandPtAgreement.updateMany({
    where: { ...openWhere, round: fresh.round },
    data: plan,
  });
  if (count === 0) throw raced();
  return reload();
}

async function terminateBrandAgreement(row: BrandAgreementRow, actorUserId: string, requested?: Date) {
  // Thời gian báo trước vừa hết thì việc này là 409 "đã TERMINATED", không phải một lần chấm dứt thứ hai.
  const fresh = await finalizeBrandIfEffective(row);
  if (fresh.status !== 'ACCEPTED') throw err(`Không thể chấm dứt hợp tác ở trạng thái ${fresh.status}`, 409);
  if (fresh.terminationInitiatedAt) throw err('Hợp tác này đã được báo chấm dứt và đang trong thời gian báo trước', 409);

  const now = new Date();
  if (requested && requested.getTime() < now.getTime() - TERMINATION_DATE_GRACE_MS) {
    throw err('Ngày chấm dứt không được ở trong quá khứ', 400);
  }
  const effectiveAt = requested ?? new Date(now.getTime() + BRAND_TERMINATION_NOTICE_DAYS * 24 * 60 * 60 * 1000);
  const immediate = effectiveAt.getTime() <= now.getTime();

  await prisma.$transaction(async (tx) => {
    const { count } = await tx.gymBrandPtAgreement.updateMany({
      where: { id: fresh.id, status: 'ACCEPTED', terminationInitiatedAt: null },
      data: {
        terminationInitiatedAt: now,
        terminatedBy: actorUserId,
        effectiveAt: immediate ? now : effectiveAt,
        ...(immediate ? { status: 'TERMINATED' as const, terminatedAt: now } : {}),
      },
    });
    if (count === 0) throw err('Hợp tác đã được xử lý bởi một yêu cầu khác', 409);
    if (immediate) await suspendBrandAffiliations(tx, fresh.brandId, fresh.ptUserId);
  });
  return (await presentBrandAgreements([await prisma.gymBrandPtAgreement.findUniqueOrThrow({ where: { id: fresh.id } })]))[0];
}

const LEGACY_AT_BRANDED_GYM_MESSAGE =
  'Thoả thuận hợp tác nay được lập cho cả thương hiệu, không còn theo từng chi nhánh — hãy gửi một đề xuất mới cho thương hiệu';

/** Một id có thể chỉ một thỏa thuận brand hoặc một dòng chi nhánh legacy (uuid không trùng nhau trong thực tế). */
async function loadAgreement(id: string, notFoundMessage: string) {
  const brandRow = await prisma.gymBrandPtAgreement.findUnique({ where: { id } });
  if (brandRow) return { kind: 'BRAND' as const, row: brandRow };
  const legacyRow = await prisma.gymPtCollaboration.findUnique({ where: { id } });
  if (legacyRow) return { kind: 'LEGACY' as const, row: legacyRow };
  throw err(notFoundMessage, 404);
}

export const collaborationService = {
  /**
   * Huấn luyện viên đề xuất điều khoản với một gym (hoặc chủ gym đề xuất với huấn luyện viên).
   *
   * Mỗi cặp chỉ được một thỏa thuận đã chấp nhận và một cuộc đàm phán đang sống tại một thời điểm — nếu không hai đề
   * xuất có thể được chấp nhận độc lập và cặp sẽ có hai bảng tỷ lệ "hiện hành" khác nhau.
   */
  async propose(params: {
    gymId: string;
    ptUserId: string;
    proposedBy: CollaborationParty;
    ptRate: string;
    gymRate: string;
    platformRate?: string;
    note?: string;
  }) {
    const gym = await prisma.gym.findUnique({ where: { id: params.gymId } });
    if (!gym) throw err('Phòng gym không tồn tại', 404);

    const { ptRate, gymRate, platformRate } = parseRates(params.ptRate, params.gymRate, params.platformRate ?? MIN_PLATFORM_RATE);

    // Đường ghi cấp brand: gym thuộc một brand có MỘT thỏa thuận cho cả brand, không bao giờ thêm dòng chi nhánh mới.
    // Gym không có brand giữ luồng cấp chi nhánh legacy bên dưới.
    if (gym.brandId) {
      return proposeForBrand(gym.brandId, gym, params, { ptRate, gymRate, platformRate });
    }

    const existing = await prisma.gymPtCollaboration.findFirst({
      where: {
        gymId: params.gymId,
        ptUserId: params.ptUserId,
        status: { in: ['PENDING', 'COUNTERED', 'ACCEPTED'] },
      },
      orderBy: { createdAt: 'desc' },
    });
    if (existing) {
      const fresh = await expireIfStale(existing);
      if (fresh.status === 'ACCEPTED') throw err('Đã có thoả thuận hợp tác đang hiệu lực', 409);
      if (fresh.status === 'PENDING' || fresh.status === 'COUNTERED') {
        throw err('Đang có một đề xuất chờ phản hồi — hãy trả lời đề xuất đó trước', 409);
      }
    }

    return prisma.gymPtCollaboration.create({
      data: {
        gymId: params.gymId,
        ptUserId: params.ptUserId,
        proposedPtRate: ptRate,
        proposedGymRate: gymRate,
        platformRate,
        proposedBy: params.proposedBy,
        status: 'PENDING',
        round: 1,
        expiresAt: offerDeadline(),
        note: params.note,
      },
    });
  },

  /**
   * Trả lời một đề xuất đang mở: chấp nhận, từ chối, hoặc đưa ra con số khác.
   *
   * Kiểm lượt là quan trọng. Thiếu nó thì bên đưa ra đề xuất có thể "chấp nhận" đề xuất của mình và ràng buộc bên kia
   * vào điều khoản họ chưa từng đồng ý.
   */
  async respond(params: {
    collaborationId: string;
    actor: CollaborationParty;
    actorUserId: string;
    action: 'ACCEPT' | 'REJECT' | 'COUNTER';
    ptRate?: string;
    gymRate?: string;
    platformRate?: string;
    note?: string;
  }) {
    // Id có thể chỉ một thỏa thuận brand (mô hình hiện tại) hoặc một dòng cấp chi nhánh legacy.
    const target = await loadAgreement(params.collaborationId, 'Không tìm thấy đề xuất hợp tác');
    await this.assertParty(
      target.kind === 'BRAND' ? { brandId: target.row.brandId, ptUserId: target.row.ptUserId } : target.row,
      params.actor,
      params.actorUserId,
    );
    if (target.kind === 'BRAND') return respondToBrandAgreement(target.row, params);

    const row = target.row;
    const fresh = await expireIfStale(row);
    assertOpen(fresh);

    if (params.action !== 'REJECT') {
      // Thỏa thuận nay ở cấp brand. Một cuộc đàm phán cấp chi nhánh đang mở tại gym thuộc một brand vẫn có thể bị từ
      // chối hoặc hết hạn, nhưng không được trở thành (hay còn là) thỏa thuận cấp chi nhánh mới — vì như vậy là dựng
      // lại đúng thứ mô hình brand đã thay thế.
      const gym = await prisma.gym.findUnique({ where: { id: fresh.gymId }, select: { brandId: true } });
      if (gym?.brandId) throw err(LEGACY_AT_BRANDED_GYM_MESSAGE, 409);
    }
    assertMyTurn(fresh, params.actor);

    if (params.action === 'REJECT') {
      return prisma.gymPtCollaboration.update({
        where: { id: fresh.id },
        data: { status: 'REJECTED', note: params.note ?? fresh.note },
      });
    }

    if (params.action === 'ACCEPT') {
      try {
        const accepted = await prisma.$transaction(async (tx) => {
          // Update có điều kiện: hai lần chấp nhận đua nhau không được cùng thành công, và không gì được chấp nhận lên
          // trên một status đã chuyển đi.
          const claimed = await tx.gymPtCollaboration.updateMany({
            where: { id: fresh.id, status: { in: ['PENDING', 'COUNTERED'] } },
            data: { status: 'ACCEPTED', acceptedAt: new Date() },
          });
          if (claimed.count === 0) throw err('Đề xuất đã được xử lý bởi một yêu cầu khác', 409);

          // Affiliation mới là thứ thực sự cấp cho huấn luyện viên quyền check-in miễn phí và vào sàn; cộng tác đã chấp
          // nhận mà thiếu nó chỉ là một bảng tỷ lệ không ai dùng được.
          await tx.gymTrainerAffiliation.upsert({
            where: { gymId_ptId: { gymId: fresh.gymId, ptId: fresh.ptUserId } },
            create: {
              gymId: fresh.gymId,
              ptId: fresh.ptUserId,
              status: 'ACTIVE',
              commissionRate: fresh.proposedGymRate,
              joinedAt: new Date(),
            },
            update: { status: 'ACTIVE', commissionRate: fresh.proposedGymRate, joinedAt: new Date() },
          });

          return tx.gymPtCollaboration.findUniqueOrThrow({ where: { id: fresh.id } });
        });

        logger.info(
          `[Collaboration] ${accepted.gymId} ↔ PT ${accepted.ptUserId} accepted at pt=${accepted.proposedPtRate} gym=${accepted.proposedGymRate}`,
        );
        return accepted;
      } catch (e) {
        // Unique index một phần (§1.1) là chốt cuối mà phép kiểm tồn tại của `propose()` không đóng hết: hai đề xuất
        // đồng thời cho cùng một cặp có thể cùng qua phép kiểm đó và tạo hai dòng mở trước khi bên nào commit, rồi cả
        // hai đều được chấp nhận ở đây. Database bắt thứ mà kiểm ở tầng app bỏ sót — trả về cùng 409 mà guard tầng app
        // ở trên sẽ trả.
        if ((e as { code?: string }).code === 'P2002') {
          throw err('Đã có một hợp tác khác được chấp nhận cho cặp PT–phòng gym này', 409);
        }
        throw e;
      }
    }

    // COUNTER — con số mới, và lượt chuyển về bên kia (hoặc quá MAX_ROUNDS thì cuộc đàm phán hết hiệu lực).
    return prisma.gymPtCollaboration.update({ where: { id: fresh.id }, data: planCounter(fresh, params, params.actor) });
  },

  /**
   * Chấm dứt một thỏa thuận.
   *
   * Hợp đồng đang chạy giữ tỷ lệ mà chúng được ký — chúng là snapshot trên hợp đồng, không phải tra vào bảng này (xem
   * docs/money-flow.md §12). Chỉ hợp đồng tương lai mất thỏa thuận.
   */
  /**
   * Vòng 4 / Phase E3 — `effectiveAt` tùy chọn và mặc định là ngay lập tức (đúng hành vi hiện tại, không đổi với caller
   * không truyền). Truyền một ngày tương lai thì đây thành chấm dứt có thời gian báo trước: `activeRates()` từ chối
   * dòng này cho mọi lần tra giới thiệu/tỷ lệ MỚI bắt đầu từ ngay lúc này, nhưng `status` vẫn ACCEPTED (nên dòng
   * affiliation CHƯA bị khóa — PT vẫn hiện là đã liên kết) cho tới khi ngày đó tới, khi `finalizeIfEffective` (gọi từ
   * mọi đường đọc) hoàn tất việc.
   */
  async terminate(collaborationId: string, actor: CollaborationParty, actorUserId: string, effectiveAt?: Date) {
    const target = await loadAgreement(collaborationId, 'Không tìm thấy hợp tác');
    await this.assertParty(
      target.kind === 'BRAND' ? { brandId: target.row.brandId, ptUserId: target.row.ptUserId } : target.row,
      actor,
      actorUserId,
    );
    // Thỏa thuận brand kết thúc sau thời gian báo trước (mặc định BRAND_TERMINATION_NOTICE_DAYS) và chặn hợp đồng mới
    // ngay từ giây đầu; xem terminateBrandAgreement.
    if (target.kind === 'BRAND') return terminateBrandAgreement(target.row, actorUserId, effectiveAt);

    // Dòng chi nhánh legacy. Mặc định vẫn là "ngay lập tức" (không đổi với mọi caller): áp 14 ngày báo trước của brand
    // sẽ đổi hành vi của các dòng chưa ai yêu cầu chuyển. Điểm mới chỉ là dấu terminationInitiatedAt, mà đường đọc nhận
    // biết brand từ chối dựa vào.
    const row = target.row;
    if (row.status !== 'ACCEPTED') throw err(`Không thể chấm dứt hợp tác ở trạng thái ${row.status}`, 409);

    const now = new Date();
    const isFuture = effectiveAt && effectiveAt.getTime() > now.getTime();
    if (isFuture) {
      // Có thời gian báo trước: để status ACCEPTED, affiliation không đụng — chỉ đánh dấu đang thu hẹp. activeRates() ở
      // trên đã ngừng tôn trọng nó kể từ lúc này bất kể thế nào.
      return prisma.gymPtCollaboration.update({
        where: { id: row.id },
        data: { effectiveAt, terminatedBy: actorUserId, terminationInitiatedAt: now },
      });
    }

    const [updated] = await prisma.$transaction([
      prisma.gymPtCollaboration.update({
        where: { id: row.id },
        data: {
          status: 'TERMINATED',
          terminatedAt: now,
          terminatedBy: actorUserId,
          effectiveAt: now,
          terminationInitiatedAt: now,
        },
      }),
      // AffiliationStatus (PENDING/ACTIVE/REJECTED/SUSPENDED) không có giá trị INACTIVE — SUSPENDED là gần nhất: huấn
      // luyện viên không còn check-in miễn phí hay chia doanh thu ở đây, nhưng dòng vẫn còn để lần chấp nhận lại sau
      // này có lịch sử mà dựa vào.
      prisma.gymTrainerAffiliation.updateMany({
        where: { gymId: row.gymId, ptId: row.ptUserId },
        data: { status: 'SUSPENDED' },
      }),
    ]);
    return updated;
  },

  /**
   * Mọi thứ mỗi bên của một thỏa thuận thấy được: thỏa thuận brand VÀ dòng chi nhánh legacy (cả dòng đã bị thay thế —
   * chúng là lịch sử; client ẩn được qua `supersededByAgreementId`), hoạt động mới nhất trước. Mục brand có dạng như
   * mục legacy (xem presentBrandAgreement) cộng thêm `scope`, `brand`; mục legacy có `scope: 'BRANCH'` và `brand` (null
   * với gym không có brand).
   */
  async listFor(params: { ptUserId?: string; ownerId?: string }) {
    const legacyInclude = { gym: { select: { id: true, name: true, city: true, brandId: true } } } as const;
    let brandRows: BrandAgreementRow[];
    let legacyRows;
    if (params.ptUserId) {
      [brandRows, legacyRows] = await Promise.all([
        prisma.gymBrandPtAgreement.findMany({ where: { ptUserId: params.ptUserId } }),
        prisma.gymPtCollaboration.findMany({ where: { ptUserId: params.ptUserId }, include: legacyInclude }),
      ]);
    } else {
      const [brands, gyms] = await Promise.all([
        prisma.gymBrand.findMany({ where: { ownerId: params.ownerId }, select: { id: true } }),
        prisma.gym.findMany({ where: { ownerId: params.ownerId }, select: { id: true } }),
      ]);
      [brandRows, legacyRows] = await Promise.all([
        prisma.gymBrandPtAgreement.findMany({ where: { brandId: { in: brands.map((b) => b.id) } } }),
        prisma.gymPtCollaboration.findMany({ where: { gymId: { in: gyms.map((g) => g.id) } }, include: legacyInclude }),
      ]);
    }

    const [brandSettled, legacySettled] = await Promise.all([
      Promise.all(brandRows.map((r) => expireBrandIfStale(r).then((row) => finalizeBrandIfEffective(row)))),
      Promise.all(legacyRows.map((r) => expireIfStale(r).then((row) => finalizeIfEffective(row)))),
    ]);

    // Một lần tra brand phục vụ cả các mục brand lẫn trường `brand` của mục legacy.
    const ctx = await brandContexts([
      ...new Set([...brandSettled.map((r) => r.brandId), ...legacySettled.flatMap((r) => (r.gym.brandId ? [r.gym.brandId] : []))]),
    ]);

    const items = [
      ...brandSettled.map((r) => presentBrandAgreement(r, ctx.get(r.brandId))),
      ...legacySettled.map(({ gym, ...r }) => ({
        ...r,
        gym: { id: gym.id, name: gym.name, city: gym.city },
        scope: 'BRANCH' as const,
        brand: gym.brandId ? (ctx.get(gym.brandId)?.brand ?? null) : null,
      })),
    ];
    // B44: mỗi dòng mang `lifecycle` tường minh (ACTIVE / TERMINATING / ...) cạnh `status` không đổi.
    return items.map(withCollaborationLifecycle).sort((x, y) => y.updatedAt.getTime() - x.updatedAt.getTime());
  },

  /**
   * Công khai: các gym mà một huấn luyện viên có thể được đặt lịch qua, cho ô chọn "bạn tập ở đâu?" trong luồng thuê PT
   * của client.
   *
   * Dùng CÙNG cách phân giải với activeRates() bên dưới (quy tắc: xem comment phía trên BRAND_AGREEMENT_USABLE): thứ gì
   * danh sách này đưa ra, việc tạo hợp đồng sau đó phải phân giải được một bảng tỷ lệ — nó dựng từ chính
   * branchAcceptsNewContracts() và pickAgreement(), chỉ là tính trên nhiều chi nhánh một lúc. Mỗi CHI NHÁNH một mục:
   * mọi chi nhánh đủ điều kiện của mỗi brand mà huấn luyện viên có thỏa thuận brand dùng được (kể cả chi nhánh chưa
   * từng có dòng legacy), cộng mọi chi nhánh đủ điều kiện chỉ có dòng legacy dùng được. Một chi nhánh chỉ xuất hiện một
   * lần, dưới thỏa thuận thực sự chi phối nó.
   *
   * Thứ tự (xác định): acceptedAt của thỏa thuận chi phối mới nhất trước (null cuối), rồi tên gym, rồi id gym làm tiêu
   * chí cuối. Số truy vấn: 3 cố định, cộng một lần tra partner cho mỗi chủ khác nhau (không phải mỗi chi nhánh).
   */
  async listAcceptedGymsForPt(ptUserId: string) {
    const [brandAgreements, legacyRows] = await Promise.all([
      prisma.gymBrandPtAgreement.findMany({
        where: { ptUserId, ...BRAND_AGREEMENT_USABLE },
        orderBy: { acceptedAt: { sort: 'desc', nulls: 'last' } },
      }),
      prisma.gymPtCollaboration.findMany({
        where: { ptUserId, ...LEGACY_AGREEMENT_USABLE },
        orderBy: { acceptedAt: { sort: 'desc', nulls: 'last' } },
      }),
    ]);
    if (brandAgreements.length === 0 && legacyRows.length === 0) return [];

    const brandAgreementByBrand = new Map<string, AgreementRow>();
    for (const a of brandAgreements) if (!brandAgreementByBrand.has(a.brandId)) brandAgreementByBrand.set(a.brandId, a);
    const legacyByGym = new Map<string, AgreementRow>();
    for (const r of legacyRows) if (!legacyByGym.has(r.gymId)) legacyByGym.set(r.gymId, r);

    // Listing Management B1: đây là route CÔNG KHAI nên cũng đi qua quy tắc hiển thị công khai duy nhất
    // (gymPublicWhere). branchAcceptsNewContracts bên dưới hiện đã hàm ý nó; áp dụng ở đây giữ route đúng ngay cả khi
    // hai thứ lệch nhau (ô chọn có thể hẹp hơn lần tra tỷ lệ, không bao giờ rộng hơn).
    const publicWhere = await gymPublicWhere();
    const candidates = await prisma.gym.findMany({
      where: {
        AND: [
          {
            OR: [
              ...(brandAgreementByBrand.size > 0 ? [{ brandId: { in: [...brandAgreementByBrand.keys()] } }] : []),
              ...(legacyByGym.size > 0 ? [{ id: { in: [...legacyByGym.keys()] } }] : []),
            ],
          },
          publicWhere,
        ],
      },
      select: RESOLUTION_GYM_SELECT,
    });

    const ownerOk = new Map<string, boolean>();
    const offered: Array<{ resolved: ResolvedAgreement; gym: ResolutionGym }> = [];
    for (const gym of candidates) {
      if (!(await branchAcceptsNewContracts(gym, ownerOk))) continue;
      const resolved = pickAgreement(gym.brandId ? brandAgreementByBrand.get(gym.brandId) : null, legacyByGym.get(gym.id));
      if (resolved) offered.push({ resolved, gym });
    }

    offered.sort((x, y) => {
      const ax = x.resolved.acceptedAt?.getTime() ?? -Infinity;
      const ay = y.resolved.acceptedAt?.getTime() ?? -Infinity;
      if (ax !== ay) return ay - ax;
      return x.gym.name.localeCompare(y.gym.name) || (x.gym.id < y.gym.id ? -1 : x.gym.id > y.gym.id ? 1 : 0);
    });

    return offered.map(({ resolved, gym }) => ({
      collaborationId: resolved.id,
      // latitude/longitude là phần bổ sung (null = chi nhánh chưa ghim vị trí); user-service dùng cho "khoảng cách từ
      // client".
      gym: { id: gym.id, name: gym.name, city: gym.city, latitude: gym.latitude, longitude: gym.longitude },
      rates: { ptRate: resolved.ptRate, gymRate: resolved.gymRate, platformRate: resolved.platformRate },
    }));
  },

  /**
   * Bảng tỷ lệ đang hiệu lực cho một cặp (chi nhánh, huấn luyện viên), hoặc null khi không thỏa thuận nào được nhận hợp
   * đồng MỚI ở đó. `collaborationId` là id thỏa thuận brand khi `agreementScope` là 'BRAND', id cộng tác cấp chi nhánh
   * khi là 'BRANCH'. Quy tắc phân giải: xem comment phía trên BRAND_AGREEMENT_USABLE.
   *
   * Money-flow plan 2.5 — chốt chặn thứ ba: gym không còn APPROVED, bị chủ đóng, hoặc partner bị khóa thì không được
   * đưa bảng tỷ lệ cho hợp đồng MỚI, dù thỏa thuận vẫn ACCEPTED. Chấm dứt đang chờ (terminate() đặt effectiveAt; luồng
   * brand đặt terminationInitiatedAt) chặn các lần tra MỚI ngay khi được đặt, không phải chỉ khi ngày hiệu lực tới. Hợp
   * đồng đã ký không bao giờ quay lại đây — tỷ lệ của chúng là snapshot.
   */
  async activeRates(gymId: string, ptUserId: string) {
    const gym = await prisma.gym.findUnique({ where: { id: gymId }, select: RESOLUTION_GYM_SELECT });
    if (!gym) return null;
    if (!(await branchAcceptsNewContracts(gym, new Map()))) return null;

    const brandAgreement = gym.brandId
      ? await prisma.gymBrandPtAgreement.findFirst({
          where: { brandId: gym.brandId, ptUserId, ...BRAND_AGREEMENT_USABLE },
          orderBy: { acceptedAt: { sort: 'desc', nulls: 'last' } },
        })
      : null;
    // Chỉ tra khi không có thỏa thuận brand quyết định: thỏa thuận brand được ưu tiên ở đây.
    const legacyRow = brandAgreement
      ? null
      : await prisma.gymPtCollaboration.findFirst({
          where: { gymId, ptUserId, ...LEGACY_AGREEMENT_USABLE },
          orderBy: { acceptedAt: { sort: 'desc', nulls: 'last' } },
        });

    const resolved = pickAgreement(brandAgreement, legacyRow);
    if (!resolved) return null;
    return {
      collaborationId: resolved.id,
      platformRate: resolved.platformRate,
      ptRate: resolved.ptRate,
      gymRate: resolved.gymRate,
      agreementScope: resolved.scope,
      // Phase 3 / P3.1 — bổ sung: brand của chi nhánh (null với gym đơn lẻ legacy).
      brandId: gym.brandId,
    };
  },

  /**
   * Chỉ huấn luyện viên có tên trên dòng, hoặc chủ của thứ mà dòng gắn vào, mới được thao tác: chủ BRAND với thỏa thuận
   * brand (`brandId`), chủ GYM với dòng legacy (`gymId`). Phía chủ ném 403 khi người khác sở hữu và 404 khi không tồn
   * tại.
   */
  async assertParty(
    row: { gymId: string; ptUserId: string } | { brandId: string; ptUserId: string },
    actor: CollaborationParty,
    actorUserId: string,
  ): Promise<void> {
    if (actor === 'PT') {
      if (row.ptUserId !== actorUserId) throw err('Không có quyền với hợp tác này', 403);
      return;
    }
    if ('brandId' in row) {
      const brand = await prisma.gymBrand.findUnique({ where: { id: row.brandId }, select: { ownerId: true } });
      if (!brand) throw err('Không tìm thấy thương hiệu', 404);
      if (brand.ownerId !== actorUserId) throw err('Không có quyền với hợp tác này', 403);
      return;
    }
    await gymService.getOwnedGym(row.gymId, actorUserId); // throws 403/404 when not the owner
  },
};
