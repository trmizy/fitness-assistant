import { Prisma, type GymCheckInSource } from '../generated/prisma';
import { hasPassedEndDate, hasStarted, hasVisitsLeft } from './membership-eligibility.service';
import { assertGymOpenForCheckin } from './checkin-gym-guard';

/**
 * QUY TẮC chung cho việc "hội viên bước vào phòng tập", dùng cho hai cách sinh ra một dòng `gym_checkins`:
 *   - hội viên tự quét QR của chi nhánh bằng phiên của mình (checkin.service.ts -> source QR), và
 *   - nhân viên lễ tân check-in hộ sau khi xác minh danh tính (assisted-checkin.service.ts -> ASSISTED, D15c).
 * Cả hai đều khóa dòng membership FOR UPDATE rồi chạy CÙNG một chuỗi kiểm tra + trừ lượt + hết hạn khi dùng lượt cuối +
 * cooldown chống quét đúp, nên hai đường không thể lệch nhau: check-in hộ không thể kéo dài gói, thêm lượt, qua mặt hạn
 * dùng
 * hay né cooldown mà quét QR sẽ bị chặn.
 */

export const COOLDOWN_MS = 60 * 1000; // one membership can't be recorded twice within 60s

export function checkinErr(message: string, status: number) {
  return Object.assign(new Error(message), { status });
}

// Dòng thô lấy từ câu SELECT … FOR UPDATE (cột snake_case).
export interface MembershipRow {
  id: string;
  status: string;
  /** Gói gia hạn xếp chồng: membership đã trả tiền nhưng ngày bắt đầu còn ở tương lai thì chưa dùng được (NOT_STARTED). Optional cho các dòng dựng tay. */
  start_date?: Date | null;
  end_date: Date | null;
  total_visits: number | null;
  used_visits: number;
  gym_id: string;
  client_id: string;
  plan_id: string;
  // Trạng thái của chính chi nhánh ĐƯỢC QUÉT — không phải chi nhánh mua gói ban đầu (có thể nay là chi nhánh khác hẳn;
  // xem câu truy vấn bên dưới).
  gym_status: string;
  gym_operational_status: string;
  /** N15C-11: ngày chủ gym dự kiến mở lại chi nhánh đang đóng tạm thời (chỉ để hiển thị). */
  gym_expected_reopen_at: Date | null;
}

type Tx = Prisma.TransactionClient;

/**
 * Khóa membership cho phép `clientId` vào chi nhánh `gymId`.
 *
 * Gói thuộc cấp thương hiệu (một chủ sở hữu, một brand — xem doc của GymMembershipPlan trong schema): điều kiện
 * check-in ở đây là
 * "GÓI của membership này có cùng THƯƠNG HIỆU với gym không", không phải "mua đúng gym này". Gym không có brand (gym
 * đơn lẻ cũ)
 * thì không khớp gì. Câu JOIN gyms cũng mang theo status + operational status của chi nhánh (Money-flow 2.5 / Vòng 4
 * C3):
 * chi nhánh đóng hoặc bị khóa thì chặn check-in.
 *
 * `membershipId` (chỉ đường check-in hộ) ghim đúng hợp đồng mà lễ tân đã xác minh; đường QR bỏ trống và nhận
 * "membership tốt nhất
 * của hội viên cho brand này" (ACTIVE trước, rồi mới nhất). Đường check-in hộ còn được khóa cả hợp đồng PENDING_ISSUE
 * (đang giữ)
 * — chỉ để bị từ chối cùng mã NOT_ACTIVE thay vì "không tìm thấy".
 */
export async function lockMembershipForCheckIn(
  tx: Tx,
  params: { gymId: string; clientId: string; membershipId?: string },
): Promise<MembershipRow> {
  const { gymId, clientId, membershipId } = params;
  const statusFilter = membershipId
    ? Prisma.sql`c.status IN ('ACTIVE', 'EXPIRED', 'PENDING_ISSUE')`
    : Prisma.sql`c.status IN ('ACTIVE', 'EXPIRED')`;
  const idFilter = membershipId ? Prisma.sql`AND c.id = ${membershipId}` : Prisma.empty;
  const rows = await tx.$queryRaw<MembershipRow[]>`
    SELECT c.id, c.status, c.start_date, c.end_date, c.total_visits, c.used_visits, c.gym_id, c.client_id, c.plan_id,
           scanned.status AS gym_status, scanned.operational_status AS gym_operational_status,
           scanned.expected_reopen_at AS gym_expected_reopen_at
    FROM gyms scanned
    JOIN gym_membership_plans p ON p.brand_id = scanned.brand_id
    JOIN gym_membership_contracts c ON c.plan_id = p.id
    WHERE scanned.id = ${gymId} AND scanned.brand_id IS NOT NULL AND c.client_id = ${clientId}
      AND ${statusFilter} ${idFilter}
    ORDER BY CASE
               WHEN c.status = 'ACTIVE' AND (c.start_date IS NULL OR c.start_date <= now()) AND (c.end_date IS NULL OR c.end_date > now()) THEN 0
               WHEN c.status = 'ACTIVE' AND c.start_date > now() THEN 1
               WHEN c.status = 'ACTIVE' THEN 2
               ELSE 3 END,
             CASE WHEN c.status = 'ACTIVE' AND c.start_date > now() THEN c.start_date END ASC NULLS LAST,
             c.created_at DESC
    LIMIT 1
    FOR UPDATE OF c`;
  if (rows.length === 0) throw checkinErr('NO_MEMBERSHIP', 403);
  return rows[0];
}

export interface AppliedCheckIn {
  checkinId: string;
  checkedInAt: Date;
  clientId: string;
  usedVisits: number;
  totalVisits: number | null;
  endDate: Date | null;
  planName: string | null;
}

/**
 * Mọi thứ sau khi khóa: chi nhánh đang mở -> lazy-expire -> ACTIVE -> chống quét đúp -> giới hạn lượt -> trừ lượt ->
 * hết hạn ngay khi dùng lượt cuối -> ghi dòng `gym_check_ins`. Ném mã lỗi có kiểu để UI map ra thông báo:
 * GYM_NOT_ACTIVE / NOT_ACTIVE / TOO_SOON / VISIT_LIMIT_REACHED (và NOT_STARTED cho gói xếp chồng chưa tới ngày).
 */
export async function applyMemberCheckIn(
  tx: Tx,
  m: MembershipRow,
  p: { gymId: string; clientId: string; checkedInBy: string; source: GymCheckInSource; assistedEventId?: string },
): Promise<AppliedCheckIn> {
  try {
    assertGymOpenForCheckin(m.gym_status, m.gym_operational_status);
  } catch (e: any) {
    // N15C-11: báo cho hội viên BIẾT KHI NÀO chi nhánh đóng tạm thời dự kiến mở lại, nếu chủ gym có đặt ngày.
    if (m.gym_operational_status === 'TEMPORARILY_CLOSED' && m.gym_expected_reopen_at) {
      e.expectedReopenAt = new Date(m.gym_expected_reopen_at).toISOString();
    }
    throw e;
  }

  // Lazy-expire: membership đã quá ngày kết thúc thì chuyển EXPIRED ngay lúc này, rồi mới yêu cầu ACTIVE.
  let status = m.status;
  if (status === 'ACTIVE' && hasPassedEndDate(m.end_date)) {
    await tx.gymMembershipContract.update({ where: { id: m.id }, data: { status: 'EXPIRED' } });
    status = 'EXPIRED';
  }
  if (status !== 'ACTIVE') throw checkinErr('NOT_ACTIVE', 409);
  // Gói gia hạn xếp chồng đang chờ sau gói hiện tại: đã trả tiền nhưng kỳ chưa bắt đầu — không ai vào cửa bằng nó sớm
  // được.
  if (!hasStarted(m.start_date)) throw checkinErr('NOT_STARTED', 409);

  // Chống quét đúp: một membership không được ghi hai lần trong COOLDOWN_MS (60 giây) -> TOO_SOON (429).
  const recent = await tx.gymCheckIn.findFirst({
    where: { membershipId: m.id, createdAt: { gte: new Date(Date.now() - COOLDOWN_MS) } },
    orderBy: { createdAt: 'desc' },
  });
  if (recent) throw checkinErr('TOO_SOON', 429);

  // Giới hạn lượt (total_visits null = không giới hạn).
  if (!hasVisitsLeft(m.total_visits, m.used_visits)) {
    throw checkinErr('VISIT_LIMIT_REACHED', 409);
  }

  const updated = await tx.gymMembershipContract.update({
    where: { id: m.id },
    data: { usedVisits: { increment: 1 } },
  });

  // Money-flow plan 3.7: membership vừa dùng lượt cuối là xong — chuyển EXPIRED ngay bây giờ thay vì chờ nó CŨNG qua
  // endDate
  // (sweep chỉ xét ngày hết hạn, mà ngày đó có thể còn nhiều tuần với gói dài). membershipPayout.sweep.ts có sẵn sẽ
  // giải phóng tiền
  // cho mọi membership EXPIRED ở nhịp kế tiếp qua findExpiredNotReleased — nó không quan tâm VÌ SAO hết hạn, chỉ cần đã
  // hết hạn,
  // nên chỉ cần lật trạng thái này là "kích hoạt giải phóng tiền"; không cần gọi giải phóng riêng.
  if (updated.totalVisits != null && updated.usedVisits >= updated.totalVisits) {
    await tx.gymMembershipContract.update({ where: { id: m.id }, data: { status: 'EXPIRED' } });
  }

  const checkin = await tx.gymCheckIn.create({
    data: {
      membershipId: m.id,
      gymId: p.gymId,
      clientId: p.clientId,
      checkedInBy: p.checkedInBy,
      source: p.source,
      assistedEventId: p.assistedEventId ?? null,
    },
  });
  const plan = await tx.gymMembershipPlan.findUnique({ where: { id: m.plan_id } });

  return {
    checkinId: checkin.id,
    checkedInAt: checkin.createdAt,
    clientId: p.clientId,
    usedVisits: updated.usedVisits,
    totalVisits: updated.totalVisits,
    endDate: updated.endDate,
    planName: plan?.name ?? null,
  };
}
