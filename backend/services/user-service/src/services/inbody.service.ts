import { logger } from "@gym-coach/shared";
import { inbodyRepository } from "../repositories/inbody.repository";
import { profileRepository } from "../repositories/profile.repository";
import { contractRepository } from "../repositories/contract.repository";
import { assertPtMayAct, assertPtMayActOnContract } from "./pt-restriction.service";
import { extractInBodyVision } from "./inbody-vision.service";
import { triggerInBodyReassessmentSafe } from "../clients/fitness-service.client";
import {
  assertInBodyConsistent,
  inbodyError,
  parseInBodyInput,
  INBODY_INVALID_INPUT,
} from "./inbody.validation";
import {
  ocrExtractionsTotal,
  ocrExtractionDuration,
  inbodyUploadsTotal,
} from "@gym-coach/shared";

function startOfUtcDay(d: Date): Date {
  const x = new Date(d);
  x.setUTCHours(0, 0, 0, 0);
  return x;
}

function err(message: string, status: number, code?: string) {
  return Object.assign(new Error(message), { status, ...(code ? { code } : {}) });
}

// Mỗi user chỉ có tối đa một bản ghi InBody mỗi ngày: cột `dateOnly` (migration inbody_unique_per_day) là khoá duy nhất.
// Nhận diện lỗi P2002 của Prisma để service ném lại thành 409 gọn, thay vì để controller nhận lỗi Prisma thô rồi trả 500.
function isUniqueViolation(e: any): boolean {
  return (
    e?.code === "P2002" || /unique constraint/i.test(String(e?.message || ""))
  );
}

/** Sau mỗi lần ghi/sửa/xoá InBody, đẩy chỉ số mới nhất sang UserProfile để
 *  profile.currentWeight luôn bằng cân nặng của lần đo InBody gần nhất.
 */
async function syncLatestInBodyToProfile(userId: string): Promise<void> {
  const latest = await inbodyRepository.findLatestByUserId(userId);
  if (!latest) return;
  const patch: Record<string, unknown> = {};
  if (typeof latest.weight === "number") patch.currentWeight = latest.weight;
  if (Object.keys(patch).length > 0) {
    // source: "INBODY" chỉ có tác dụng khi đây là lần đầu profile có cân nặng (xem profileRepository.upsert);
    // các lần sync sau không đổi gì vì startingWeight đã được đặt.
    await profileRepository.upsert(userId, patch, { source: "INBODY" });
  }
}

/**
 * Mỡ nội tạng (Float) và BMR (Int) là tuỳ chọn. Form xác nhận gửi parseFloat() của chuỗi người dùng gõ, nên ô bị xoá trống sẽ thành NaN
 * và BMR kiểu 1650.5 sẽ bị cột Int từ chối: bỏ giá trị không hữu hạn hoặc <= 0, làm tròn BMR về số nguyên, mỡ nội tạng về 1 chữ số thập phân.
 */
export function sanitizeOptionalMetrics<T extends Record<string, any>>(data: T): T {
  const out: Record<string, any> = { ...data };
  for (const key of ["visceralFat", "bmr"] as const) {
    if (!(key in out)) continue;
    const v = out[key];
    if (v === null || v === undefined || v === "") { delete out[key]; continue; }
    const num = Number(v);
    if (!Number.isFinite(num) || num <= 0) delete out[key];
    else out[key] = key === "bmr" ? Math.round(num) : Math.round(num * 10) / 10;
  }
  return out as T;
}

/**
 * Phiếu InBody in ngày theo kiểu ngày-trước ("07. 08. 2026"), model vision đôi khi đọc thành tháng-trước. Ngày đo không thể ở
 * tương lai, nên nếu ngày đọc được nằm ở tương lai mà đổi chỗ ngày/tháng ra một ngày quá khứ hợp lệ thì đổi lại (ví dụ phiếu
 * tháng 8 "08.12.2026" bị đọc thành 2026-12-08). Trường hợp khác giữ nguyên để người dùng tự xác nhận.
 */
export function fixDayMonthSwap(isoDate: string, now: Date = new Date()): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (!m) return isoDate;
  const today = now.toISOString().slice(0, 10);
  if (isoDate <= today) return isoDate;
  const [, y, mo, d] = m;
  if (Number(d) > 12) return isoDate;
  const swapped = `${y}-${d}-${mo}`;
  const check = new Date(`${swapped}T00:00:00Z`);
  return !isNaN(check.getTime()) && check.toISOString().slice(0, 10) === swapped && swapped <= today ? swapped : isoDate;
}

/** True khi kết quả vision có ít nhất một chỉ số lõi thật (cân nặng, khối cơ hoặc khối mỡ > 0). */
export function hasReadableInBodyMetrics(result: any): boolean {
  const positive = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v > 0;
  return (
    positive(result?.weight) ||
    positive(result?.skeletal_muscle_mass) ||
    positive(result?.body_fat_mass)
  );
}

// Dữ liệu InBody thuộc về từng user: mọi hàm đọc/sửa/xoá đều đối chiếu userId từ token, không tin userId trong body.
export const inbodyService = {
  async getHistory(userId: string) {
    return inbodyRepository.findByUserId(userId);
  },

  // PT chỉ đọc được lịch sử InBody của client KHI giữa hai bên có hợp đồng đang ACTIVE. Không có cờ cấu hình và không có phương án
  // dự phòng cho COMPLETED: hợp đồng COMPLETED / CANCELLED / EXPIRED / REJECTED / chưa thanh toán, PT khác, hay không có quan hệ
  // đều trả 403. Client tự đọc dữ liệu của mình (getHistory) không bị ảnh hưởng và quy tắc này không xoá bản ghi nào.
  // Hệ thống không có cơ chế client cấp quyền riêng cho PT.
  async getClientHistory(ptUserId: string, clientUserId: string) {
    // PT đang bị hạn chế thì không đọc được dữ liệu cơ thể của client (quyền huấn luyện bị tạm dừng cùng hợp đồng).
    await assertPtMayAct(ptUserId);
    const contract = await contractRepository.findActivePtClientPair(ptUserId, clientUserId);
    if (!contract) {
      throw err("No active coaching relationship with this client", 403);
    }
    // Hợp đồng bị tạm dừng riêng (phạm vi CONTRACT) cũng đóng quyền xem dữ liệu cơ thể của chính client đó.
    await assertPtMayActOnContract(ptUserId, contract.id);
    return inbodyRepository.findByUserId(clientUserId);
  },

  async getLatest(userId: string) {
    return inbodyRepository.findLatestByUserId(userId);
  },

  // Tra cứu gọn phía server cho fitness-service khi đối chiếu dự báo: chỉ cần "lần đo gần nhất tại/trước một ngày cụ thể
  // trong quá khứ", không cần tải cả lịch sử của user.
  async getLatestOnOrBefore(userId: string, cutoff: Date) {
    return inbodyRepository.findLatestByUserIdOnOrBefore(userId, cutoff);
  },

  async createEntry(userId: string, raw: unknown) {
    // Chỉ nhận các trường nằm trong whitelist và kiểm tra khoảng giá trị: userId/id/createdAt và key lạ không lọt qua đây;
    // sai kiểu hoặc ngoài khoảng thì trả 400 kèm message tiếng Việt, không bao giờ là 500.
    const data = parseInBodyInput(raw, "create");
    if (data.weight === undefined) {
      throw inbodyError("Cần nhập Cân nặng", 400, INBODY_INVALID_INPUT, "weight");
    }
    inbodyUploadsTotal.inc({ method: "manual" });
    const measuredDate = data.date ?? new Date();
    const dateOnly = startOfUtcDay(measuredDate);

    // Form nhập tay chỉ bắt buộc "Cân nặng" và "Ngày kiểm tra"; các trường khác, kể cả "Mỡ cơ thể (kg)" (bodyFat), đều hiển
    // thị là tuỳ chọn. Nhưng bodyFat là cột không cho null, nên một lần gửi hợp lý (cân nặng + % mỡ, bỏ qua ô kg mà nhiều
    // người không biết) từng dính lỗi validation của Prisma và trả 500 thô, frontend không có message để hiển thị.
    // Vì vậy tính bodyFat = cân nặng x bodyFatPct/100 khi thiếu mà tính được; chỉ trả 400 khi thật sự không có cách nào biết.
    let bodyFat = data.bodyFat;
    if (bodyFat === undefined && data.bodyFatPct != null) {
      bodyFat = Math.round(data.weight * (data.bodyFatPct / 100) * 10) / 10;
    }
    if (bodyFat === undefined) {
      throw err("Cần nhập Mỡ cơ thể (kg) hoặc % Mỡ cơ thể để tính ra được", 400, INBODY_INVALID_INPUT);
    }

    // Cùng loại lỗi với bodyFat: "Cơ bắp (kg)" (muscleMass) hiển thị là tuỳ chọn trên form nhưng là cột không cho null và
    // không có cách suy ra (khối cơ xương không tính được hợp lý từ cân nặng/mỡ), nên để trống từng gây lỗi Prisma và 500 thô.
    // Giờ từ chối rõ ràng bằng 400.
    if (data.muscleMass === undefined) {
      throw err("Cần nhập Cơ bắp (kg)", 400, INBODY_INVALID_INPUT);
    }
    assertInBodyConsistent({ weight: data.weight, muscleMass: data.muscleMass, bodyFat });

    // Chiều ngược lại: có khối mỡ mà thiếu % thì bodyFatPct bị null và trang InBody hiện "null%", nên tính % từ bodyFat / cân nặng.
    const pctMissing = data.bodyFatPct === undefined || data.bodyFatPct === null || Number.isNaN(Number(data.bodyFatPct));
    const bodyFatPct = pctMissing && Number(data.weight) > 0 && Number(bodyFat) > 0
      ? Math.round((Number(bodyFat) / Number(data.weight)) * 1000) / 10
      : data.bodyFatPct;
    // `data` đã qua whitelist của parseInBodyInput (không có userId / id / createdAt), nên chỉ cần bỏ dateOnly khỏi phần update
    // (khoá ngày của bản ghi đã có không đổi). Upsert theo (userId, ngày): đo lại cùng ngày thì ghi đè bản ghi hôm đó.
    const payload = { ...sanitizeOptionalMetrics(data), bodyFat, ...(bodyFatPct != null && !Number.isNaN(Number(bodyFatPct)) ? { bodyFatPct } : {}), date: measuredDate, dateOnly };
    const { dateOnly: _d, ...updatePayload } = payload;
    const entry = await inbodyRepository.upsertByUserAndDate(
      userId,
      dateOnly,
      payload,
      updatePayload,
    );
    // Đồng bộ chỉ số InBody mới nhất sang profile để AI luôn đọc dữ liệu mới (lỗi sync bị nuốt, không làm hỏng việc lưu).
    await syncLatestInBodyToProfile(userId).catch(() => {});
    // Hỏi fitness-service xem lần đo mới có đáng kích hoạt đánh giá lại chu kỳ tự động không (best-effort, không chặn; việc
    // chống spam/cooldown nằm ở inbody-reassessment.service.ts bên fitness-service). triggerInBodyReassessmentSafe không
    // bao giờ throw (timeout ngắn, lỗi thì trả null) và không ảnh hưởng việc bản ghi InBody đã lưu thành công hay chưa.
    await triggerInBodyReassessmentSafe(userId);
    return entry;
  },

  // Client sửa bản ghi InBody (vd chỉnh kết quả OCR trước khi xác nhận). Chỉ chủ bản ghi được sửa; không phải chủ hoặc id
  // không tồn tại đều trả 404 giống nhau. Nếu đổi `date` thì tính lại `dateOnly` để ràng buộc một bản ghi/ngày vẫn đúng.
  // Chỉ các trường đo lường trong whitelist được sửa, không bao giờ sửa userId / id / createdAt / dateOnly.
  async updateEntry(userId: string, id: string, raw: unknown) {
    const existing = await inbodyRepository.findById(id);
    if (!existing || existing.userId !== userId) {
      throw err("Không tìm thấy bản ghi InBody", 404, "INBODY_NOT_FOUND");
    }
    const data = parseInBodyInput(raw, "patch");
    if (Object.keys(data).length === 0) {
      throw err("Không có dữ liệu hợp lệ để cập nhật", 400, INBODY_INVALID_INPUT);
    }
    assertInBodyConsistent({
      weight: data.weight ?? existing.weight,
      muscleMass: data.muscleMass ?? existing.muscleMass,
      bodyFat: data.bodyFat ?? existing.bodyFat,
    });
    const patch: Record<string, any> = { ...sanitizeOptionalMetrics(data) };
    if (data.date !== undefined) {
      patch.dateOnly = startOfUtcDay(data.date);
    }
    try {
      const updated = await inbodyRepository.update(id, patch);
      // Đồng bộ lại vì bản sửa có thể đổi cân nặng của bản ghi mới nhất.
      await syncLatestInBodyToProfile(userId).catch(() => {});
      // Giống createEntry: gọi kiểm tra đánh giá lại theo kiểu best-effort.
      await triggerInBodyReassessmentSafe(userId);
      return updated;
    } catch (e: any) {
      // Đổi ngày trùng với một bản ghi khác của cùng user thì vi phạm khoá duy nhất: trả 409.
      if (isUniqueViolation(e)) {
        throw err("Bản ghi InBody trong ngày đã tồn tại", 409, "INBODY_DUPLICATE_DAY");
      }
      throw e;
    }
  },

  // Chủ bản ghi được xoá bản ghi sai; người khác nhận đúng 404 như khi id không tồn tại (không để lộ bản ghi có tồn tại hay
  // không). Cân nặng trong profile được tính lại từ bản ghi mới nhất còn lại.
  async deleteEntry(userId: string, id: string) {
    const existing = await inbodyRepository.findById(id);
    if (!existing || existing.userId !== userId) {
      throw err("Không tìm thấy bản ghi InBody", 404, "INBODY_NOT_FOUND");
    }
    await inbodyRepository.delete(id);
    await syncLatestInBodyToProfile(userId).catch(() => {});
    return { deleted: true, id };
  },

  async extractFromImage(_userId: string, imagePath: string, uploadMimeType?: string) {
    const startTime = Date.now();
    try {
      const result = await extractInBodyVision(imagePath, uploadMimeType);

      // Ảnh không phải phiếu InBody sẽ trả về mọi chỉ số bằng 0/rỗng. Không đưa kết quả đó cho form xem lại (sẽ lưu toàn số 0
      // thành một lần đo thật) mà báo lỗi 422 cho người dùng.
      if (!hasReadableInBodyMetrics(result)) {
        ocrExtractionsTotal.inc({ status: "unreadable" });
        ocrExtractionDuration.observe((Date.now() - startTime) / 1000);
        throw err(
          "Không đọc được chỉ số từ ảnh. Hãy chụp lại rõ nét phiếu InBody (đủ sáng, không bị cắt) hoặc nhập tay.",
          422,
          "INBODY_SCAN_UNREADABLE",
        );
      }

      const durationSec = (Date.now() - startTime) / 1000;
      ocrExtractionsTotal.inc({ status: "success" });
      ocrExtractionDuration.observe(durationSec);
      inbodyUploadsTotal.inc({ method: "image" });

      const weight = result.weight || 0;
      const heightCm = result.height;
      const bodyFat = result.body_fat_mass || 0;
      const bmi =
        heightCm && heightCm > 0
          ? Math.round((weight / (heightCm / 100) ** 2) * 10) / 10
          : undefined;
      const bodyFatPct =
        weight > 0 && bodyFat > 0
          ? Math.round((bodyFat / weight) * 1000) / 10
          : undefined;

      // Đọc measurement_date từ kết quả OCR. Nếu là chuỗi ngày hợp lệ thì dùng làm ngày đo; nếu không thì để null
      // (frontend hiện ô chọn ngày, mặc định hôm nay).
      let measurementDate: string | null = null;
      if (
        result.measurement_date &&
        typeof result.measurement_date === "string"
      ) {
        const cleaned = result.measurement_date.trim();
        // Phải parse ra ngày thật và đủ dài (>= 8 ký tự) mới dùng.
        const parsed = new Date(cleaned);
        if (!isNaN(parsed.getTime()) && cleaned.length >= 8) {
          // Trả về dạng YYYY-MM-DD, đã sửa nếu model đọc nhầm ngày/tháng.
          measurementDate = fixDayMonthSwap(parsed.toISOString().slice(0, 10));
        }
      }

      const entryData = {
        // date là ngày đo đọc từ OCR, hoặc null.
        date: measurementDate,
        weight,
        height: heightCm,
        muscleMass: result.skeletal_muscle_mass || 0,
        bodyFat,
        bmi,
        bodyFatPct,
        // Đây đã là cột của InBodyEntry, nhưng trước đây không bao giờ được điền từ ảnh quét.
        ...(result.visceral_fat_level != null ? { visceralFat: result.visceral_fat_level } : {}),
        ...(result.bmr != null ? { bmr: Math.round(result.bmr) } : {}),

        rightArmMuscle: result.segmental_lean_analysis?.right_arm,
        leftArmMuscle: result.segmental_lean_analysis?.left_arm,
        trunkMuscle: result.segmental_lean_analysis?.trunk,
        rightLegMuscle: result.segmental_lean_analysis?.right_leg,
        leftLegMuscle: result.segmental_lean_analysis?.left_leg,

        rightArmFat: result.segmental_fat_analysis?.right_arm,
        leftArmFat: result.segmental_fat_analysis?.left_arm,
        trunkFat: result.segmental_fat_analysis?.trunk,
        rightLegFat: result.segmental_fat_analysis?.right_leg,
        leftLegFat: result.segmental_fat_analysis?.left_leg,

        status: "extracted",
        notes: "AI Extracted from image",
      };

      return { result, entryData };
    } catch (error: any) {
      if (error?.code === "INBODY_SCAN_UNREADABLE") throw error; // đã đếm metric "unreadable" ở trên
      if (error?.code === "INBODY_PII_MASK_FAILED") {
        // Che định danh thất bại (fail-closed): ảnh chưa được gửi cho AI nào. Giữ nguyên lỗi có kiểu (422 + code + thông báo tiếng Việt) để controller trả đúng cho client, không bọc thành "Failed to extract data".
        ocrExtractionsTotal.inc({ status: "pii_mask_failed" });
        ocrExtractionDuration.observe((Date.now() - startTime) / 1000);
        throw error;
      }
      const durationSec = (Date.now() - startTime) / 1000;
      ocrExtractionsTotal.inc({ status: "failure" });
      ocrExtractionDuration.observe(durationSec);

      logger.error({ error: "InBody extraction failed", message: error?.message });
      throw new Error(`Failed to extract data: ${error.message}`);
    }
  },
};
