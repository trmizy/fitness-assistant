import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import type { SignOptions } from "jsonwebtoken";
import crypto from "crypto";
import { logger, isTestAccountEmail, testAccountsBlocked, TEST_ACCOUNT_BLOCKED_MESSAGE } from "@gym-coach/shared";

/** Tài khoản test/seed/eval (dùng domain email dành riêng, không gửi được thư; xem test-accounts trong @gym-coach/shared) không
 * được tạo trên server triển khai: tắt ở stack local/dev/test, mặc định bật trên Lambda (đặt TEST_ACCOUNTS_POLICY=allow|block để đổi). */
function assertNotTestAccount(email: string) {
  if (testAccountsBlocked() && isTestAccountEmail(email)) {
    throw { status: 400, code: "TEST_ACCOUNT_BLOCKED", message: TEST_ACCOUNT_BLOCKED_MESSAGE };
  }
}
import { authRepository, prisma } from "../repositories/auth.repository";
import type { Role } from "../generated/prisma";
import { passwordPolicyViolation } from "../models/auth.models";
import { relayPtActiveStateChange } from "./pt-deactivation-relay.service";
import type {
  ChangePasswordDto,
  RegisterStartDto,
  RegisterVerifyDto,
  UpdateMeDto,
  UpdateUserRoleDto,
} from "../models/auth.models";
import { joinDisplayName, sendOtpEmail, sendPlainEmail } from "./email.service";
import {
  SESSION_REPLACED_CODE,
  SESSION_REPLACED_MESSAGE,
  type SessionPlatform,
} from "./session-platform";

// Tự đặt lại mật khẩu (quên mật khẩu). Link có hiệu lực mặc định 1 giờ, ngắn hơn link 24 giờ do admin
// phát cho đối tác: link do chính người dùng vừa yêu cầu thường được dùng trong vài phút, và hộp thư
// bị lộ không nên giữ một credential còn sống cả ngày. Cooldown 60 giây giữa hai lần yêu cầu.
const SELF_RESET_TTL_HOURS = Number(process.env.SELF_RESET_TTL_HOURS || 1);
const SELF_RESET_COOLDOWN_SECONDS = Number(
  process.env.SELF_RESET_COOLDOWN_SECONDS || 60,
);
/** Một câu trả lời chung cho mọi email, có tài khoản hay không (xem authService.requestPasswordReset). */
const PASSWORD_RESET_REQUEST_MESSAGE =
  "Nếu email này có tài khoản, chúng tôi đã gửi liên kết đặt lại mật khẩu.";

/** Prisma P2025 (không có bản ghi để cập nhật) thì trả 404 gọn thay vì 500 không xử lý. */
function rethrowMissingUserAs404(error: unknown): never {
  if ((error as { code?: string } | null)?.code === "P2025") {
    throw { status: 404, message: "Không tìm thấy người dùng" };
  }
  throw error;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// Secret JWT: giá trị mặc định trong source chỉ dành cho dev, môi trường thật phải đặt JWT_SECRET / JWT_REFRESH_SECRET.
// Access token mặc định sống 15 phút, refresh token 7 ngày. OTP đăng ký: hiệu lực 10 phút, gửi lại cách nhau 60 giây, sai tối đa 5 lần.
const ACCESS_TOKEN_SECRET =
  process.env.JWT_SECRET || "dev_jwt_secret_change_in_production";
const REFRESH_TOKEN_SECRET =
  process.env.JWT_REFRESH_SECRET || "refresh-secret-key-change-in-production";
const ACCESS_TOKEN_EXPIRY =
  (process.env.JWT_ACCESS_EXPIRY as SignOptions["expiresIn"]) || "15m";
const REFRESH_TOKEN_EXPIRY =
  (process.env.JWT_REFRESH_EXPIRY as SignOptions["expiresIn"]) || "7d";
const OTP_EXPIRY_MINUTES = Number(process.env.OTP_EXPIRY_MINUTES || 10);
const OTP_RESEND_SECONDS = Number(process.env.OTP_RESEND_SECONDS || 60);
const OTP_MAX_ATTEMPTS = Number(process.env.OTP_MAX_ATTEMPTS || 5);

function generateAccessToken(
  userId: string,
  role: string,
  email: string,
  sessionId?: string,
): string {
  // `sid` (id phiên) để verifyToken từ chối access token của phiên đã bị đăng nhập mới trên cùng nền tảng thay thế.
  return jwt.sign(
    { userId, role, email, ...(sessionId ? { sid: sessionId } : {}) },
    ACCESS_TOKEN_SECRET,
    { expiresIn: ACCESS_TOKEN_EXPIRY },
  );
}

function generateRefreshToken(userId: string): string {
  return jwt.sign({ userId, jti: crypto.randomUUID() }, REFRESH_TOKEN_SECRET, {
    expiresIn: REFRESH_TOKEN_EXPIRY,
  });
}

// Hạn lưu refresh token trong DB luôn là 7 ngày, cố định, không đọc JWT_REFRESH_EXPIRY (biến đó chỉ quyết định hạn trong chính JWT).
function makeRefreshExpiry(): Date {
  const expiresAt = new Date();
  expiresAt.setDate(expiresAt.getDate() + 7);
  return expiresAt;
}

/**
 * Đăng nhập ngay sau khi một tài khoản vừa được tạo (đăng ký OTP, đối tác tự đăng ký): cấp cặp
 * token và ghi refresh token — cùng đúng những gì verifyRegistration vốn tự làm.
 */
export async function issueSessionFor(user: {
  id: string;
  email: string;
  firstName: string | null;
  lastName: string | null;
  role: string;
}) {
  const accessToken = generateAccessToken(user.id, user.role, user.email);
  const refreshToken = generateRefreshToken(user.id);
  await authRepository.createRefreshToken({
    token: refreshToken,
    userId: user.id,
    expiresAt: makeRefreshExpiry(),
  });
  return {
    user: {
      id: user.id,
      email: user.email,
      firstName: user.firstName,
      lastName: user.lastName,
      role: user.role,
    },
    accessToken,
    refreshToken,
  };
}

function makeOtpExpiry(): Date {
  const expiresAt = new Date();
  expiresAt.setMinutes(expiresAt.getMinutes() + OTP_EXPIRY_MINUTES);
  return expiresAt;
}

// DB chỉ lưu SHA-256 của OTP, không lưu OTP gốc; OTP 6 chữ số sinh bằng crypto.randomInt.
function hashOtp(otp: string): string {
  return crypto.createHash("sha256").update(otp).digest("hex");
}

function generateOtp(): string {
  return crypto.randomInt(100000, 1000000).toString();
}

export const authService = {
  async listUsers(role?: Role) {
    return authRepository.listUsers(role);
  },

  /** Một trang đã lọc của danh sách user cho admin (xem authRepository.listUsersPage). */
  async listUsersPage(q: Parameters<typeof authRepository.listUsersPage>[0]) {
    return authRepository.listUsersPage(q);
  },

  /** Id các tài khoản dùng domain email test dành riêng (xem assertNotTestAccount). */
  async listTestAccountIds(): Promise<string[]> {
    // Do database quyết định, chỉ trả về id. Trước đây đọc cả id + email của mọi tài khoản vào bộ nhớ rồi lọc bằng
    // isTestAccountEmail; nay SQL áp cùng quy tắc qua TEST_ACCOUNT_DOMAIN_PATTERNS (shared/test-accounts.ts).
    return authRepository.listTestAccountIds();
  },

  async register(data: RegisterStartDto) {
    assertNotTestAccount(data.email);
    const existing = await authRepository.findUserByEmail(data.email);
    // Phải trả 409 (xung đột), không phải 400, để frontend phân biệt "email đã đăng ký" với lỗi dữ liệu.
    if (existing) throw { status: 409, message: "Email đã đăng ký", code: "EMAIL_ALREADY_REGISTERED" };

    const previous = await authRepository.findEmailVerificationByEmail(
      data.email,
    );
    if (previous?.sentAt) {
      const secondsSinceLastSend =
        (Date.now() - previous.sentAt.getTime()) / 1000;
      if (secondsSinceLastSend < OTP_RESEND_SECONDS) {
        throw {
          status: 429,
          code: "OTP_RECENTLY_SENT",
          message: `Mã vừa được gửi. Vui lòng đợi ${Math.ceil(
            OTP_RESEND_SECONDS - secondsSinceLastSend,
          )}s`,
        };
      }
    }

    // Mật khẩu băm bcrypt (cost 10) ngay lúc đăng ký và lưu cùng bản ghi chờ xác minh; tài khoản thật chỉ được tạo sau khi nhập đúng OTP.
    const otp = generateOtp();
    const otpHash = hashOtp(otp);
    const passwordHash = await bcrypt.hash(data.password, 10);
    const expiresAt = makeOtpExpiry();
    const sentAt = new Date();

    await authRepository.upsertEmailVerification({
      email: data.email,
      passwordHash,
      firstName: data.firstName ?? null,
      lastName: data.lastName ?? null,
      otpHash,
      expiresAt,
      sentAt,
    });

    const emailResult = await sendOtpEmail(
      data.email,
      otp,
      joinDisplayName(data.firstName, data.lastName),
      OTP_EXPIRY_MINUTES,
    );

    const response: {
      message: string;
      email: string;
      expiresInMinutes: number;
      devOtp?: string;
    } = {
      message: "OTP sent",
      email: data.email,
      expiresInMinutes: OTP_EXPIRY_MINUTES,
    };

    // Gửi mail không được (chưa cấu hình SMTP) thì ngoài production trả OTP luôn trong response để dev thử được
    if (!emailResult.delivered && process.env.NODE_ENV !== "production") {
      response.devOtp = otp;
    }

    return response;
  },

  // Xác minh OTP rồi mới tạo tài khoản CUSTOMER. Sai OTP thì tăng bộ đếm; vượt OTP_MAX_ATTEMPTS thì trả 429
  // và người dùng phải xin mã mới. OTP được so bằng hash.
  async verifyRegistration(data: RegisterVerifyDto, platform: SessionPlatform = "web") {
    const record = await authRepository.findEmailVerificationByEmail(
      data.email,
    );
    if (!record) throw { status: 400, message: "Không tìm thấy mã xác nhận. Hãy yêu cầu gửi lại mã.", code: "OTP_NOT_FOUND" };

    if (record.expiresAt < new Date()) {
      throw { status: 400, message: "Mã xác nhận đã hết hạn. Hãy yêu cầu gửi lại mã.", code: "OTP_EXPIRED" };
    }

    if (record.attempts >= OTP_MAX_ATTEMPTS) {
      throw { status: 429, message: "Bạn đã nhập sai quá nhiều lần. Hãy yêu cầu gửi lại mã mới.", code: "OTP_ATTEMPTS_EXCEEDED" };
    }

    const otpHash = hashOtp(data.otp);
    if (otpHash !== record.otpHash) {
      await authRepository.incrementEmailVerificationAttempts(data.email);
      throw { status: 400, message: "Mã xác nhận không đúng.", code: "OTP_INVALID" };
    }

    assertNotTestAccount(data.email);
    const existing = await authRepository.findUserByEmail(data.email);
    if (existing) {
      await authRepository.deleteEmailVerification(data.email);
      throw { status: 409, message: "Email đã đăng ký", code: "EMAIL_ALREADY_REGISTERED" };
    }

    const user = await authRepository.createUser({
      email: record.email,
      password: record.passwordHash,
      firstName: record.firstName ?? undefined,
      lastName: record.lastName ?? undefined,
      role: "CUSTOMER",
    });

    await authRepository.deleteEmailVerification(data.email);

    const sessionId = crypto.randomUUID();
    const accessToken = generateAccessToken(user.id, user.role, user.email, sessionId);
    const refreshToken = generateRefreshToken(user.id);
    await authRepository.createRefreshToken({
      token: refreshToken,
      userId: user.id,
      expiresAt: makeRefreshExpiry(),
      platform,
      sessionId,
    });

    return {
      user: {
        id: user.id,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        role: user.role,
      },
      accessToken,
      refreshToken,
    };
  },

  /**
   * Gửi lại mã đăng ký cho đăng ký đang chờ xác minh.
   *
   * Chỉ chạy trên bản ghi chờ đã có. Bản ghi đó đã giữ mật khẩu băm và tên từ POST /auth/register ban đầu,
   * nên gửi lại không thể đổi tài khoản sắp được tạo, chỉ thay mã. Trước đây muốn có mã mới phải gọi lại
   * register() và nhập lại mật khẩu; cooldown vẫn là cooldown của register().
   * upsertEmailVerification đặt lại `attempts`, nên người đã bị khoá vì nhập sai mã cũ bắt đầu lại sạch với mã mới.
   */
  async resendRegistrationOtp(email: string) {
    const existing = await authRepository.findUserByEmail(email);
    if (existing) throw { status: 409, message: "Email đã đăng ký", code: "EMAIL_ALREADY_REGISTERED" };

    const pending = await authRepository.findEmailVerificationByEmail(email);
    if (!pending) {
      throw {
        status: 404,
        message: "Không có đăng ký nào đang chờ xác minh cho email này",
      };
    }

    const secondsSinceLastSend = (Date.now() - pending.sentAt.getTime()) / 1000;
    if (secondsSinceLastSend < OTP_RESEND_SECONDS) {
      throw {
        status: 429,
        code: "OTP_RECENTLY_SENT",
        message: `Mã vừa được gửi. Vui lòng đợi ${Math.ceil(
          OTP_RESEND_SECONDS - secondsSinceLastSend,
        )}s`,
      };
    }

    const otp = generateOtp();
    await authRepository.upsertEmailVerification({
      email: pending.email,
      passwordHash: pending.passwordHash,
      firstName: pending.firstName,
      lastName: pending.lastName,
      otpHash: hashOtp(otp),
      expiresAt: makeOtpExpiry(),
      sentAt: new Date(),
    });

    const emailResult = await sendOtpEmail(
      pending.email,
      otp,
      joinDisplayName(pending.firstName, pending.lastName),
      OTP_EXPIRY_MINUTES,
    );

    const response: {
      message: string;
      email: string;
      expiresInMinutes: number;
      resendAfterSeconds: number;
      devOtp?: string;
    } = {
      message: "OTP sent",
      email: pending.email,
      expiresInMinutes: OTP_EXPIRY_MINUTES,
      resendAfterSeconds: OTP_RESEND_SECONDS,
    };

    if (!emailResult.delivered && process.env.NODE_ENV !== "production") {
      response.devOtp = otp;
    }

    return response;
  },

  /**
   * Quên mật khẩu: gửi email chứa LINK đặt lại, không bao giờ gửi mật khẩu.
   *
   * Dùng lại issuePasswordResetToken (token băm, dùng một lần, vô hiệu link cũ) và trang web
   * /dat-lai-mat-khau/:token đã có, trang này gọi POST /auth/password-reset; bước thực sự đổi mật khẩu
   * là cùng một đường code với link admin phát cho đối tác.
   *
   * Trả lời y hệt dù tài khoản không tồn tại, bị khoá hay đang trong cooldown, vì bất kỳ khác biệt nào
   * cũng giúp dò email nào đã đăng ký. Ngoại lệ duy nhất là `devResetLink`, chỉ trả ngoài production khi
   * chưa cấu hình SMTP (giống `devOtp` ở register()) để stack dev không có mail vẫn thử được.
   *
   * `linkBaseUrl` phải lấy từ cấu hình phía server, không bao giờ từ request; lý do xem
   * authController.requestPasswordReset.
   */
  async requestPasswordReset(email: string, linkBaseUrl: string) {
    const result: { message: string; devResetLink?: string } = {
      message: PASSWORD_RESET_REQUEST_MESSAGE,
    };

    let user;
    try {
      user = await authRepository.findUserByEmail(email);
    } catch (error) {
      // Tài khoản cũ chỉ khác nhau ở hoa/thường của email: trả lời như "không có tài khoản" để không lộ
      // email nào tồn tại (lúc tra cứu đã ghi warning).
      if ((error as { code?: string } | null)?.code === "EMAIL_CASE_AMBIGUOUS") return result;
      throw error;
    }
    if (!user || !user.isActive) return result;

    // Còn trong cooldown (yêu cầu trước cách chưa đủ 60 giây) thì lặng lẽ không gửi thêm
    const latest = await authRepository.findLatestPasswordResetForUser(user.id);
    if (
      latest &&
      (Date.now() - latest.createdAt.getTime()) / 1000 < SELF_RESET_COOLDOWN_SECONDS
    ) {
      return result;
    }

    const { rawToken, expiresAt } = await this.issuePasswordResetToken(
      user.id,
      undefined,
      SELF_RESET_TTL_HOURS,
    );

    const link = `${linkBaseUrl.replace(/\/$/, "")}/dat-lai-mat-khau/${rawToken}`;
    const minutes = Math.round(SELF_RESET_TTL_HOURS * 60);
    const greeting = user.firstName ? `Xin chào ${user.firstName},` : "Xin chào,";

    try {
      const emailResult = await sendPlainEmail({
        to: user.email,
        subject: "Đặt lại mật khẩu Gymini",
        text: [
          greeting,
          "",
          "Chúng tôi nhận được yêu cầu đặt lại mật khẩu cho tài khoản của bạn.",
          `Mở liên kết sau để đặt mật khẩu mới (hiệu lực ${minutes} phút, chỉ dùng được một lần):`,
          link,
          "",
          "Nếu bạn không yêu cầu, hãy bỏ qua email này — mật khẩu hiện tại vẫn giữ nguyên.",
        ].join("\n"),
        html: `
          <div style="font-family:Arial,sans-serif;line-height:1.5;">
            <p>${escapeHtml(greeting)}</p>
            <p>Chúng tôi nhận được yêu cầu đặt lại mật khẩu cho tài khoản của bạn.</p>
            <p><a href="${link}">Đặt mật khẩu mới</a> — hiệu lực ${minutes} phút, chỉ dùng được một lần.</p>
            <p>Nếu bạn không yêu cầu, hãy bỏ qua email này — mật khẩu hiện tại vẫn giữ nguyên.</p>
          </div>
        `,
      });

      logger.info({ userId: user.id, expiresAt }, "Self-service password reset link issued");

      if (!emailResult.delivered && process.env.NODE_ENV !== "production") {
        result.devResetLink = link;
      }
    } catch (error) {
      // Lỗi gửi mail không được làm đổi response: nếu trả 500 ở đây (chỉ với email CÓ tài khoản) thì chính là
      // tín hiệu để dò email mà câu trả lời đồng nhất định tránh. Link đã tạo coi như không gửi được;
      // người dùng xin lại sau cooldown.
      logger.error({ err: error, userId: user.id }, "Self-service password reset email failed");
    }

    return result;
  },

  /**
   * Đăng nhập. Quy tắc đăng nhập đồng thời: đăng nhập mới thay thế phiên cũ của tài khoản TRÊN CÙNG NỀN TẢNG
   * (web hoặc mobile): refresh token cũ bị thu hồi và access token cũ bị từ chối ngay (qua `sid`). Phiên ở nền
   * tảng kia không bị đụng, nên một tài khoản có tối đa một phiên web và một phiên mobile.
   */
  async login(email: string, password: string, platform: SessionPlatform = "web") {
    // Email không tồn tại và mật khẩu sai trả cùng một thông báo 401 để không lộ email nào có tài khoản
    const user = await authRepository.findUserByEmail(email);
    if (!user) throw { status: 401, message: "Invalid credentials" };

    const validPassword = await bcrypt.compare(password, user.password);
    if (!validPassword) throw { status: 401, message: "Invalid credentials" };

    // Tài khoản bị vô hiệu hoá không đăng nhập được. Cột `isActive` do migration `users_isactive` thêm;
    // nếu cột chưa có (vd container trước migration) thì giá trị là undefined và coi là đang hoạt động.
    if ((user as any).isActive === false) {
      throw { status: 403, message: "Tài khoản đã bị vô hiệu hóa" };
    }

    // Thu hồi trước, tạo sau: nếu sập giữa chừng thì user bị đăng xuất chứ không dư một phiên lạ.
    // Dòng mới được tạo sau khi thu hồi nên không bị thu hồi theo.
    await authRepository.revokeSessionsOnPlatform(user.id, platform);
    const sessionId = crypto.randomUUID();
    const accessToken = generateAccessToken(user.id, user.role, user.email, sessionId);
    const refreshToken = generateRefreshToken(user.id);
    await authRepository.createRefreshToken({
      token: refreshToken,
      userId: user.id,
      expiresAt: makeRefreshExpiry(),
      platform,
      sessionId,
    });

    return {
      user: {
        id: user.id,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        role: user.role,
      },
      accessToken,
      refreshToken,
    };
  },

  // Admin khoá/mở khoá tài khoản. Trả về user đã cập nhật (không có mật khẩu).
  //
  // Trước đây khoá tài khoản PT chỉ đổi cờ này, hợp đồng đang chạy, buổi đã đặt và hồ sơ tìm kiếm của PT
  // vẫn còn nguyên. user-service có sẵn endpoint nội bộ ptDeactivationService.deactivatePT cho việc này
  // mà không ai gọi. `deps.relay` (mặc định là lời gọi chéo service thật) chạy theo kiểu cố gắng hết sức:
  // lỗi được ghi lại để thử lại sau (xem pt-deactivation-relay.service.ts) chứ không ném ra ở đây, vì việc
  // khoá/mở tài khoản là việc chính, không được bị chặn hay rollback bởi việc phụ thất bại.
  //
  // Khoá/mở khoá còn được ghi vào AuditLog của service này (ai, ai bị, lý do; `reason` tuỳ chọn, màn admin
  // chưa gửi nên lưu null thay vì từ chối), và `reason` + `adminId` được relay chuyển sang user-service.
  // Ghi audit không bao giờ ném lỗi: thiếu một dòng log không được làm hỏng hay chặn việc khoá.
  async setUserActive(
    userId: string,
    isActive: boolean,
    adminId: string,
    reason?: string,
    deps: {
      relay?: typeof relayPtActiveStateChange;
      audit?: (entry: { userId: string; action: string; metadata: any }) => Promise<unknown>;
    } = {},
  ) {
    const relay = deps.relay ?? relayPtActiveStateChange;
    const audit = deps.audit ?? ((entry) => authRepository.createAuditLog(entry));
    const updated = await authRepository
      .updateUser(userId, { isActive } as any)
      .catch(rethrowMissingUserAs404);
    try {
      await audit({
        userId,
        action: isActive ? "ACCOUNT_UNLOCKED" : "ACCOUNT_LOCKED",
        metadata: { actorUserId: adminId, reason: reason ?? null, targetRole: (updated as any).role },
      });
    } catch (e) {
      logger.error({
        error: "Failed to write the lock/unlock audit entry — the account change still applied",
        userId,
        message: (e as Error).message,
      });
    }
    if ((updated as any).role === "PT") {
      try {
        await relay(userId, isActive ? "REACTIVATE" : "DEACTIVATE", adminId, reason);
      } catch (e) {
        // Phòng thủ nhiều lớp: relay thật đã tự nuốt lỗi (ghi lại cho sweep thử lại), nhưng một
        // `deps.relay` tuỳ biến cũng không được phép làm hỏng việc khoá tài khoản.
        logger.error({
          error: "PT deactivation relay threw unexpectedly — account lock still applied",
          userId,
          message: (e as Error).message,
        });
      }
    }
    return {
      id: updated.id,
      email: updated.email,
      role: updated.role,
      isActive: (updated as any).isActive ?? true,
    };
  },

  /**
   * Đổi refresh token lấy cặp token mới (xoay vòng token). `clientPlatform` là nền tảng mà request HIỆN TẠI khai báo
   * (X-Gymini-Client). Nó chỉ có ý nghĩa với dòng phiên cũ (tạo trước khi có cột platform/sessionId: platform mặc
   * định "web", sessionId NULL) mà platform đã lưu chỉ là đoán: điện thoại đăng nhập trước đợt deploy bị ghi là
   * web, rồi mọi lần đăng nhập web sẽ đá nó ra. Dòng như vậy được phân loại lại theo request, và vì giờ nó
   * chiếm một chỗ trên nền tảng đó nên phải nhường nếu đã có phiên còn sống ở đó (đăng nhập mới hơn thắng).
   */
  async refresh(refreshToken: string, clientPlatform?: SessionPlatform) {
    try {
      jwt.verify(refreshToken, REFRESH_TOKEN_SECRET);
    } catch {
      throw { status: 401, message: "Invalid refresh token" };
    }

    const storedToken = await authRepository.findRefreshToken(refreshToken);
    if (!storedToken) throw { status: 401, message: "Refresh token not found" };

    // Một lần đăng nhập mới hơn trên nền tảng này đã thay thế phiên. Dòng vẫn được giữ để thiết bị bị đăng xuất
    // biết lý do; nó bị dọn khi hết hạn (revokeSessionsOnPlatform).
    if ((storedToken as any).revokedAt) {
      throw { status: 401, message: SESSION_REPLACED_MESSAGE, code: SESSION_REPLACED_CODE };
    }

    if (storedToken.expiresAt < new Date()) {
      await authRepository.deleteRefreshToken(storedToken.id);
      throw { status: 401, message: "Refresh token expired" };
    }

    if ((storedToken.user as any).isActive === false) {
      await authRepository.deleteRefreshToken(storedToken.id);
      throw { status: 403, message: "Tài khoản đã bị vô hiệu hóa" };
    }

    // Xoay vòng token vẫn giữ nguyên phiên: cùng id và platform (dòng từ trước khi có các cột là phiên web, nay được cấp id).
    const legacy = (storedToken as any).sessionId == null;
    const platform: SessionPlatform =
      legacy && clientPlatform ? clientPlatform : (((storedToken as any).platform ?? "web") as SessionPlatform);
    if (legacy && platform !== ((storedToken as any).platform ?? "web")) {
      if ((await authRepository.countLiveSessionsOnPlatform(storedToken.userId, platform, storedToken.id)) > 0) {
        await authRepository.revokeRefreshTokenById(storedToken.id);
        throw { status: 401, message: SESSION_REPLACED_MESSAGE, code: SESSION_REPLACED_CODE };
      }
    }
    const sessionId = (storedToken as any).sessionId ?? crypto.randomUUID();
    const accessToken = generateAccessToken(
      storedToken.user.id,
      storedToken.user.role,
      storedToken.user.email,
      sessionId,
    );
    const newRefreshToken = generateRefreshToken(storedToken.user.id);
    // Tạo dòng mới trước, rồi xoá dòng cũ (chỉ xoá được khi dòng cũ còn sống): nếu giữa chừng có một lần đăng
    // nhập khác thay thế phiên này thì lệnh xoá không làm gì, và dòng mới bị rút lại.
    await authRepository.createRefreshToken({
      token: newRefreshToken,
      userId: storedToken.user.id,
      expiresAt: makeRefreshExpiry(),
      platform,
      sessionId,
    });
    const deleted = await authRepository.deleteRefreshToken(storedToken.id);
    if (deleted && deleted.count === 0) {
      await authRepository.deleteRefreshTokenByValue(newRefreshToken);
      throw { status: 401, message: SESSION_REPLACED_MESSAGE, code: SESSION_REPLACED_CODE };
    }

    return {
      accessToken,
      refreshToken: newRefreshToken,
      userId: storedToken.user.id,
    };
  },

  // Xoá refresh token; trả về userId (đọc từ token, không kiểm chữ ký) nếu thực sự xoá được một dòng
  async logout(refreshToken: string): Promise<string | undefined> {
    const deleted =
      await authRepository.deleteRefreshTokenByValue(refreshToken);
    if (deleted.count > 0) {
      try {
        const decoded: any = jwt.decode(refreshToken);
        if (decoded?.userId) return decoded.userId;
      } catch {
        // bỏ qua lỗi giải mã
      }
    }
    return undefined;
  },

  // Xác thực access token: kiểm chữ ký JWT, user còn tồn tại, tài khoản chưa bị khoá và phiên (`sid`) chưa bị thay thế.
  // Gateway và các service gọi hàm này qua POST /auth/verify.
  async verifyToken(token: string) {
    let decoded: any;
    try {
      decoded = jwt.verify(token, ACCESS_TOKEN_SECRET);
    } catch {
      throw { status: 401, message: "Invalid token" };
    }

    const user = await authRepository.findUserById(decoded.userId);
    if (!user) throw { status: 401, message: "User not found" };
    if ((user as any).isActive === false) {
      throw { status: 403, message: "Tài khoản đã bị vô hiệu hóa" };
    }
    // Access token cấp từ trước khi phiên có id thì không có `sid` và không bao giờ bị kiểm tra phần này.
    if (typeof decoded.sid === "string" && (await authRepository.isSessionRevoked(decoded.sid))) {
      throw { status: 401, message: SESSION_REPLACED_MESSAGE, code: SESSION_REPLACED_CODE };
    }
    return user;
  },

  async updateMe(token: string, data: UpdateMeDto) {
    const user = await this.verifyToken(token);
    const updated = await authRepository.updateUserById(user.id, {
      ...(data.firstName !== undefined ? { firstName: data.firstName } : {}),
      ...(data.lastName !== undefined ? { lastName: data.lastName } : {}),
    });

    return {
      user: {
        id: updated.id,
        email: updated.email,
        firstName: updated.firstName,
        lastName: updated.lastName,
        role: updated.role,
      },
    };
  },

  // Đổi mật khẩu khi đang đăng nhập: bắt nhập đúng mật khẩu hiện tại và mật khẩu mới phải khác mật khẩu cũ
  async changePassword(token: string, data: ChangePasswordDto) {
    const verified = await this.verifyToken(token);
    const user = await authRepository.findUserWithPasswordById(verified.id);
    if (!user) throw { status: 401, message: "User not found" };

    const validPassword = await bcrypt.compare(
      data.currentPassword,
      user.password,
    );
    if (!validPassword) {
      throw { status: 401, message: "Mật khẩu hiện tại không đúng", code: "CURRENT_PASSWORD_INCORRECT" };
    }

    const samePassword = await bcrypt.compare(data.newPassword, user.password);
    if (samePassword) {
      throw { status: 400, message: "Mật khẩu mới phải khác mật khẩu hiện tại", code: "NEW_PASSWORD_SAME_AS_CURRENT" };
    }

    const passwordHash = await bcrypt.hash(data.newPassword, 10);
    // Đổi mật khẩu và thu hồi mọi refresh token của user phải cùng commit hoặc cùng không: trước đây sập/mất
    // kết nối giữa hai bước có thể để mật khẩu đã đổi mà phiên cũ vẫn dùng được.
    const updated = await prisma.$transaction(async (tx) => {
      const updatedUser = await authRepository.updateUserPasswordById(
        user.id,
        passwordHash,
        tx,
      );
      await authRepository.deleteRefreshTokensByUserId(user.id, tx);
      return updatedUser;
    });

    return {
      user: {
        id: updated.id,
        email: updated.email,
        firstName: updated.firstName,
        lastName: updated.lastName,
        role: updated.role,
      },
    };
  },

  async updateUserRole(userId: string, data: UpdateUserRoleDto) {
    const updated = await authRepository
      .updateUserRoleById(userId, data.role)
      .catch(rethrowMissingUserAs404);
    return {
      user: {
        id: updated.id,
        email: updated.email,
        firstName: updated.firstName,
        lastName: updated.lastName,
        role: updated.role,
      },
    };
  },

  // ── Phase 2: đặt lại mật khẩu bằng link, buộc đăng xuất, lập tài khoản từ thư mời ──

  /**
   * Phát hành link đặt lại mật khẩu. Trả về token GỐC đúng một lần cho phía gọi để dựng
   * link — chỉ băm được lưu lại.
   *
   * Mọi link cũ còn hiệu lực bị vô hiệu hoá: phát hành link mới mà để link cũ sống tiếp
   * nghĩa là mỗi lần quản trị viên bấm nút lại thêm một credential trôi nổi.
   */
  async issuePasswordResetToken(userId: string, requestedBy?: string, ttlHours = 24) {
    const user = await authRepository.findUserById(userId);
    if (!user) throw { status: 404, message: "Không tìm thấy người dùng" };

    await authRepository.invalidatePasswordResets(userId);

    // Token gốc 32 byte ngẫu nhiên; DB chỉ lưu SHA-256 của nó nên lộ DB cũng không dựng lại được link. ttlHours mặc định 24.
    const rawToken = crypto.randomBytes(32).toString("base64url");
    const tokenHash = crypto.createHash("sha256").update(rawToken).digest("hex");
    const expiresAt = new Date(Date.now() + ttlHours * 60 * 60 * 1000);

    await authRepository.createPasswordResetToken({
      userId,
      tokenHash,
      expiresAt,
      requestedBy: requestedBy ?? null,
    });

    return { rawToken, expiresAt, user: { id: user.id, email: user.email, firstName: user.firstName } };
  },

  /**
   * Đổi mật khẩu bằng token đặt lại. Khác changePassword ở chỗ không cần mật khẩu cũ —
   * bằng chứng danh tính chính là việc cầm được token gửi tới hộp thư của họ.
   *
   * Dùng xong đánh dấu usedAt ngay (một lần duy nhất) và huỷ mọi phiên đăng nhập đang mở:
   * nếu lý do đặt lại là tài khoản bị chiếm, để phiên của kẻ chiếm sống tiếp thì việc đặt
   * lại mật khẩu chẳng giải quyết được gì.
   */
  async resetPasswordWithToken(rawToken: string, newPassword: string) {
    if (!rawToken) throw { status: 400, message: "Thiếu mã đặt lại" };
    const weak = passwordPolicyViolation(newPassword);
    if (weak) throw { status: 400, message: weak, code: "WEAK_PASSWORD" };

    // Mã trạng thái: 404 link không có, 409 đã dùng, 410 hết hạn
    const tokenHash = crypto.createHash("sha256").update(rawToken).digest("hex");
    const record = await authRepository.findPasswordResetByHash(tokenHash);
    if (!record) throw { status: 404, message: "Liên kết đặt lại không hợp lệ" };
    if (record.usedAt) throw { status: 409, message: "Liên kết này đã được sử dụng" };
    if (record.expiresAt.getTime() <= Date.now()) {
      throw { status: 410, message: "Liên kết đặt lại đã hết hạn" };
    }

    const passwordHash = await bcrypt.hash(newPassword, 10);
    const updated = await authRepository.consumePasswordReset(record.id, record.userId, passwordHash);
    if (!updated) {
      // Link đã bị request khác dùng/vô hiệu, hoặc hết hạn trong lúc đang băm mật khẩu.
      if (record.expiresAt.getTime() <= Date.now()) {
        throw { status: 410, message: "Liên kết đặt lại đã hết hạn" };
      }
      throw { status: 409, message: "Liên kết này đã được sử dụng" };
    }

    return { user: updated };
  },

  /** Buộc đăng xuất: huỷ mọi refresh token, phiên hiện tại hết hiệu lực khi access token hết hạn. */
  async revokeAllSessions(userId: string) {
    const result = await authRepository.deleteRefreshTokensByUserId(userId);
    return { revoked: result.count };
  },

  /**
   * Lập tài khoản đăng nhập từ một thư mời đối tác đã được xác thực (gym-service gọi qua
   * kênh nội bộ sau khi tự kiểm token của mình).
   *
   * Khác createGymOwnerAccount ở chỗ mật khẩu do CHÍNH NGƯỜI DÙNG đặt trong luồng nhận
   * thư mời — không có mật khẩu tạm nào được sinh ra, không có gì để gửi qua email, nên
   * mustChangePassword để false: họ vừa tự đặt mật khẩu xong, bắt đổi lại là vô nghĩa.
   */
  async createInvitedAccount(data: {
    email: string;
    password: string;
    firstName: string;
    lastName?: string;
  }) {
    const email = data.email.trim().toLowerCase();
    assertNotTestAccount(email);
    const existing = await authRepository.findUserByEmail(email);
    if (existing) throw { status: 409, message: "Email đã được sử dụng" };
    const weak = passwordPolicyViolation(data.password);
    if (weak) throw { status: 400, message: weak, code: "WEAK_PASSWORD" };

    const passwordHash = await bcrypt.hash(data.password, 10);
    const user = await authRepository.createUser({
      email,
      password: passwordHash,
      firstName: data.firstName,
      lastName: data.lastName,
      role: "GYM_OWNER" as any,
      mustChangePassword: false,
    });

    return { id: user.id, email: user.email, firstName: user.firstName, lastName: user.lastName, role: user.role };
  },

  // Admin sửa tên hiển thị của user khác (màn "Quản lý gym & owner"). Cố ý dùng lại updateUserById
  // (cùng lời gọi repo mà updateMe tự phục vụ dùng) thay vì viết thêm hàm song song: khác updateMe chỉ ở chỗ
  // id đích lấy từ đâu (admin tác động lên tài khoản người khác so với token của chính user), phần đó đã được
  // kiểm ở tầng controller, không ở đây. Email cố ý không sửa được ở đây vì nó cũng là thông tin đăng nhập:
  // gõ sai sẽ khoá owner ra mà không tự khôi phục được (không còn email đúng để đặt lại mật khẩu).
  async updateUserNameAsAdmin(userId: string, data: { firstName?: string; lastName?: string }) {
    const updated = await authRepository.updateUserById(userId, data).catch(rethrowMissingUserAs404);
    return { user: updated };
  },

  /**
   * Tài khoản đối tác tự đăng ký chỉ có email (không có tên), nên màn admin phải hiện phần đầu email. Khi người đó khai tên người đại
   * diện trong hồ sơ, gym-service gọi hàm này để đặt tên hiển thị CHỈ KHI tài khoản chưa có tên (không bao giờ ghi đè tên người dùng
   * tự đặt). Tách theo quy ước của đăng ký: từ đầu là firstName, phần còn lại là lastName.
   */
  async setDisplayNameIfEmpty(userId: string, fullName: string) {
    const parts = fullName.trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0) throw { status: 400, message: "Tên không hợp lệ" };
    const user = await authRepository.findUserById(userId);
    if (!user) throw { status: 404, message: "Không tìm thấy người dùng" };
    if (user.firstName?.trim()) return { updated: false as const };
    await authRepository.updateUserById(userId, {
      firstName: parts[0].slice(0, 100),
      lastName: parts.slice(1).join(" ").slice(0, 100) || undefined,
    });
    return { updated: true as const };
  },
};
