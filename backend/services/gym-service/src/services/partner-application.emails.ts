import { logger } from '@gym-coach/shared';
import { authClient } from '../clients/auth.client';

/**
 * Nội dung email của hồ sơ đối tác tự đăng ký. Không có hệ thống template nào trong repo — mọi
 * email đều là chuỗi dựng tại chỗ (cùng cách auth-service và partner.controller đang làm). Không
 * SMS. Email chỉ là thông báo; sự thật nằm ở trạng thái hồ sơ trên hệ thống.
 */

interface Mail {
  subject: string;
  text: string;
  html: string;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

interface BuildOptions {
  /** Danh sách gạch đầu dòng (vd các mục cần sửa), nằm sau đoạn thứ hai. */
  items?: string[];
  /** Link bấm được ở cuối thư. Vắng thì thư không có link (không dựng link từ nguồn không tin cậy). */
  link?: { label: string; url: string };
}

function build(subject: string, paragraphs: string[], options: BuildOptions = {}): Mail {
  const { items = [], link } = options;
  const textParts = [...paragraphs];
  if (items.length > 0) textParts.splice(2, 0, items.map((i) => `- ${i}`).join('\n'));
  if (link) textParts.push(`${link.label}: ${link.url}`);
  const htmlParts = paragraphs.map((p) => `<p>${escapeHtml(p)}</p>`);
  if (items.length > 0) htmlParts.splice(2, 0, `<ul>${items.map((i) => `<li>${escapeHtml(i)}</li>`).join('')}</ul>`);
  if (link) htmlParts.push(`<p><a href="${escapeHtml(link.url)}">${escapeHtml(link.label)}</a></p>`);
  return {
    subject,
    text: textParts.join('\n\n'),
    html: `<div style="font-family:Arial,sans-serif;line-height:1.5;">${htmlParts.join('')}</div>`,
  };
}

const CATEGORY_LABEL: Record<string, string> = {
  REPRESENTATIVE: 'Người đại diện',
  BRAND: 'Thương hiệu',
  BRANCH: 'Chi nhánh',
  LOCATION: 'Vị trí',
  AMENITIES: 'Tiện ích',
  PHOTOS: 'Ảnh cơ sở',
  LEGAL: 'Pháp lý',
  OTHER: 'Khác',
};

const DOC_LABEL: Record<string, string> = {
  BUSINESS_LICENSE: 'Giấy phép kinh doanh',
  REPRESENTATIVE_ID: 'Giấy tờ tuỳ thân người đại diện',
  PREMISES_PROOF: 'Giấy tờ chứng minh mặt bằng',
  TAX_CODE_CERTIFICATE: 'Giấy chứng nhận mã số thuế',
  SITE_PHOTOS: 'Ảnh hiện trạng cơ sở',
  FIRE_SAFETY_CERTIFICATE: 'Giấy chứng nhận PCCC',
};

/** Một mục cần ứng viên sửa: nội dung (kèm nhóm) hoặc giấy tờ, với lời nhắn của admin. */
export interface ChangeRequestItem {
  kind: 'issue' | 'document';
  /** Mã nhóm (PartnerReviewCategory) hoặc loại giấy tờ (PartnerDocumentType) — được đổi sang nhãn tiếng Việt, không lộ enum. */
  key: string;
  message: string;
}

export function changeRequestLine(item: ChangeRequestItem): string {
  const label = item.kind === 'document' ? `Giấy tờ — ${DOC_LABEL[item.key] ?? 'Giấy tờ'}` : (CATEGORY_LABEL[item.key] ?? 'Hồ sơ');
  const message = item.message.trim();
  return message ? `${label}: ${message}` : label;
}

/** Link đăng nhập của ứng viên; `baseUrl` đã được nơi gọi lấy từ nguồn tin cậy (x-trusted-web-origin của gateway hoặc FRONTEND_URL). */
function loginLink(baseUrl?: string): BuildOptions['link'] {
  return baseUrl ? { label: 'Đăng nhập Gymini', url: `${baseUrl.replace(/\/$/, '')}/login` } : undefined;
}

export const applicantEmails = {
  submitted: (baseUrl?: string) =>
    build(
      'Gymini đã nhận hồ sơ đối tác của bạn',
      [
        'Xin chào,',
        'Gymini đã nhận được hồ sơ đối tác của bạn và đang xem xét. Chúng tôi sẽ thông báo qua email khi có kết quả hoặc khi cần bạn bổ sung thông tin.',
        'Trong lúc chờ, bạn vẫn có thể đăng nhập để xem trạng thái hồ sơ.',
      ],
      { link: loginLink(baseUrl) },
    ),

  resubmitted: (baseUrl?: string) =>
    build(
      'Gymini đã nhận hồ sơ đối tác đã chỉnh sửa của bạn',
      [
        'Xin chào,',
        'Cảm ơn bạn đã cập nhật hồ sơ. Gymini sẽ xem xét lại các nội dung đã sửa và báo kết quả qua email.',
        'Bạn có thể đăng nhập để theo dõi trạng thái hồ sơ.',
      ],
      { link: loginLink(baseUrl) },
    ),

  changesRequested: (items: ChangeRequestItem[], baseUrl?: string) => {
    const issueCount = items.filter((i) => i.kind === 'issue').length;
    const documentCount = items.filter((i) => i.kind === 'document').length;
    const parts: string[] = [];
    if (issueCount > 0) parts.push(`${issueCount} nội dung`);
    if (documentCount > 0) parts.push(`${documentCount} giấy tờ`);
    return build(
      'Gymini cần bạn cập nhật hồ sơ đối tác',
      [
        'Xin chào,',
        `Gymini cần bạn cập nhật ${parts.join(' và ') || 'hồ sơ'} trước khi tiếp tục xét duyệt.`,
        'Hãy đăng nhập, sửa các mục trên rồi gửi lại hồ sơ.',
      ],
      { items: items.map(changeRequestLine), link: loginLink(baseUrl) },
    );
  },

  approved: (baseUrl?: string) =>
    build(
      'Chào mừng bạn trở thành đối tác Gymini',
      [
        'Xin chào,',
        'Hồ sơ đối tác của bạn đã được phê duyệt. Bạn đã có thể đăng nhập và vào trang quản lý phòng gym.',
        'Nếu còn bước thiết lập (ví dụ thông tin nhận tiền), hệ thống sẽ hướng dẫn bạn ngay sau khi đăng nhập.',
      ],
      { link: loginLink(baseUrl) },
    ),

  rejected: (reason: string) =>
    build('Hồ sơ đối tác chưa được chấp thuận', [
      'Xin chào,',
      'Rất tiếc, hồ sơ đối tác của bạn chưa được Gymini chấp thuận.',
      `Lý do: ${reason}`,
      'Nếu cần hỗ trợ hoặc muốn trao đổi thêm, hãy liên hệ Gymini.',
    ]),
};

/**
 * Gửi email hồ sơ — CHẠY SAU COMMIT, lỗi gửi chỉ được log (không rollback, không tuyên bố atomic cho
 * email). Ở chế độ E2E/dev (`PARTNER_APPLICATION_DEV_ECHO=true`, bị bỏ qua khi NODE_ENV=production)
 * KHÔNG gửi thật: địa chỉ thử nghiệm không nên nhận thư và không nên sinh thư báo lỗi về hộp thư
 * gửi; nội dung chỉ được ghi log.
 */
export async function sendApplicantMail(to: string | null | undefined, mail: Mail): Promise<void> {
  if (!to) return;
  if (process.env.PARTNER_APPLICATION_DEV_ECHO === 'true' && process.env.NODE_ENV !== 'production') {
    logger.info({ to, subject: mail.subject }, '[dev-echo] bỏ qua gửi email hồ sơ đối tác');
    return;
  }
  try {
    await authClient.sendEmail({ to, ...mail });
  } catch (e) {
    logger.error({ err: (e as Error).message }, 'Partner application email failed');
  }
}
