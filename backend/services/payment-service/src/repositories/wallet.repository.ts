import { prisma } from './prisma';
import { WalletOwnerType } from '../generated/prisma';

export const walletRepository = {
  async findByOwner(ownerType: WalletOwnerType, ownerId: string) {
    return prisma.wallet.findUnique({ where: { ownerType_ownerId: { ownerType, ownerId } } });
  },

  async findLedgerEntries(walletId: string, limit = 50) {
    return prisma.walletLedgerEntry.findMany({
      where: { walletId },
      orderBy: { createdAt: 'desc' },
      take: limit,
    });
  },

  /**
   * Lịch sử mà các app hiển thị: cùng các dòng, mới nhất trước, mỗi dòng kèm một dữ kiện mà mô tả của nó không nói được theo cấu trúc: giao dịch sở hữu dùng để làm gì. Chọn hẹp (chỉ purpose / loại entity liên quan) và route chỉ dùng để
   * suy ra `category`; bản thân giao dịch không được trả.
   */
  async findLedgerEntriesWithPurpose(walletId: string, limit = 50) {
    return prisma.walletLedgerEntry.findMany({
      where: { walletId },
      orderBy: { createdAt: 'desc' },
      take: limit,
      include: { transaction: { select: { purpose: true, relatedEntityType: true } } },
    });
  },
};
