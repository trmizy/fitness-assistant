import { Response } from "express";
import { z } from "zod";
import { isPlausibleTargetWeight, logger, targetWeightRange } from "@gym-coach/shared";
import {
  profileService,
  enrichProfilesWithAuthNames,
  withSignedOtherUserPhoto,
} from "../services/profile.service";
import { profileRepository, prisma } from "../repositories/profile.repository";
import { contractRepository } from "../repositories/contract.repository";
import {
  ptReviewRepository,
  attachPtRatings,
} from "../repositories/ptReview.repository";
import { enrichForDiscovery, viewerGymIds } from "../services/pt-discovery.service";
import {
  PT_DISCOVERY_DEFAULT_LIMIT,
  PT_DISCOVERY_MAX_LIMIT,
  type PtSearchPageItem,
} from "../services/pt-discovery.query";
import {
  CursorExpiredError,
  CursorFilterMismatchError,
  CursorSecretUnavailableError,
  InvalidCursorError,
  type DiscoveryMode,
  type DiscoveryScope,
  type DiscoverySortKey,
} from "../services/pt-discovery-cursor";
import { toPublicPtDto, type PublishedPtSource } from "../services/pt-public-dto";
import { auditService, auditMeta } from "../services/audit.service";
import { profileNameFields } from "../utils/profileName.util";
import { AuditEntityType } from "../generated/prisma";
import { adminPTStatusSchema, profileSchema } from "../models/profile.models";
import type { AuthRequest } from "../middleware/auth.middleware";
import {
  createProfilePhotoUploadUrl,
  isOwnProfilePhotoKey,
  isS3Ref,
  keyFromS3Ref,
  profilePhotoUrlForKey,
} from "../services/s3-upload.service";
import type { PtSearchQueryInput } from "../services/pt-discovery.query";

const VALID_SEARCH_SCOPES = new Set<DiscoveryScope>(["near", "province", "national"]);
const VALID_SEARCH_MODES = new Set<DiscoveryMode>(["ANY", "ONLINE", "OFFLINE", "HYBRID"]);
const VALID_SEARCH_SORTS = new Set<DiscoverySortKey>([
  "default",
  "distance",
  "ratingDesc",
  "ratingAsc",
  "priceAsc",
  "priceDesc",
  "nameAsc",
]);

function isPositivePgInt(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 1 && v <= 2_147_483_647;
}

function isStatementTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as Record<string, any>;
  if (e.code === "57014" || e.meta?.code === "57014") return true;
  const msg = String(e.meta?.message ?? e.message ?? "");
  return /statement timeout/i.test(msg);
}

function parseStrictQueryInt(raw: unknown): number | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) && Math.abs(n) <= 2_147_483_647 ? n : null;
}

function parseAreaParamsFromQuery(
  query: Record<string, unknown>,
): { areaProvince?: number; areaWard?: number } | { error: string } {
  let areaProvince: number | undefined;
  let areaWard: number | undefined;
  if (query.areaProvince !== undefined) {
    const parsed = parseStrictQueryInt(query.areaProvince);
    if (parsed === null) return { error: "areaProvince phải là số nguyên" };
    areaProvince = parsed;
  }
  if (query.areaWard !== undefined) {
    const parsed = parseStrictQueryInt(query.areaWard);
    if (parsed === null) return { error: "areaWard phải là số nguyên" };
    if (areaProvince === undefined) {
      return { error: "areaWard phải đi kèm areaProvince" };
    }
    areaWard = parsed;
  }
  return { areaProvince, areaWard };
}

function parseSearchPtsBody(
  raw: unknown,
): { value: PtSearchQueryInput } | { error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { error: "Body tìm kiếm phải là JSON object" };
  }
  const b = raw as Record<string, unknown>;

  let lat: number | undefined;
  let lng: number | undefined;
  if (b.lat != null || b.lng != null) {
    if (typeof b.lat !== "number" || !Number.isFinite(b.lat) || typeof b.lng !== "number" || !Number.isFinite(b.lng)) {
      return { error: "lat và lng phải đi cùng nhau và là số hợp lệ" };
    }
    if (b.lat < 8 || b.lat > 24 || b.lng < 102 || b.lng > 110) {
      return { error: "Tọa độ ngoài phạm vi cho phép (lat 8-24, lng 102-110)" };
    }
    lat = b.lat;
    lng = b.lng;
  }

  let radiusKm: number | undefined;
  if (b.radiusKm != null) {
    if (typeof b.radiusKm !== "number" || !Number.isFinite(b.radiusKm) || b.radiusKm < 1 || b.radiusKm > 100) {
      return { error: "radiusKm phải nằm trong khoảng 1-100" };
    }
    radiusKm = b.radiusKm;
  }

  let limit: number | undefined;
  if (b.limit != null) {
    if (typeof b.limit !== "number" || !Number.isSafeInteger(b.limit) || b.limit < 1 || b.limit > PT_DISCOVERY_MAX_LIMIT) {
      return { error: `limit phải là số nguyên trong khoảng 1-${PT_DISCOVERY_MAX_LIMIT}` };
    }
    limit = b.limit;
  }

  let areaProvince: number | undefined;
  if (b.areaProvince != null) {
    if (!isPositivePgInt(b.areaProvince)) return { error: "areaProvince phải là số nguyên dương" };
    areaProvince = b.areaProvince;
  }

  let areaWard: number | undefined;
  if (b.areaWard != null) {
    if (!isPositivePgInt(b.areaWard)) return { error: "areaWard phải là số nguyên dương" };
    if (areaProvince === undefined) return { error: "areaWard phải đi kèm areaProvince" };
    areaWard = b.areaWard;
  }

  let scope: DiscoveryScope | undefined;
  if (b.scope != null) {
    if (typeof b.scope !== "string" || !VALID_SEARCH_SCOPES.has(b.scope as DiscoveryScope)) {
      return { error: "scope không hợp lệ (near | province | national)" };
    }
    scope = b.scope as DiscoveryScope;
    if (scope === "province" && areaProvince === undefined) {
      return { error: "scope='province' phải đi kèm areaProvince" };
    }
  }

  let mode: DiscoveryMode | undefined;
  if (b.mode != null) {
    if (typeof b.mode !== "string" || !VALID_SEARCH_MODES.has(b.mode as DiscoveryMode)) {
      return { error: "mode không hợp lệ (ANY | ONLINE | OFFLINE | HYBRID)" };
    }
    mode = b.mode as DiscoveryMode;
  }

  let sortBy: DiscoverySortKey | undefined;
  if (b.sortBy != null) {
    if (typeof b.sortBy !== "string" || !VALID_SEARCH_SORTS.has(b.sortBy as DiscoverySortKey)) {
      return { error: "sortBy không hợp lệ" };
    }
    sortBy = b.sortBy as DiscoverySortKey;
  }

  let cursor: string | undefined;
  if (b.cursor != null) {
    if (typeof b.cursor !== "string" || b.cursor.trim().length === 0) {
      return { error: "cursor không hợp lệ" };
    }
    cursor = b.cursor;
  }

  let q: string | undefined;
  let specialties: string[] | undefined;
  let minPrice: number | undefined;
  let maxPrice: number | undefined;
  let gymId: string | undefined;
  if (b.filters != null) {
    if (typeof b.filters !== "object" || Array.isArray(b.filters)) {
      return { error: "filters phải là JSON object" };
    }
    const f = b.filters as Record<string, unknown>;
    if (f.q != null) {
      if (typeof f.q !== "string") return { error: "filters.q phải là chuỗi" };
      q = f.q;
    }
    if (f.gymId != null) {
      if (typeof f.gymId !== "string") return { error: "filters.gymId phải là chuỗi" };
      if (f.gymId.trim()) gymId = f.gymId.trim();
    }
    if (f.specialties != null) {
      if (!Array.isArray(f.specialties) || f.specialties.some((s) => typeof s !== "string")) {
        return { error: "filters.specialties phải là mảng chuỗi" };
      }
      const cleaned = f.specialties.map((s) => s.trim()).filter(Boolean);
      if (cleaned.length > 0) specialties = cleaned;
    }
    if (f.minPrice != null) {
      if (typeof f.minPrice !== "number" || !Number.isFinite(f.minPrice) || f.minPrice < 0) {
        return { error: "filters.minPrice phải là số không âm" };
      }
      minPrice = f.minPrice;
    }
    if (f.maxPrice != null) {
      if (typeof f.maxPrice !== "number" || !Number.isFinite(f.maxPrice) || f.maxPrice < 0) {
        return { error: "filters.maxPrice phải là số không âm" };
      }
      maxPrice = f.maxPrice;
    }
    if (minPrice !== undefined && maxPrice !== undefined && minPrice > maxPrice) {
      return { error: "filters.minPrice phải <= filters.maxPrice" };
    }
  }

  return {
    value: {
      lat,
      lng,
      radiusKm,
      areaProvince,
      areaWard,
      scope,
      mode,
      sortBy,
      q,
      specialties,
      minPrice,
      maxPrice,
      gymId,
      cursor,
      limit,
    },
  };
}

/** Hydrate dùng chung cho một trang (bù tên từ auth, gắn rating, slot/matchReason, khoảng cách tuỳ chọn, DTO theo allowlist). */
async function hydrateDiscoveryPublicPts(
  profiles: PublishedPtSource[],
  viewerUserId: string | undefined,
  viewerArea: { areaProvince?: number; areaWard?: number },
  activeViewerGymIds: Set<string>,
  distanceMetaByUserId?: Map<string, PtSearchPageItem>,
) {
  const nameless = new Set((profiles as any[]).filter((p) => !p.firstName && !p.lastName).map((p) => p.userId));
  if (nameless.size > 0) {
    const namelessProfiles = (profiles as any[]).filter((p) => nameless.has(p.userId));
    await enrichProfilesWithAuthNames(namelessProfiles);
    void Promise.all(
      namelessProfiles.map((p) => {
        const names = profileNameFields(p.firstName, p.lastName);
        return names ? profileRepository.backfillNames(p.userId, names) : null;
      }),
    ).catch(() => undefined);
  }

  // Hydrate danh sách bằng một câu lệnh đã mang avgRating/ratingCount; chỉ các dòng đến từ Prisma `select` (vd đường chi tiết PT) mới cần truy vấn tổng hợp.
  const alreadyRated = (profiles as any[]).every((p) => "ratingCount" in p);
  const rated = alreadyRated ? (profiles as any[]) : await attachPtRatings(profiles as any[]);
  const enriched = await enrichForDiscovery(rated, viewerUserId, viewerArea, activeViewerGymIds);

  return Promise.all(
    (enriched as any[]).map((row) => {
      const distMeta = distanceMetaByUserId?.get(row.userId);
      return withSignedOtherUserPhoto(
        toPublicPtDto(row as PublishedPtSource, {
          avgRating: row.avgRating,
          ratingCount: row.ratingCount,
          availableSlotsNext28Days: row.availableSlotsNext28Days,
          matchReason: row.matchReason,
          ...(distMeta
            ? { distanceKm: distMeta.distanceKm, distanceBasis: distMeta.distanceBasis, isNewTrainer: distMeta.isNewTrainer }
            : {}),
        }),
      );
    }),
  );
}

export const profileController = {
  async getProfile(req: AuthRequest, res: Response): Promise<void> {
    try {
      const result = await profileService.getProfile(req.user!.id);
      res.json(result);
    } catch (error) {
      logger.error(error, "Get profile error");
      res.status(500).json({ error: "Internal server error" });
    }
  },

  async upsertProfile(req: AuthRequest, res: Response): Promise<void> {
    try {
      const body = profileSchema.parse(req.body);
      // photoUrl là một tham chiếu lưu trữ, không phải văn bản tự do: nếu không kiểm thì ai cũng trỏ được profile của mình vào ảnh của user KHÁC (s3://profile-photos/<người khác>/...) và bắt server ký hộ.
      // Được chấp nhận: ref s3 dưới tiền tố của chính người gọi, giá trị đang lưu sẵn (lưu lại không đổi, gồm cả giá trị cũ không phải s3), hoặc "" để xoá.
      if (body.photoUrl !== undefined && body.photoUrl !== "") {
        const current = (await profileRepository.findByUserId(req.user!.id))?.photoUrl ?? null;
        let own = false;
        try {
          own = isS3Ref(body.photoUrl) && isOwnProfilePhotoKey(req.user!.id, keyFromS3Ref(body.photoUrl));
        } catch {
          own = false; // an unsafe key (".." etc.) is simply not ours
        }
        if (!own && body.photoUrl !== current) {
          res.status(400).json({
            error: "photoUrl không hợp lệ. Hãy tải ảnh lên bằng chức năng tải ảnh đại diện.",
            code: "PHOTO_URL_NOT_OWNED",
          });
          return;
        }
      }
      // Cân nặng mong muốn phải hợp lý với chiều cao (chặn lỗi gõ như 20 kg). Chỉ kiểm khi giá trị THAY ĐỔI, để hồ sơ đã lỡ lưu số cũ vẫn sửa được các mục khác.
      if (body.targetWeight !== undefined) {
        const stored = await profileRepository.findByUserId(req.user!.id);
        const heightCm = body.heightCm ?? stored?.heightCm;
        const age = body.age ?? stored?.age;
        const currentWeightKg = body.currentWeight ?? stored?.currentWeight;
        if (body.targetWeight !== stored?.targetWeight && !isPlausibleTargetWeight(body.targetWeight, { heightCm, age, currentWeightKg })) {
          const range = targetWeightRange(heightCm, age)!;
          res.status(400).json({
            error: `Cân nặng mong muốn ${body.targetWeight} kg không hợp lý với chiều cao ${heightCm} cm. Hãy nhập một số trong khoảng ${range.minKg}–${range.maxKg} kg.`,
            code: "TARGET_WEIGHT_IMPLAUSIBLE",
          });
          return;
        }
      }
      const result = await profileService.upsertProfile(req.user!.id, body);
      res.json(result);
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        res
          .status(400)
          .json({ error: "Validation failed", details: error.errors });
        return;
      }
      if (error?.status === 400) {
        res.status(400).json({
          error: error.message,
          ...(error.code ? { code: error.code } : {}),
        });
        return;
      }
      logger.error(error, "Update profile error");
      res.status(500).json({ error: "Internal server error" });
    }
  },

  async uploadPhoto(req: AuthRequest, res: Response): Promise<void> {
    try {
      if (!req.file) {
        res.status(400).json({ error: "No file uploaded" });
        return;
      }
      const photoUrl = `/uploads/profile-photos/${req.file.filename}`;
      await profileService.upsertProfile(req.user!.id, { photoUrl });
      res.json({ photoUrl });
    } catch (error) {
      logger.error(error, "Upload photo error");
      res.status(500).json({ error: "Internal server error" });
    }
  },

  // Cách upload S3 presigned bổ sung cho luồng ổ đĩa local của uploadPhoto ở trên, dùng cho Lambda. Không đụng hay thay luồng local.
  async presignPhotoUpload(req: AuthRequest, res: Response): Promise<void> {
    try {
      const contentType = req.body?.contentType;
      if (typeof contentType !== "string" || !contentType) {
        res.status(400).json({ error: "contentType is required" });
        return;
      }
      const target = await createProfilePhotoUploadUrl(req.user!.id, contentType);
      res.json(target);
    } catch (error: any) {
      if (error?.status) {
        res.status(error.status).json({ error: error.message });
        return;
      }
      logger.error(error, "Presign photo upload error");
      res.status(500).json({ error: "Internal server error" });
    }
  },

  async confirmPhotoUpload(req: AuthRequest, res: Response): Promise<void> {
    try {
      const key = req.body?.key;
      if (typeof key !== "string" || !key) {
        res.status(400).json({ error: "key is required" });
        return;
      }
      if (!isOwnProfilePhotoKey(req.user!.id, key)) {
        res.status(403).json({ error: "key does not belong to this user" });
        return;
      }
      // Cùng lần ghi phía sau mà uploadPhoto đã làm: một đường hội tụ cho "URL ảnh profile vừa được đặt", bất kể cơ chế upload nào tạo ra nó.
      const photoUrl = profilePhotoUrlForKey(key);
      const result = await profileService.upsertProfile(req.user!.id, { photoUrl });
      res.json({
        key,
        storedPhotoUrl: photoUrl,
        photoUrl: result.profile?.photoUrl ?? photoUrl,
      });
    } catch (error: any) {
      if (error?.status) {
        res.status(error.status).json({ error: error.message });
        return;
      }
      logger.error(error, "Confirm photo upload error");
      res.status(500).json({ error: "Internal server error" });
    }
  },

  async listPTs(req: AuthRequest, res: Response): Promise<void> {
    try {
      const q = typeof req.query.q === "string" ? req.query.q : undefined;
      const sessionMode = typeof req.query.sessionMode === "string" ? req.query.sessionMode : undefined;
      const sortBy = typeof req.query.sortBy === "string" ? req.query.sortBy.trim() || undefined : undefined;

      let page = 1;
      if (req.query.page !== undefined) {
        const parsedPage = parseStrictQueryInt(req.query.page);
        if (parsedPage === null || parsedPage < 1) {
          res.status(400).json({ error: "page phải là số nguyên >= 1" });
          return;
        }
        page = parsedPage;
      }

      let limit = PT_DISCOVERY_DEFAULT_LIMIT;
      if (req.query.limit !== undefined) {
        if (typeof req.query.limit !== "string") {
          res.status(400).json({ error: "limit phải là số nguyên >= 1" });
          return;
        }
        const trimmedLimit = req.query.limit.trim();
        if (!/^-?\d+$/.test(trimmedLimit)) {
          res.status(400).json({ error: "limit phải là số nguyên >= 1" });
          return;
        }
        const parsedLimit = Number(trimmedLimit);
        if (!Number.isSafeInteger(parsedLimit) || parsedLimit < 1) {
          res.status(400).json({ error: "limit phải là số nguyên >= 1" });
          return;
        }
        limit = Math.min(parsedLimit, PT_DISCOVERY_MAX_LIMIT);
      }

      // Parse và kiểm các bộ lọc số
      let minPrice: number | undefined;
      let maxPrice: number | undefined;
      let provinceCode: number | undefined;
      let wardCode: number | undefined;
      let areaProvince: number | undefined;
      let areaWard: number | undefined;

      if (req.query.minPrice !== undefined) {
        minPrice = Number(req.query.minPrice);
        if (
          typeof req.query.minPrice !== "string" ||
          req.query.minPrice.trim() === "" ||
          !Number.isFinite(minPrice) ||
          minPrice < 0
        ) {
          res.status(400).json({ error: "minPrice phải là số không âm" });
          return;
        }
      }
      if (req.query.maxPrice !== undefined) {
        maxPrice = Number(req.query.maxPrice);
        if (
          typeof req.query.maxPrice !== "string" ||
          req.query.maxPrice.trim() === "" ||
          !Number.isFinite(maxPrice) ||
          maxPrice < 0
        ) {
          res.status(400).json({ error: "maxPrice phải là số không âm" });
          return;
        }
      }
      if (
        minPrice !== undefined &&
        maxPrice !== undefined &&
        minPrice > maxPrice
      ) {
        res.status(400).json({ error: "minPrice phải <= maxPrice" });
        return;
      }
      if (req.query.provinceCode !== undefined) {
        const parsed = parseStrictQueryInt(req.query.provinceCode);
        if (parsed === null) {
          res.status(400).json({ error: "provinceCode phải là số nguyên" });
          return;
        }
        provinceCode = parsed;
      }
      if (req.query.wardCode !== undefined) {
        const parsed = parseStrictQueryInt(req.query.wardCode);
        if (parsed === null) {
          res.status(400).json({ error: "wardCode phải là số nguyên" });
          return;
        }
        wardCode = parsed;
        // Mã phường chỉ có nghĩa trong một tỉnh: cùng một số được dùng lại ở nhiều tỉnh, nên lọc riêng theo nó sẽ lặng lẽ khớp các phường mà người gọi không định chọn. Form tìm kiếm đã ghép cặp hai thứ;
        // chỉ ép ở đó thì quy tắc không còn với mọi bên gọi không phải form.
        if (provinceCode === undefined) {
          res
            .status(400)
            .json({ error: "wardCode phải đi kèm provinceCode" });
          return;
        }
      }
      const parsedArea = parseAreaParamsFromQuery(req.query);
      if ("error" in parsedArea) {
        res.status(400).json({ error: parsedArea.error });
        return;
      }
      areaProvince = parsedArea.areaProvince;
      areaWard = parsedArea.areaWard;

      const searchCity = typeof req.query.searchCity === "string" ? req.query.searchCity : undefined;
      const searchDistrict = typeof req.query.searchDistrict === "string" ? req.query.searchDistrict : undefined;
      const gymId = typeof req.query.gymId === "string" ? req.query.gymId : undefined;
      let specialties: string[] | undefined;
      if (req.query.specialties !== undefined) {
        const rawSpecialties = Array.isArray(req.query.specialties)
          ? req.query.specialties.flatMap((v) => String(v).split(","))
          : String(req.query.specialties).split(",");
        const cleaned = rawSpecialties.map((s) => s.trim()).filter(Boolean);
        if (cleaned.length > 0) specialties = cleaned;
      }

      // Lấy các gym còn hiệu lực của người xem một lần TRƯỚC truy vấn, để SQL thứ tự mặc định ưu tiên SAME_GYM toàn cục và enrichForDiscovery dùng lại đúng tập đó cho matchReason.
      const activeViewerGymIds = await viewerGymIds(req.user?.id);

      // Lọc, sắp xếp và phân trang toàn cục trong SQL (không lấy limit:1000 rồi sắp xếp bằng JS).
      const { pts: profiles, hasMore } = await profileRepository.findPTsPaged({
        q: q?.trim() || undefined,
        minPrice,
        maxPrice,
        sessionMode,
        provinceCode,
        wardCode,
        searchCity,
        searchDistrict,
        gymId,
        specialties,
        sortBy,
        viewerGymIds: activeViewerGymIds.size > 0 ? [...activeViewerGymIds] : undefined,
        page,
        limit,
      });

      const signed = await hydrateDiscoveryPublicPts(profiles, req.user?.id, { areaProvince, areaWard }, activeViewerGymIds);

      res.json({ pts: signed, hasMore });
    } catch (error) {
      logger.error(error, "List PTs error");
      res.status(500).json({ error: "Internal server error" });
    }
  },

  /** Tìm PT theo vị trí / con trỏ epoch qua POST body để toạ độ GPS không bao giờ nằm trên URL hay log. */
  async searchPTs(req: AuthRequest, res: Response): Promise<void> {
    try {
      const parsed = parseSearchPtsBody(req.body);
      if ("error" in parsed) {
        res.status(400).json({ error: parsed.error, code: "VALIDATION_ERROR" });
        return;
      }

      const activeViewerGymIds = await viewerGymIds(req.user?.id);
      const { pts: profiles, metaByUserId, nextCursor, hasMore, appliedScope } =
        await profileRepository.searchPTsCursor({
          ...parsed.value,
          viewerGymIds: activeViewerGymIds.size > 0 ? [...activeViewerGymIds] : undefined,
        });

      const signed = await hydrateDiscoveryPublicPts(
        profiles,
        req.user?.id,
        { areaProvince: parsed.value.areaProvince, areaWard: parsed.value.areaWard },
        activeViewerGymIds,
        metaByUserId,
      );

      res.json({ pts: signed, nextCursor, hasMore, appliedScope });
    } catch (err: unknown) {
      if (err instanceof InvalidCursorError) {
        res.status(err.status).json({ error: err.message, code: err.code });
        return;
      }
      if (err instanceof CursorExpiredError || err instanceof CursorFilterMismatchError) {
        res.status(err.status).json({ error: err.message, code: err.code });
        return;
      }
      if (err instanceof CursorSecretUnavailableError) {
        logger.error({ code: err.code }, "PT search cursor key missing");
        res.status(err.status).json({ error: "Tìm kiếm tạm thời chưa khả dụng", code: err.code });
        return;
      }
      if (isStatementTimeoutError(err)) {
        // Không bao giờ log lỗi / tham số thô, vì tham số SQL có thể chứa toạ độ của người xem.
        logger.warn({ code: "QUERY_TIMEOUT" }, "PT search timed out");
        res.status(503).json({ error: "Truy vấn tìm kiếm quá thời gian cho phép", code: "QUERY_TIMEOUT" });
        return;
      }
      logger.error(
        { code: (err as any)?.code ?? null, name: err instanceof Error ? err.name : "Error" },
        "Search PTs error",
      );
      res.status(500).json({ error: "Internal server error" });
    }
  },

  /** Profile công khai của một PT, với đủ trường khám phá + đánh giá và các review có bình luận mới nhất. */
  async getPTDetail(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { userId } = req.params;
      const parsedArea = parseAreaParamsFromQuery(req.query);
      if ("error" in parsedArea) {
        res.status(400).json({ error: parsedArea.error });
        return;
      }

      // Cùng quy tắc hiển thị với danh sách (ptPublicWhere): trainer bị đình chỉ / hạn chế / chưa được duyệt cũng là 404 ở đây, nên một id gõ vào URL không qua mặt được bộ lọc mà danh sách áp dụng.
      const source = await profileRepository.findPublicPtByUserId(userId);
      if (!source) {
        res.status(404).json({ error: "PT not found" });
        return;
      }

      const activeViewerGymIds = await viewerGymIds(req.user?.id);
      const [[hydratedPt], recentReviews, ratingDistribution] = await Promise.all([
        hydrateDiscoveryPublicPts(
          [source],
          req.user?.id,
          { areaProvince: parsedArea.areaProvince, areaWard: parsedArea.areaWard },
          activeViewerGymIds,
        ),
        ptReviewRepository.recentCommentsForPt(userId, 5),
        ptReviewRepository.ratingDistributionForPt(userId),
      ]);

      res.json({
        ...(hydratedPt as any),
        recentReviews,
        ratingDistribution,
      });
    } catch (error) {
      logger.error(error, "Get PT detail error");
      res.status(500).json({ error: "Internal server error" });
    }
  },

  async becomePT(req: AuthRequest, res: Response): Promise<void> {
    try {
      const result = await profileService.becomePT(
        req.user!.id,
        req.user!.role,
      );
      res.json(result);
    } catch (error: any) {
      logger.error(error, "Become PT error");
      res.status(error.message?.includes("not allowed") ? 403 : 500).json({
        error: error.message || "Internal server error",
      });
    }
  },

  async deleteProfile(req: AuthRequest, res: Response): Promise<void> {
    try {
      const result = await profileService.deleteProfile(req.user!.id);
      res.json(result);
    } catch (error) {
      logger.error(error, "Delete profile error");
      res.status(500).json({ error: "Internal server error" });
    }
  },

  async adminSetPTStatus(req: AuthRequest, res: Response): Promise<void> {
    try {
      if (req.user?.role !== "ADMIN") {
        res.status(403).json({ error: "Forbidden: admin role required" });
        return;
      }

      const body = adminPTStatusSchema.parse(req.body);
      const result = await profileService.adminSetPTStatus(
        req.params.userId,
        body.isPT,
      );
      res.json(result);
    } catch (error: any) {
      if (error instanceof z.ZodError) {
        res
          .status(400)
          .json({ error: "Validation failed", details: error.errors });
        return;
      }
      logger.error(error, "Admin set PT status error");
      res.status(500).json({ error: "Internal server error" });
    }
  },

  /** Trả { summary: { [userId]: contractCount } } cho các user id. API Gateway gọi để làm giàu danh sách quản lý user của admin.
   */
  async adminContractsSummary(req: AuthRequest, res: Response): Promise<void> {
    try {
      // Phòng thủ nhiều lớp: gateway cũng chặn /profile/admin/* bằng requireRoles("ADMIN"), nhưng service này không bao giờ được giả định không có đường nào khác tới được nó (cấu hình proxy sai, bên gọi nội bộ sau này, ...): tự kiểm lại độc lập.
      if (req.user?.role !== "ADMIN") {
        res.status(403).json({ error: "Forbidden: admin role required" });
        return;
      }
      // Một danh sách admin có phân trang chỉ cần số đếm của các id trên trang. Với `userIds=a,b,c` (1..200) số đếm chỉ lấy cho đúng các id đó, không quét mọi hợp đồng.
      if (req.query.userIds !== undefined) {
        const raw = typeof req.query.userIds === "string" ? req.query.userIds : "";
        const ids = [...new Set(raw.split(",").map((x) => x.trim()).filter(Boolean))];
        if (ids.length === 0 || ids.length > 200) {
          res.status(400).json({
            error: "Cần từ 1 đến 200 mã người dùng, cách nhau bằng dấu phẩy",
            code: "INVALID_USER_IDS",
          });
          return;
        }
        res.json({ summary: await contractRepository.countByUsers(ids) });
        return;
      }
      // Lấy mọi hợp đồng THẬT và gộp số đếm trong repository (không cắt ở 10k)
      // Truyền mọi user id đang hoạt động rút từ các hợp đồng THẬT
      const allContracts = await contractRepository.findAll(0);
      const userIds = [
        ...new Set([
          ...allContracts.map((c) => c.ptUserId),
          ...allContracts.map((c) => c.clientUserId),
        ]),
      ];
      const summary = await contractRepository.countByUsers(userIds);
      res.json({ summary });
    } catch (error) {
      logger.error(error, "Admin contracts summary error");
      res.status(500).json({ error: "Internal server error" });
    }
  },

  /** Trả thống kê chung của hệ thống cho dashboard admin. */
  async adminGetStats(req: AuthRequest, res: Response): Promise<void> {
    try {
      if (req.user?.role !== "ADMIN") {
        res.status(403).json({ error: "Forbidden: admin role required" });
        return;
      }
      const activeContracts = await contractRepository.countActive();

      // Tính thống kê OCR của 7 ngày gần nhất
      const sevenDaysAgo = new Date();
      sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);

      const inbodyStats = await prisma.inBodyEntry.groupBy({
        by: ["status"],
        where: {
          createdAt: { gte: sevenDaysAgo },
        },
        _count: true,
      });

      const ocrStats = {
        total: inbodyStats.reduce((acc, curr) => acc + curr._count, 0),
        extracted:
          inbodyStats.find((s) => s.status === "extracted")?._count || 0,
        manual: inbodyStats.find((s) => s.status === "manual")?._count || 0,
        pending: inbodyStats.find((s) => s.status === "pending")?._count || 0,
      };

      res.json({ activeContracts, ocrStats });
    } catch (error) {
      logger.error(error, "Admin get stats error");
      res.status(500).json({ error: "Internal server error" });
    }
  },

  async toggleAcceptingClients(req: AuthRequest, res: Response): Promise<void> {
    try {
      const { isAcceptingClients, notAcceptingReason } = req.body;
      const { profile } = await profileService.toggleAcceptingClients(
        req.user!.id,
        isAcceptingClients,
        notAcceptingReason
      );

      // Đóng cửa làm ẩn nút mua, nên một client đang mua dở và một PT nói "tôi chưa từng ngừng nhận khách" cần một bản ghi có ngày của lần chuyển đổi.
      await auditService.record({
        actorUserId: req.user!.id,
        action: isAcceptingClients
          ? "PT_ACCEPTING_CLIENTS_ON"
          : "PT_ACCEPTING_CLIENTS_OFF",
        entityType: AuditEntityType.PT_PROFILE,
        entityId: req.user!.id,
        metadata: { notAcceptingReason: notAcceptingReason ?? null },
        ...auditMeta(req),
      });

      res.json({ profile });
    } catch (error) {
      logger.error(error, "Toggle accepting clients error");
      res.status(500).json({ error: "Internal server error" });
    }
  },
};
