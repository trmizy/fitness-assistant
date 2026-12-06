import { PrismaClient, PTApplicationStatus } from "../generated/prisma";
import { canonicalizePtDocumentUrl } from "../utils/ptDocumentUrl.util";
import { normalizeCertDate } from "../utils/ptCertDate.util";

const prisma = new PrismaClient();

// Whitelist các trường ứng viên được ghi qua saveDraft (trường lạ như status, userProfileId bị bỏ qua)
const WRITABLE_FIELDS = new Set([
  "phoneNumber",
  "nationalIdNumber",
  "currentAddress",
  "idCardFrontUrl",
  "idCardBackUrl",
  "portraitPhotoUrl",
  "yearsOfExperience",
  "educationBackground",
  "previousWorkExperience",
  "professionalBio",
  "mainSpecialties",
  "targetClientGroups",
  "primaryTrainingGoals",
  "trainingMethodsApproach",
  "portfolioUrl",
  "linkedinUrl",
  "websiteUrl",
  "socialLinks",
  "availabilityNotes",
  "availableTimeSlots",
  "serviceMode",
  "operatingAreas",
  "desiredSessionPrice",
  "availableDays",
  "availableFrom",
  "availableUntil",
  "gymAffiliation",
  "packagePrice",
  "sessionsPerPackage",
  "monthlyProgramPrice",
  "additionalPricingNotes",
  "onlinePricePerSession",
  "offlinePricePerSession",
  "onlinePackagePrice",
  "offlinePackagePrice",
  "otherReferences",
  "availabilityBlocks",
  "sessionDurationMinutes",
  // Location fields
  "residenceProvinceCode",
  "residenceWardCode",
  "residenceAddressLine",
  "residenceLegacyDistrictName",
  "applicationTrainingLocations",
]);

const CERT_WRITABLE_FIELDS = new Set([
  "certificateName",
  "issuingOrganization",
  "isCurrentlyValid",
  "certificationStatus",
  "issueDate",
  "expirationDate",
  "certificateFileUrl",
]);

const MEDIA_WRITABLE_FIELDS = new Set(["groupType", "fileUrl", "label"]);

function pickFields(
  obj: Record<string, any>,
  allowed: Set<string>,
): Record<string, any> {
  const result: Record<string, any> = {};
  for (const key of allowed) {
    if (obj[key] !== undefined) {
      result[key] = obj[key];
    }
  }
  return result;
}

function sanitizeCert(c: any): Record<string, any> {
  const clean = pickFields(c, CERT_WRITABLE_FIELDS);
  // Trường DateTime của Prisma: "" -> null, "YYYY-MM-DD" trần -> Date (chuỗi thô bị Prisma từ chối)
  if ("issueDate" in clean) clean.issueDate = normalizeCertDate(clean.issueDate, "Ngày cấp chứng chỉ");
  if ("expirationDate" in clean) clean.expirationDate = normalizeCertDate(clean.expirationDate, "Ngày hết hạn chứng chỉ");
  if (clean.certificateFileUrl) clean.certificateFileUrl = canonicalizePtDocumentUrl(clean.certificateFileUrl);
  return clean;
}

export type AdminListFilters = {
  status?: PTApplicationStatus;
  search?: string;
  /**
   * Ô tìm theo tên / email ứng viên của danh sách admin. Mỗi từ gõ vào phải khớp họ, tên hoặc email, không phân biệt hoa thường
   * và dấu ("nguyen minh" tìm ra "Nguyễn Minh Khoa").
   */
  q?: string;
  /** "oldest": thứ tự hàng đợi duyệt (nộp sớm nhất trước); mặc định mới nhất trước. */
  order?: "oldest";
};

/** Viết thường + bỏ dấu tiếng Việt (đúng dạng cột first_name_normalized / last_name_normalized của user_profiles lưu). */
function foldWord(value: string): string {
  return value.normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[đĐ]/g, "d").toLowerCase();
}

function adminListWhere(filters: AdminListFilters) {
  const { status, search } = filters;
  const words = (typeof filters.q === "string" ? filters.q : "").trim().split(/\s+/).filter(Boolean).slice(0, 6);
  return {
    ...(status && { status }),
    ...(words.length > 0 && {
      AND: words.map((w) => {
        const f = foldWord(w);
        return {
          userProfile: {
            OR: [
              { firstNameNormalized: { contains: f } },
              { lastNameNormalized: { contains: f } },
              { firstName: { contains: w, mode: "insensitive" as const } },
              { lastName: { contains: w, mode: "insensitive" as const } },
              { email: { contains: w, mode: "insensitive" as const } },
            ],
          },
        };
      }),
    }),
    ...(search && {
      OR: [
        { phoneNumber: { contains: search } },
        {
          professionalBio: {
            contains: search,
            mode: "insensitive" as const,
          },
        },
      ],
    }),
  };
}

export const ptApplicationRepository = {
  /** Đếm số dòng audit PT_APPLICATION_REJECTED của ứng viên này (entityType PT_PROFILE, entityId = userId). */
  countRejectionAudits: (userId: string, action: string) =>
    prisma.auditLog.count({ where: { entityType: "PT_PROFILE", entityId: userId, action } }),

  /** Ghi một dòng audit cho mỗi lần từ chối; lỗi thì ném ra (caller không được đổi trạng thái đơn trong trường hợp đó). */
  recordRejectionAudit: (a: {
    action: string;
    reviewerUserId: string;
    applicantUserId: string;
    applicationId: string;
    rejectionReason?: string;
  }) =>
    prisma.auditLog.create({
      data: {
        actorUserId: a.reviewerUserId,
        action: a.action,
        entityType: "PT_PROFILE",
        entityId: a.applicantUserId,
        metadata: { applicationId: a.applicationId, rejectionReason: a.rejectionReason ?? null },
      },
    }),

  findByUserId: async (userId: string) => {
    return prisma.pTApplication.findFirst({
      where: { userProfile: { userId } },
      include: {
        certificates: true,
        media: true,
      },
    });
  },

  findById: async (id: string) => {
    return prisma.pTApplication.findUnique({
      where: { id },
      include: {
        certificates: true,
        media: true,
        userProfile: true,
      },
    });
  },

  /**
   * Tra ngược từ tên file giấy tờ ra đơn (và chủ sở hữu) đang giữ file đó, trên mọi trường chứa URL (CCCD mặt trước/sau, chân dung,
   * file chứng chỉ, media khác). Trả null nếu không đơn nào tham chiếu tên file này; caller phải coi là "không tìm thấy"
   * (không để lộ cho người không phải chủ biết tên file có tồn tại hay không).
   */
  findOwnerByDocumentFilename: async (filename: string) => {
    const url = `/uploads/pt-applications/${filename}`;
    return prisma.pTApplication.findFirst({
      where: {
        OR: [
          { idCardFrontUrl: url },
          { idCardBackUrl: url },
          { portraitPhotoUrl: url },
          { certificates: { some: { certificateFileUrl: url } } },
          { media: { some: { fileUrl: url } } },
        ],
      },
      include: { userProfile: true },
    });
  },

  upsertDraft: async (userProfileId: string, data: any) => {
    const { certificates, media, ...raw } = data;
    const baseData = pickFields(raw, WRITABLE_FIELDS);
    // Chuẩn hoá URL trước khi lưu (xem canonicalizePtDocumentUrl): client có thể gửi lại link ký có hạn nhận từ lần đọc trước,
    // link đó không bao giờ được lưu nguyên.
    for (const field of ["idCardFrontUrl", "idCardBackUrl", "portraitPhotoUrl"] as const) {
      if (field in baseData) baseData[field] = canonicalizePtDocumentUrl(baseData[field]);
    }

    // Một transaction cho cả đơn, đồng bộ trường tìm kiếm sang profile, chứng chỉ và media: lỗi giữa chừng thì không ghi gì.
    return prisma.$transaction(async (tx) => {
      const application = await tx.pTApplication.upsert({
        where: { userProfileId },
        update: {
          ...baseData,
          updatedAt: new Date(),
        },
        create: {
          userProfileId,
          ...baseData,
          status: PTApplicationStatus.DRAFT,
        },
      });

      // Đồng bộ các trường phục vụ tìm kiếm sang UserProfile (chuyên môn, tỉnh/phường/quận của nơi tập chính, phòng gym)
      const profileUpdate: any = {};
      if (baseData.mainSpecialties) {
        profileUpdate.specialties = baseData.mainSpecialties;
      }
      
      const locs = baseData.applicationTrainingLocations;
      if (locs && Array.isArray(locs) && locs.length > 0) {
        const primary = locs.find((l: any) => l.isPrimary) || locs[0];
        if (primary) {
          if (primary.provinceCode) profileUpdate.searchCity = primary.provinceCode.toString();
          if (primary.wardCode) profileUpdate.searchWard = primary.wardCode.toString();
          if (primary.legacyDistrictName) profileUpdate.searchDistrict = primary.legacyDistrictName;
          if (primary.gymId) profileUpdate.gymId = primary.gymId;
        }
      }

      if (Object.keys(profileUpdate).length > 0) {
        await tx.userProfile.update({
          where: { id: userProfileId },
          data: profileUpdate,
        });
      }

      // Có gửi certificates thì thay toàn bộ: xoá hết rồi tạo lại, bỏ các dòng không có tên chứng chỉ
      if (certificates) {
        await tx.pTApplicationCertificate.deleteMany({
          where: { applicationId: application.id },
        });
        const validCerts = certificates
          .map(sanitizeCert)
          .filter((c: any) => c.certificateName); // skip empty rows
        if (validCerts.length > 0) {
          await tx.pTApplicationCertificate.createMany({
            data: validCerts.map((c: any) => ({
              ...c,
              applicationId: application.id,
            })),
          });
        }
      }

      // Có gửi media thì thay toàn bộ như certificates: xoá hết rồi tạo lại, bỏ các dòng không có fileUrl
      if (media) {
        await tx.pTApplicationMedia.deleteMany({
          where: { applicationId: application.id },
        });
        const validMedia = media
          .map((m: any) => pickFields(m, MEDIA_WRITABLE_FIELDS))
          .map((m: any) => (m.fileUrl ? { ...m, fileUrl: canonicalizePtDocumentUrl(m.fileUrl) } : m))
          .filter((m: any) => m.fileUrl); // skip empty entries
        if (validMedia.length > 0) {
          await tx.pTApplicationMedia.createMany({
            data: validMedia.map((m: any) => ({
              ...m,
              applicationId: application.id,
            })),
          });
        }
      }

      return tx.pTApplication.findUnique({
        where: { id: application.id },
        include: { certificates: true, media: true },
      });
    });
  },

  updateStatus: async (
    id: string,
    status: PTApplicationStatus,
    extra: any = {},
  ) => {
    return prisma.pTApplication.update({
      where: { id },
      data: {
        status,
        ...extra,
        updatedAt: new Date(),
      },
    });
  },

  /**
   * `paging` là tuỳ chọn: không có thì trả mọi dòng. Có thì cùng thứ tự đó được cắt trang (skip/take), thêm `id` làm khoá phụ để
   * hai dòng có cùng submittedAt (hoặc chưa có) không bị đổi chỗ giữa các trang.
   */
  findAll: async (
    filters: AdminListFilters,
    paging?: { page: number; limit: number },
  ) => {
    return prisma.pTApplication.findMany({
      where: adminListWhere(filters),
      include: {
        userProfile: true,
        certificates: true,
        media: true,
      },
      orderBy:
        filters.order === "oldest"
          ? [{ submittedAt: "asc" as const }, { id: "asc" as const }]
          : paging
            ? [{ submittedAt: "desc" as const }, { id: "asc" as const }]
            : { submittedAt: "desc" as const },
      ...(paging ? { skip: (paging.page - 1) * paging.limit, take: paging.limit } : {}),
    });
  },

  /** Tổng số dòng khớp cùng bộ lọc với findAll (cho header X-Total-Count của danh sách phân trang). */
  countAll: async (filters: AdminListFilters) =>
    prisma.pTApplication.count({ where: adminListWhere(filters) }),
};
