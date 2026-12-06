import { logger } from '@gym-coach/shared';
import { brandRepository } from '../repositories/brand.repository';

function err(message: string, status: number) {
  return Object.assign(new Error(message), { status });
}

export const brandService = {
  /**
   * Vòng 4 / Phase C1 — tên của một brand mới tinh chưa được hiển thị công khai ở đâu (nó chưa có chi nhánh nào được
   * duyệt, nên không thể xuất hiện trong danh sách công khai), nhưng vẫn bắt đầu ở trạng thái "chờ" thay vì "đã duyệt"
   * cho nhất quán: `approvedName` chỉ được đặt bởi một lần duyệt thật (chi nhánh đầu tiên của brand được duyệt, hoặc
   * hành động duyệt đổi tên riêng), không bao giờ ngầm lúc tạo.
   */
  async createBrand(ownerId: string, data: { name: string; description?: string }) {
    if (!data.name?.trim()) throw err('Brand name is required', 400);
    // Một chủ sở hữu, một brand — gymService.createGym là đường bình thường duy nhất tới brand hiện nay (nó tự tạo
    // brand đầu tiên và duy nhất của chủ này), và tự gọi hàm này đúng một lần, trước khi brand nào của họ tồn tại.
    // Guard này dành cho bất cứ thứ gì khác có thể còn gọi thẳng vào — chủ đã có brand thì thêm chi nhánh vào đó, không
    // có brand thứ hai.
    const existing = await brandRepository.findByOwner(ownerId);
    if (existing.length > 0) {
      throw err('Bạn đã có thương hiệu — hãy thêm chi nhánh mới thay vì tạo thương hiệu khác', 409);
    }
    const name = data.name.trim();
    return brandRepository.create({
      ownerId,
      name,
      pendingName: name,
      description: data.description,
    });
  },

  async listOwned(ownerId: string) {
    return brandRepository.findByOwner(ownerId);
  },

  /** Kiểm quyền sở hữu mà các service khác dùng lại trước khi cho một gym gia nhập brand này. */
  async getOwnedBrand(brandId: string, ownerId: string) {
    const brand = await brandRepository.findById(brandId);
    if (!brand) throw err('Brand not found', 404);
    if (brand.ownerId !== ownerId) throw err('Not authorized — you do not own this brand', 403);
    return brand;
  },

  async getOwnedBrandWithBranches(brandId: string, ownerId: string) {
    await this.getOwnedBrand(brandId, ownerId);
    return brandRepository.findByIdWithBranches(brandId);
  },

  /**
   * Vòng 4 / Phase C1 — đổi tên không bao giờ đụng trực tiếp `approvedName`. Nó chỉ di chuyển `pendingName` (và
   * `name`/`description` sửa tự do), nên thứ đang hiển thị công khai vẫn hiện cho tới khi admin duyệt tên mới tường
   * minh qua approveRename bên dưới.
   */
  async updateBrand(
    brandId: string,
    ownerId: string,
    data: Partial<{
      name: string;
      description: string;
      facebookUrl: string | null;
      instagramUrl: string | null;
      tiktokUrl: string | null;
      youtubeUrl: string | null;
    }>,
  ) {
    await this.getOwnedBrand(brandId, ownerId);
    const patch: Record<string, unknown> = {};
    if (data.name !== undefined) {
      patch.name = data.name;
      patch.pendingName = data.name;
    }
    if (data.description !== undefined) patch.description = data.description;
    for (const key of ['facebookUrl', 'instagramUrl', 'tiktokUrl', 'youtubeUrl'] as const) {
      if (data[key] !== undefined) patch[key] = data[key];
    }
    return brandRepository.update(brandId, patch);
  },

  /**
   * Vòng 4 / Phase C1 — hành động admin riêng "Duyệt đổi tên thương hiệu". Khác với lần duyệt đầu tiên của brand (đi
   * chung với gymService.setStatus khi duyệt chi nhánh đầu tiên của brand — xem doc của hàm đó) vì một lần đổi tên sau
   * đó không có lần duyệt chi nhánh nào đi kèm.
   */
  async approveRename(brandId: string, adminId: string) {
    const brand = await brandRepository.findById(brandId);
    if (!brand) throw err('Brand not found', 404);
    if (!brand.pendingName) throw err('Thương hiệu này không có tên nào đang chờ duyệt', 409);
    logger.info(`[Brand] Admin ${adminId} approved rename for ${brandId}: "${brand.approvedName ?? brand.name}" -> "${brand.pendingName}"`);
    return brandRepository.update(brandId, { approvedName: brand.pendingName, pendingName: null });
  },

  /** Vòng 4 / Phase C — admin's brand-moderation list. */
  async listAllForAdmin() {
    return brandRepository.findAllForAdmin();
  },
};
