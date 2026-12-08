import { Prisma } from '../generated/prisma';
import { releaseOrder } from './personalized-service-ledger.service';

/**
 * Escrow của khoản mua gói tập PT (TRAINING_PACKAGE_PURCHASE, chợ kế hoạch).
 *
 * Giống đơn Personalized Service ở bước "giữ": checkout cổng + webhook (settleContractPayment) đưa giá vào escrow và chia phần PT /
 * nền tảng vào PENDING theo bảng tỷ lệ đã đóng băng lúc checkout. Khác ở bước "nhả": gói tập là kế hoạch cố định, người mua có
 * quyền dùng NGAY khi ai-service xác nhận kích hoạt, không có bước giao hàng/chấp nhận/chỉnh sửa như Personalized Service, nên
 * không có sự kiện "chấp nhận" nào để chờ. Phần pending được nhả sang available ngay sau khi ai-service kích hoạt thành công
 * (xem activateOrRefund trong reconciliation.service.ts). Nếu ai-service trả 409 NOT_ACTIVATABLE thì hàm này KHÔNG được gọi và
 * toàn bộ khoản trả được hoàn từ pending về ví client.
 *
 * Dùng lại nguyên releaseOrder (cùng primitive, chia hai bên PT + nền tảng, gymRate luôn 0), không viết ledger thứ hai.
 * Idempotent theo giao dịch: khoá `TRAINING_PACKAGE_RELEASE:<transactionId>`, nên webhook gửi lại / sweep thử lại sau một lần
 * kích hoạt đã nhả xong chỉ phát lại kết quả cũ, không di chuyển tiền hai lần.
 */
export interface PackageReleaseTxn {
  id: string;
  amount: Prisma.Decimal | number | string;
  relatedEntityId: string | null;
  metadata: unknown;
}

export async function releasePackagePurchase(txn: PackageReleaseTxn) {
  const meta = (txn.metadata ?? {}) as Record<string, any>;
  if (!meta.rates || !meta.parties) {
    throw new Error(`transaction ${txn.id} has no frozen rate/party snapshot — cannot release`);
  }
  return releaseOrder({
    transactionId: txn.id,
    price: new Prisma.Decimal(txn.amount),
    rates: {
      platformRate: new Prisma.Decimal(meta.rates.platformRate),
      ptRate: new Prisma.Decimal(meta.rates.ptRate),
    },
    parties: { ptUserId: meta.parties.ptUserId, clientUserId: meta.parties.clientUserId },
    label: `TRAINING_PACKAGE_PURCHASE ${txn.relatedEntityId ?? txn.id}`,
    idempotencyKey: `TRAINING_PACKAGE_RELEASE:${txn.id}`,
  });
}
