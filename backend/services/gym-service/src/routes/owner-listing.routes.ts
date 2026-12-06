import { Router } from 'express';
import { gymListingController as c } from '../controllers/gym-listing.controller';
import { amenityController } from '../controllers/amenity.controller';
import { noStorePrivate } from '../middleware/no-store.middleware';

/**
 * /owner/gyms/:id/listing/* và /owner/amenities/* — quy trình tin đăng chi nhánh (plan §3).
 * Được owner.routes.ts mount SAU extractUser + requireRoles('GYM_OWNER') + resolvePartnerContext + cổng vận hành,
 * và mỗi mount mang `requirePartnerOwner` (QUẢN LÝ nhận 403). Quyền sở hữu chi nhánh được kiểm theo từng request
 * (chi nhánh không phải của người gọi thì trả 404). Mọi response đều `Cache-Control: no-store, private`.
 */
export const ownerListingRouter = Router({ mergeParams: true });
ownerListingRouter.use(noStorePrivate);
ownerListingRouter.get('/', c.get);
ownerListingRouter.post('/draft', c.createDraft);
ownerListingRouter.put('/draft', c.saveDraft);
ownerListingRouter.post('/submit', c.submit);
ownerListingRouter.post('/withdraw', c.withdraw);
ownerListingRouter.post('/discard', c.discard);
ownerListingRouter.post('/rebase', c.rebase);
ownerListingRouter.get('/preview', c.preview);
// Đồng thời là thay thế của wizard thêm chi nhánh cho route ảnh lên đĩa đã gỡ: dùng được cả với chi nhánh DRAFT.
ownerListingRouter.post('/photos/presign', c.presign);
ownerListingRouter.post('/photos/confirm', c.confirm);
// thứ tự + ảnh bìa của các ảnh STAGED trong wizard (chi nhánh DRAFT); chi nhánh khác dùng payload bản sửa (409
// GYM_NOT_DRAFT)
ownerListingRouter.put('/photos/reorder', c.reorderPhotos);
ownerListingRouter.patch('/photos/:photoId/cover', c.setCover);
ownerListingRouter.delete('/photos/:photoId', c.deletePhoto);

export const ownerAmenityRouter = Router();
ownerAmenityRouter.use(noStorePrivate);
ownerAmenityRouter.get('/', amenityController.ownerCatalog);
ownerAmenityRouter.post('/proposals', amenityController.propose);
ownerAmenityRouter.patch('/proposals/:id', amenityController.updateProposal);
ownerAmenityRouter.delete('/proposals/:id', amenityController.cancelProposal);
