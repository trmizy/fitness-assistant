import { partnerS3 } from './partner-s3.service';

/**
 * Listing Management B2 — cổng lưu trữ (port) của pipeline ảnh chi nhánh.
 *
 * Production dùng lại pipeline đối tác sẵn có (`partnerS3`: bucket riêng tư `gymini-partner-private`, không có
 * quyền công khai, chỉ đọc qua presigned GET ngắn hạn) với tiền tố khoá `listing-photos/<gymId>/`. Code kiểm tra
 * và chuẩn hoá ảnh chỉ nói chuyện với interface này, nên test tích hợp thay được bằng adapter trong bộ nhớ
 * (`setListingPhotoStorage`) mà không cần MinIO — giống `PtMediaStorage` của user-service.
 *
 * Mỗi hàm mặc định gọi `partnerS3.<method>` ở thời điểm gọi (không phải lúc import), nên test stub một hàm
 * của `partnerS3` vẫn có hiệu lực.
 */
export interface ListingPhotoStorage {
  isConfigured(): boolean;
  /** Presigned POST: khoảng kích thước và Content-Type được ký vào policy, S3 tự từ chối thứ khác. */
  presignUpload(params: { key: string; contentType: string; maxBytes: number; expiresSec?: number }): Promise<{ url: string; fields: Record<string, string> }>;
  presignGet(params: { key: string; contentType?: string; expiresSec?: number }): Promise<string>;
  /** Chỉ lấy metadata; null nếu đối tượng không tồn tại. */
  head(key: string): Promise<{ contentLength?: number; contentType?: string } | null>;
  /** Toàn bộ đối tượng. Vượt maxBytes thì ném `{ tooLarge: true }`; null nếu không tồn tại. */
  getObject(key: string, maxBytes: number): Promise<Buffer | null>;
  putObject(params: { key: string; body: Buffer; contentType: string }): Promise<void>;
  /** Xoá khoá không tồn tại không phải lỗi. */
  deleteObject(key: string): Promise<void>;
}

export const s3ListingPhotoStorage: ListingPhotoStorage = {
  isConfigured: () => partnerS3.isConfigured(),
  presignUpload: (p) => partnerS3.presignUpload(p),
  presignGet: (p) => partnerS3.presignGet({ key: p.key, contentType: p.contentType, attachment: false, expiresSec: p.expiresSec }),
  async head(key) {
    const out = await partnerS3.headObject(key);
    return out ? { contentLength: out.contentLength, contentType: out.contentType } : null;
  },
  getObject: (key, maxBytes) => partnerS3.getObjectBytes(key, maxBytes),
  putObject: (p) => partnerS3.putObject(p),
  deleteObject: (key) => partnerS3.deleteObject(key),
};

let active: ListingPhotoStorage = s3ListingPhotoStorage;

/** Storage mà mọi nơi xử lý ảnh tin đăng đang dùng. */
export function listingPhotoStorage(): ListingPhotoStorage {
  return active;
}

/** Điểm cắm cho test: thay adapter (trả về hàm khôi phục adapter cũ). */
export function setListingPhotoStorage(impl: ListingPhotoStorage): () => void {
  const previous = active;
  active = impl;
  return () => {
    active = previous;
  };
}

/** Cách đặt khoá đối tượng của pipeline, gom MỘT chỗ. `original` là khoá trình duyệt POST lên; `final` là
 * bản WebP đã chuẩn hoá. Khoá final suy ra từ id của INTENT để job dọn dẹp tìm (và xoá) được sau khi tiến trình chết giữa chừng. */
export const LISTING_PHOTO_PREFIX = 'listing-photos';
export const listingPhotoKeys = {
  prefixOf: (gymId: string) => `${LISTING_PHOTO_PREFIX}/${gymId}/`,
  original: (gymId: string, random: string) => `${LISTING_PHOTO_PREFIX}/${gymId}/${random}`,
  final: (gymId: string, intentId: string) => `${LISTING_PHOTO_PREFIX}/${gymId}/${intentId}.webp`,
  /** Khoá final của một intent, suy ra chỉ từ dòng intent (objectKey của nó là khoá original). */
  finalOfIntent: (objectKey: string, intentId: string) => {
    const gymId = objectKey.split('/')[1];
    return `${LISTING_PHOTO_PREFIX}/${gymId}/${intentId}.webp`;
  },
  isListingKey: (key: string) => key.startsWith(`${LISTING_PHOTO_PREFIX}/`),
};
