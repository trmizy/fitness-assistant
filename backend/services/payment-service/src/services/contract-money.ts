import { Prisma } from '../generated/prisma';

/**
 * Mọi công thức tiền của hợp đồng PT, dưới dạng hàm thuần trên Decimal.
 *
 * Ở đây không đụng DB, đồng hồ hay cấu hình nào không được truyền vào. Cố ý như vậy: đây là các quy tắc mà tính đúng đắn của cả
 * hệ thống dựa vào, nên phải kiểm tra được chỉ bằng số học. Phần di chuyển tiền do contract-ledger.service làm.
 */

const D = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v);
export const ZERO = D(0);
export const ONE = D(1);

// Decimal mặc định giữ 20 chữ số có nghĩa. Số tiền lớn nhất hệ thống chứa được là Decimal(14,2), 16 chữ số, nên phép chia
// chính xác tới dưới một đồng và không cần làm tròn trung gian. Chỉ khi ghi cuối cùng mới làm tròn, theo quy tắc của splitThreeWays.

export type TerminationReason =
  | 'CLIENT_CANCELLED'
  | 'PT_BANNED'
  | 'PT_CANCELLED'
  | 'MUTUAL'
  | 'EXPIRED'
  | 'COMPLETED'
  // Client chủ động kết thúc sau lần PT no-show thứ 3 đã xác nhận trên hợp đồng này (user-service kiểm số lần trước khi gửi lý do này
  // sang đây). Dùng cùng công thức 100% phần còn lại như PT_BANNED/MUTUAL bên dưới: dù thế nào PT cũng là bên có lỗi.
  | 'PT_REPEATED_NO_SHOW'
  // Client rời đi vì PT bị đình chỉ hành chính và không thể dạy. Không phải lựa chọn bỏ đi của client (nên không có phí huỷ) và cũng không
  // phải bằng chứng PT có lỗi (nên không bồi thường từ tiền giữ lại của PT, không phạt, không receivable): settle y hệt MUTUAL, hoàn 100%
  // giá trị chưa dùng cho client, các bên giữ phần các buổi đã giao kiếm được. Tách khỏi MUTUAL chỉ để sổ cái phân biệt được hai loại
  // (mô tả dòng hoàn tiền chứa lý do) và để không bao giờ bị nhầm với kết thúc do lỗi PT (PT_FAULT_REASONS cố ý không liệt kê nó).
  | 'CLIENT_EXIT_DUE_TO_PT_RESTRICTION'
  // Nền tảng tự kết thúc dịch vụ (cấm PT vĩnh viễn, đóng tài khoản PT ...). Không phải lựa chọn của client (không phí huỷ) và KHÔNG phải bằng
  // chứng PT có lỗi: settle y hệt MUTUAL, hoàn 100% giá trị chưa dùng cho client, các bên giữ phần các buổi đã giao kiếm được, tiền PT bị giữ
  // lại trả về PT. Nó thay PT_BANNED cho mọi lần kết thúc mới; PT_BANNED còn trong union chỉ để lần kết thúc đã ghi dưới tên đó vẫn phát lại được.
  | 'SERVICE_DISCONTINUED_BY_PLATFORM';

/** Tỷ lệ mỗi bên được hưởng trên một hợp đồng. Đóng băng vào hợp đồng khi ký. */
export interface RateTable {
  platformRate: Prisma.Decimal;
  ptRate: Prisma.Decimal;
  gymRate: Prisma.Decimal;
}

/** Một số tiền cho mỗi bên. */
export interface PartySplit {
  pt: Prisma.Decimal;
  gym: Prisma.Decimal;
  platform: Prisma.Decimal;
}

/**
 * Bồi thường đi trễ được trừ vào giá trị CỦA CHÍNH buổi đi trễ đó: phần của mỗi bên trong buổi bị giảm đúng bằng phần của bên đó trong khoản
 * bồi thường đã trả cho client. Cả hai số đều đọc từ sổ cái (thao tác PT_LATE_ARRIVAL của buổi), không bao giờ từ caller.
 *   settled  buổi đã được release / phân xử có áp khoản trừ: các bên được release (phần chia - phần bồi thường)
 *   open     buổi vẫn chưa phân xử lúc rời đi: giá trị đang giữ của nó là (phần chia - phần bồi thường)
 */
export interface LateArrivalDeductions {
  settled: PartySplit;
  open: PartySplit;
}

export interface ContractMoneyInput {
  /** P: tổng giá trị hợp đồng. */
  price: Prisma.Decimal;
  /** N: tổng số buổi. */
  totalSessions: number;
  /** u: số buổi tính là đã dùng (xem countsAsUsed). */
  usedSessions: number;
  /**
   * Số buổi đã dùng nhờ bồi thường bằng tiền mặt (PT no-show), không phải do được dạy. getRemainingEntitlements() của user-service
   * luôn trừ số này cùng với usedSessions; module công thức này trước đây không biết field tồn tại nên hai service bất đồng về số buổi
   * hợp đồng còn nợ: client đã được bồi thường no-show vẫn có thể nhận lại giá trị của buổi đó khi huỷ. Tuỳ chọn, mặc định 0, để caller
   * có trước field này không phải sửa gì vẫn compile.
   */
  compensatedSessions?: number;
  /**
   * Số buổi không phải "đã dùng" cũng không phải "chưa dùng" lúc hợp đồng kết thúc: PT báo đã giao mà client chưa xác nhận, hoặc đang tranh
   * chấp. Giá trị của chúng (n × giá trị một buổi, xem unresolvedHeldValue) nằm ngoài mọi con số mà chấm dứt tính: không hoàn cho client,
   * không thuộc quyền lợi cuối của bên nào, không bù thêm; nó ở lại trong pending của ba bên cho hợp đồng này cho đến khi từng buổi được
   * phân xử một chiều hay chiều kia (contract-ledger.service#resolveUnresolvedSession). Tuỳ chọn, mặc định 0, nên mọi caller có trước nó
   * settle y như cũ.
   */
  unresolvedSessions?: number;
  /** Xem LateArrivalDeductions. Không có: không buổi nào của hợp đồng này bị trừ bồi thường đi trễ. */
  lateArrival?: LateArrivalDeductions;
  rates: RateTable;
  /**
   * Tỷ lệ PT holdback CỦA hợp đồng này (`h`): phần thu nhập dự kiến của PT mà những khoản kiếm đầu tiên PT không được rút cho đến khi hợp đồng
   * kết thúc và đối soát xong. Chỉ computeTermination đọc, để tính khoản bồi thường mà kết thúc do lỗi PT nợ client (xem
   * holdbackCompensationTarget), và sổ cái đọc để giữ tiền theo từng buổi (contract-ledger.service#releaseSession). Tỷ lệ áp dụng lên thu nhập
   * dự kiến của PT trên hợp đồng (xem holdbackTarget), không bao giờ lên khoản client trả.
   *
   * Cố ý là input chứ không phải hằng số của module. Nó là điều khoản của từng hợp đồng, như bảng tỷ lệ: PT chỉ có thể bị ràng buộc bởi điều
   * khoản mình đã đồng ý, nên caller truyền giá trị đã đóng băng vào hợp đồng, không bao giờ là con số chỉ là chính sách hiện hành.
   * Tuỳ chọn, mặc định 0, nên hợp đồng không có holdback (tất cả, cho đến khi có tính năng chấp nhận điều khoản) và caller không gửi nó
   * settle y như xưa nay.
   */
  ptHoldbackRate?: Prisma.Decimal;
}

// ── Cấu hình ─────────────────────────────────────────────────────────────────
// Env chỉ đọc một lần khi load module để công thức không bao giờ đổi giá trị giữa chừng một request.

function envRate(name: string, fallback: string): Prisma.Decimal {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return D(fallback);
  const parsed = D(raw);
  if (parsed.lessThan(0) || parsed.greaterThan(1)) {
    throw new Error(`${name} must be between 0 and 1, got ${raw}`);
  }
  return parsed;
}

/** Tỷ lệ giá trị chưa dùng mà client nhận lại khi tự bỏ đi. */
export const CLIENT_CANCEL_REFUND_RATE = envRate('CONTRACT_CLIENT_CANCEL_REFUND_RATE', '0.90');
/** Sàn hoa hồng của nền tảng: hợp đồng không bao giờ được ký dưới mức này. */
export const MIN_PLATFORM_RATE = envRate('MIN_PLATFORM_RATE', '0.10');

// ── Đếm buổi ─────────────────────────────────────────────────────────────────

export type SessionStatusForMoney =
  | 'REQUESTED'
  | 'CONFIRMED'
  | 'PENDING_CLIENT_CONFIRMATION'
  | 'DISPUTED'
  | 'COMPLETED'
  | 'CANCELLED'
  | 'NO_SHOW';

/**
 * Một buổi có tiêu thụ một suất đã trả của client hay không.
 *
 * No-show tách theo bên có lỗi: client không đến thì buổi bị đốt, PT không đến thì không: client được nợ lại buổi đó (và được bồi thường
 * riêng cho nó, xem computeNoShowCompensation).
 */
export function countsAsUsed(status: SessionStatusForMoney, noShowFault?: 'CLIENT' | 'PT' | null): boolean {
  if (status === 'COMPLETED') return true;
  if (status === 'NO_SHOW') return noShowFault === 'CLIENT';
  return false;
}

// ── Các đại lượng cốt lõi ────────────────────────────────────────────────────

function validate(input: ContractMoneyInput): void {
  if (input.price.lessThan(0)) throw new Error('price must be >= 0');
  if (!Number.isInteger(input.totalSessions) || input.totalSessions <= 0) {
    throw new Error(`totalSessions must be a positive integer, got ${input.totalSessions}`);
  }
  if (!Number.isInteger(input.usedSessions) || input.usedSessions < 0) {
    throw new Error(`usedSessions must be a non-negative integer, got ${input.usedSessions}`);
  }
  const compensatedSessions = input.compensatedSessions ?? 0;
  if (!Number.isInteger(compensatedSessions) || compensatedSessions < 0) {
    throw new Error(`compensatedSessions must be a non-negative integer, got ${compensatedSessions}`);
  }
  const consumed = input.usedSessions + compensatedSessions;
  if (consumed > input.totalSessions) {
    throw new Error(
      `usedSessions (${input.usedSessions}) + compensatedSessions (${compensatedSessions}) = ${consumed} cannot exceed totalSessions (${input.totalSessions})`,
    );
  }
  const unresolvedSessions = input.unresolvedSessions ?? 0;
  if (!Number.isInteger(unresolvedSessions) || unresolvedSessions < 0) {
    throw new Error(`unresolvedSessions must be a non-negative integer, got ${unresolvedSessions}`);
  }
  if (consumed + unresolvedSessions > input.totalSessions) {
    throw new Error(
      `unresolvedSessions (${unresolvedSessions}) cannot exceed totalSessions (${input.totalSessions}) − usedSessions (${input.usedSessions}) − compensatedSessions (${compensatedSessions}) = ${input.totalSessions - consumed}`,
    );
  }
  assertHoldbackRateValid(input.ptHoldbackRate);
  assertRatesValid(input.rates);
}

/** unit = P / N, chưa làm tròn. */
export function unitValue(price: Prisma.Decimal, totalSessions: number): Prisma.Decimal {
  if (totalSessions <= 0) throw new Error('totalSessions must be > 0');
  return price.div(totalSessions);
}

/**
 * remaining = P × (N − consumed) / N: giá trị các buổi chưa tiêu thụ.
 *
 * consumed = usedSessions + compensatedSessions. Buổi mà client đã được bồi thường tiền mặt (PT no-show) cũng "đã tiêu" vào quyền lợi của hợp
 * đồng như buổi thực sự tập; bỏ nó khỏi `consumed` từng trả lại giá trị buổi đó cho client lần thứ hai khi huỷ, chồng lên khoản bồi thường tiền mặt
 * đã trả.
 */
export function remainingValue(input: ContractMoneyInput): Prisma.Decimal {
  validate(input);
  // Buổi chưa phân xử không phải "chưa từng giao" (có thể đã dạy) nên giá trị của nó không thuộc phần được hoàn. Nó rời `remaining`
  // y như buổi đã dùng, và được giữ riêng (unresolvedHeldValue) cho đến khi phân xử.
  const consumed = input.usedSessions + (input.compensatedSessions ?? 0) + (input.unresolvedSessions ?? 0);
  const unused = input.totalSessions - consumed;
  return input.price.mul(unused).div(input.totalSessions);
}

// ── Bảng tỷ lệ ───────────────────────────────────────────────────────────────

export function assertRatesValid(rates: RateTable): void {
  const { platformRate, ptRate, gymRate } = rates;
  for (const [name, r] of Object.entries(rates)) {
    if (r.lessThan(0)) throw new Error(`${name} must be >= 0, got ${r.toString()}`);
  }
  if (platformRate.lessThan(MIN_PLATFORM_RATE)) {
    throw new Error(`platformRate must be >= ${MIN_PLATFORM_RATE.toString()}, got ${platformRate.toString()}`);
  }
  const sum = platformRate.plus(ptRate).plus(gymRate);
  // So sánh bằng chính xác, không dùng dung sai: đây là các số thập phân lưu do người chọn, nên tổng lệch 0.0001 là lỗi nhập liệu chứ không
  // phải nhiễu số thực để bỏ qua.
  if (!sum.equals(ONE)) {
    throw new Error(`platformRate + ptRate + gymRate must equal exactly 1, got ${sum.toString()}`);
  }
}

/**
 * Bảng tỷ lệ mà một hợp đồng mới nên mang.
 *
 * Hợp đồng online không dùng mặt bằng gym, và hợp đồng độc lập không có gym: cả hai trường hợp phần của gym dồn vào phần của PT thay vì lặng lẽ
 * trả cho một gym không đóng góp gì.
 */
export function resolveRates(params: {
  platformRate?: Prisma.Decimal;
  ptRate?: Prisma.Decimal;
  gymRate?: Prisma.Decimal;
  hasGym: boolean;
  sessionMode?: string | null;
}): RateTable {
  const platformRate = params.platformRate ?? MIN_PLATFORM_RATE;
  const gymApplies = params.hasGym && params.sessionMode !== 'ONLINE';
  const gymRate = gymApplies ? (params.gymRate ?? ZERO) : ZERO;
  const ptRate = gymApplies ? (params.ptRate ?? ONE.minus(platformRate).minus(gymRate)) : ONE.minus(platformRate);
  const rates = { platformRate, ptRate, gymRate };
  assertRatesValid(rates);
  return rates;
}

// ── Làm tròn ─────────────────────────────────────────────────────────────────

/**
 * Chia `total` ba phần theo tỷ lệ, theo đồng nguyên, tổng chắc chắn bằng `total`.
 *
 * PT và gym làm tròn XUỐNG, nền tảng nhận phần còn lại. Phải có bên nhận phần dư: nếu ba bên làm tròn độc lập thì các phần không cộng lại, và
 * chênh lệch sẽ phải lấy từ escrow, là tiền của người khác. Nền tảng là bên duy nhất có thể bị thiệt mà không làm hại ai.
 */
export function splitThreeWays(
  total: Prisma.Decimal,
  rates: RateTable,
): { pt: Prisma.Decimal; gym: Prisma.Decimal; platform: Prisma.Decimal } {
  assertRatesValid(rates);
  if (total.isZero()) return { pt: ZERO, gym: ZERO, platform: ZERO };
  if (total.lessThan(0)) throw new Error(`splitThreeWays needs a non-negative total, got ${total.toString()}`);

  const pt = total.mul(rates.ptRate).toDecimalPlaces(0, Prisma.Decimal.ROUND_DOWN);
  const gym = total.mul(rates.gymRate).toDecimalPlaces(0, Prisma.Decimal.ROUND_DOWN);
  const platform = total.minus(pt).minus(gym);

  const sum = pt.plus(gym).plus(platform);
  if (!sum.equals(total)) {
    throw new Error(`three-way split does not reconcile: ${pt}+${gym}+${platform} != ${total}`);
  }
  if (platform.lessThan(0)) {
    throw new Error(`three-way split left the platform negative (${platform.toString()}) for total ${total.toString()}`);
  }
  return { pt, gym, platform };
}

/** Số tiền client nhận được làm tròn LÊN có lợi cho client; nền tảng chịu phần chênh. */
export function roundForClient(amount: Prisma.Decimal): Prisma.Decimal {
  return amount.toDecimalPlaces(0, Prisma.Decimal.ROUND_UP);
}

// ── PT holdback ──────────────────────────────────────────────────────────────

/**
 * Tỷ lệ là một phần của giá nên nằm trong 0..1. Từ chối giá trị sai định dạng một cách ồn ào là cố ý: caller gửi tỷ lệ holdback định giữ
 * tiền mà gõ nhầm thành "không holdback" sẽ trả đủ cho PT mà không ai hay.
 */
export function assertHoldbackRateValid(rate: Prisma.Decimal | undefined): void {
  if (rate !== undefined && (!rate.isFinite() || rate.lessThan(0) || rate.greaterThan(1))) {
    throw new Error(`ptHoldbackRate must be between 0 and 1, got ${rate.toString()}`);
  }
}

/**
 * Thu nhập dự kiến của PT trên một hợp đồng: số PT nhận cuối cùng nếu mọi buổi được giao và không bị trừ gì, tức phần PT của phép chia ba
 * TOÀN BỘ giá theo tỷ lệ đã đóng băng của hợp đồng (cùng con số mà lần settle cuối của hợp đồng hoàn tất trả: entitlement.pt của terminateContract).
 * Không bao giờ là khoản client trả, không bao giờ là thoả thuận hiện hành.
 */
export function ptExpectedIncome(price: Prisma.Decimal, rates: RateTable): Prisma.Decimal {
  return splitThreeWays(price, rates).pt;
}

/**
 * H: số thu nhập của PT trên MỘT hợp đồng bị giữ lại = h x (thu nhập dự kiến của PT trên hợp đồng đó), theo đồng NGUYÊN, làm tròn XUỐNG (phần
 * lẻ dưới một đồng không bao giờ bị giữ, nó đi cho PT cùng lần trả đầu tiên).
 *
 * Cơ sở là thu nhập dự kiến của PT tính từ tỷ lệ ĐÃ ĐÓNG BĂNG của hợp đồng, KHÔNG phải khoản client trả (price) và không bao giờ là thoả thuận
 * hiện tại. Vì vậy nó không bao giờ chạm phần của gym hay nền tảng, không chạm hợp đồng khác, và không bao giờ vượt số PT có thể kiếm trên hợp
 * đồng. Mọi số trong hũ là đồng nguyên (phần chia của buổi là đồng nguyên, xem computeSessionRelease) nên mục tiêu cũng phải vậy.
 */
export function holdbackTarget(price: Prisma.Decimal, rate: Prisma.Decimal | undefined, rates: RateTable): Prisma.Decimal {
  assertHoldbackRateValid(rate);
  if (!rate || rate.isZero()) return ZERO;
  return ptExpectedIncome(price, rates).mul(rate).toDecimalPlaces(0, Prisma.Decimal.ROUND_DOWN);
}

/**
 * Chia phần PT của MỘT buổi giữa "giữ lại" và "release sang available".
 *
 * Thu nhập của PT từ các buổi trả được đầu tiên lấp hũ cho đến khi nó đủ `target`; sau đó mọi thứ được trả đủ. `share` là số PT THỰC SỰ kiếm
 * được ở buổi đó (sau khoản trừ đi trễ; PT no-show không kiếm gì nên không giữ gì cho nó). Sau u buổi PT được release đúng max(0, E − H),
 * với E = số đã kiếm trên các buổi đó, và đang giữ min(E, H):
 *
 *   held     = clamp(target − heldBefore, 0, share)   // phần buổi này đóng góp vào hũ
 *   released = share − held
 *
 * (1.000.000 / 20 buổi / PT 0,90 / h 0,10: phần chia 45.000, target 90.000: S1 và S2 release 0 và giữ 45.000 mỗi buổi, sau đó mỗi buổi release
 * 45.000.) Hàm thuần nên tính chất tích luỹ kiểm tra được chỉ bằng số học.
 */
export function splitReleaseWithHoldback(
  share: Prisma.Decimal,
  heldBefore: Prisma.Decimal,
  target: Prisma.Decimal,
): { held: Prisma.Decimal; released: Prisma.Decimal } {
  if (share.lessThanOrEqualTo(0)) return { held: ZERO, released: ZERO };
  const room = target.minus(heldBefore);
  const held = room.lessThanOrEqualTo(0) ? ZERO : room.lessThan(share) ? room : share;
  return { held, released: share.minus(held) };
}

/**
 * Các kết thúc do lỗi của PT. Chỉ những loại này mới được rút từ hũ tiền giữ.
 *
 * PT_BANNED không còn ở đây: cấm (hay hạn chế) là quyết định của nền tảng, không chứng minh PT này làm hỏng với client này; "cấm = bồi thường mọi
 * client" đã bị bác. Các lần cấm mới kết thúc hợp đồng dưới tên SERVICE_DISCONTINUED_BY_PLATFORM; lần kết thúc cũ ghi là PT_BANNED được phát
 * lại từ sổ cái với đúng các số đó và cũng không nợ bồi thường holdback.
 */
export const PT_FAULT_REASONS: ReadonlySet<TerminationReason> = new Set<TerminationReason>([
  'PT_CANCELLED',
  'PT_REPEATED_NO_SHOW',
]);

/**
 * Giá trị mà một lần kết thúc do lỗi PT được đo trên đó.
 *
 *   PT_CANCELLED              giá trị các buổi từ giờ không bao giờ được giao: cùng `remaining` mà khoản hoàn tiền tính trên đó
 *                             (chưa dùng, chưa bồi thường).
 *   PT_REPEATED_NO_SHOW       phần còn lại đó CỘNG giá trị các buổi đã bồi thường như PT no-show (compensatedSessions × price / N).
 *                             PT thôi không đến không bao giờ được rẻ hơn PT nói thẳng và huỷ: các buổi đó cũng chưa được giao,
 *                             client chỉ được bồi thường cho chúng theo từng đợt.
 *
 * Hai trường hợp quy về P × (N − u − c)/N và P × (N − u)/N. Bằng 0 với mọi lý do khác.
 */
export function holdbackCompensationBase(
  input: ContractMoneyInput,
  reason: TerminationReason,
  remaining: Prisma.Decimal,
): Prisma.Decimal {
  if (!PT_FAULT_REASONS.has(reason)) return ZERO;
  if (reason !== 'PT_REPEATED_NO_SHOW') return remaining;
  const compensatedValue = input.price.mul(input.compensatedSessions ?? 0).div(input.totalSessions);
  return remaining.plus(compensatedValue);
}

/**
 * h × base cho một lần kết thúc do lỗi PT, theo đồng nguyên làm tròn LÊN (như mọi số client nhận), hoặc 0 khi lý do không phải lỗi của PT hoặc
 * hợp đồng không có holdback. Đây chỉ là trần: sổ cái trả số nhỏ hơn giữa nó và số còn giữ cho PT trên hợp đồng đó, và không bao giờ lấy phần
 * chênh từ chỗ nào khác.
 */
export function holdbackCompensationTarget(
  input: ContractMoneyInput,
  reason: TerminationReason,
  remaining: Prisma.Decimal,
): Prisma.Decimal {
  const rate = input.ptHoldbackRate;
  if (!rate || rate.isZero()) return ZERO;
  return roundForClient(holdbackCompensationBase(input, reason, remaining).mul(rate));
}

// ── Termination ──────────────────────────────────────────────────────────────

export interface TerminationOutcome {
  reason: TerminationReason;
  /** Giá trị các buổi chưa bao giờ được giao (chưa dùng, chưa bồi thường). */
  remaining: Prisma.Decimal;
  /** Số trả lại ví client, làm tròn có lợi cho client. */
  refund: Prisma.Decimal;
  /**
   * P − compensationValue − refund − (giá trị giữ cho các buổi chưa phân xử): số được chia cho các bên NGAY BÂY GIỜ.
   * Khi không có buổi chưa phân xử thì đúng bằng P − compensation − refund.
   */
  withheld: Prisma.Decimal;
  /**
   * Mục tiêu bồi thường mà một lần kết thúc do lỗi PT (PT_CANCELLED, PT_REPEATED_NO_SHOW) nợ CLIENT thêm vào khoản hoàn, TRƯỚC khi bị kẹp theo số
   * thực sự đang giữ cho PT: đồng nguyên, làm tròn lên có lợi cho client. Bằng 0 với mọi lý do khác và với hợp đồng không có tỷ lệ holdback.
   *
   * Đây là mục tiêu chứ không phải khoản trả. Hiện nó chỉ mang tính thông tin (h x giá trị chưa giao của lần kết thúc do lỗi PT): sổ cái không dự
   * trữ gì cho nó, vì PT kết thúc thì client được hoàn đủ từ tiền riêng của hợp đồng. Khoản bồi thường lỗi-PT thật chỉ được trả theo quyết định
   * của admin, không bao giờ từ số dư available của PT hay túi của nền tảng (contract-ledger.service#terminateContract). Nó nằm ngoài `refund`,
   * `withheld` và `entitlement`, nên thêm nó vào không làm đổi phép đối soát của ba số đó.
   */
  ptFaultCompensationTarget: Prisma.Decimal;
  /**
   * Quyền lợi cuối của mỗi bên cho phần được settle lúc kết thúc = rate × (P − compensation − refund), chính xác đến đồng, TRỪ phần của bên đó
   * trong các buổi chưa phân xử đang giữ (`unresolvedHeld`). Các phần đó chỉ về tay bên đó nếu buổi sau này được phân xử là đã giao, nên tổng cuối
   * cùng một bên có thể đạt là số này cộng phần chưa phân xử của họ.
   */
  entitlement: { pt: Prisma.Decimal; gym: Prisma.Decimal; platform: Prisma.Decimal };
  /**
   * Giá trị các buổi chưa phân xử nằm lại trong pending của các bên cho hợp đồng này, theo từng bên và tổng, đồng nguyên. Tất cả bằng 0 khi
   * unresolvedSessions là 0. Bảo toàn: refund + Σ entitlement + unresolvedHeld.total = P − compensationValue − (các khoản bồi thường đi trễ
   * đã tính hoặc đang nợ), luôn luôn; computeTermination ném lỗi nếu không cân.
   */
  unresolvedHeld: { pt: Prisma.Decimal; gym: Prisma.Decimal; platform: Prisma.Decimal; total: Prisma.Decimal };
}

/**
 * Mỗi bên nhận bao nhiêu khi hợp đồng dừng sớm, với mọi lý do.
 *
 * Khoản hoàn là một phần của giá trị CHƯA DÙNG, không phải của cả hợp đồng. Nếu trừ phẳng 10% của P thì hoàn tiền thành số âm với hợp đồng dài hơn
 * 10 buổi: hợp đồng 20 buổi, 2.000.000đ, huỷ sau 19 buổi sẽ giữ 1.900.000 + 200.000 = 2.100.000, nhiều hơn client từng trả. Tính phí trên
 * `remaining` giữ kết quả trong [0, remaining] với mọi N.
 */
export function computeTermination(
  input: ContractMoneyInput,
  reason: TerminationReason,
): TerminationOutcome {
  validate(input);
  const remaining = remainingValue(input);

  let rawRefund: Prisma.Decimal;
  switch (reason) {
    case 'CLIENT_CANCELLED':
      // Client tự bỏ đi và mất một phần của số còn lại.
      rawRefund = remaining.mul(CLIENT_CANCEL_REFUND_RATE);
      break;
    case 'PT_BANNED':
    case 'MUTUAL':
    case 'CLIENT_EXIT_DUE_TO_PT_RESTRICTION':
    case 'SERVICE_DISCONTINUED_BY_PLATFORM':
    case 'PT_REPEATED_NO_SHOW':
    case 'PT_CANCELLED':
      // Client được hoàn đủ. Việc PT còn phải bồi thường cho họ là chuyện riêng, xem holdbackCompensationTarget bên dưới (chỉ lấy từ tiền thu
      // nhập PT bị giữ). CLIENT_EXIT_DUE_TO_PT_RESTRICTION dùng chung nhánh này với MUTUAL có chủ ý (cùng khoản hoàn, cùng phép tính) nhưng không
      // thuộc PT_FAULT_REASONS nên bồi thường bằng 0.
      rawRefund = remaining;
      break;
    case 'EXPIRED':
    case 'COMPLETED':
      // Không nợ lại gì: client đã dùng hết hợp đồng hoặc để nó hết hạn.
      rawRefund = ZERO;
      break;
    default: {
      const exhaustive: never = reason;
      throw new Error(`Unhandled termination reason: ${exhaustive}`);
    }
  }

  // Số mà compensateNoShow THỰC SỰ đã trả cho mỗi buổi được bồi thường: giá trị một buổi làm tròn LÊN đồng nguyên (computeNoShowCompensation).
  // Khi giá không chia hết, c × đơn giá chính xác thấp hơn tiền mặt thật sự đã rời pending một phần đồng, và khoản hoàn làm tròn lên chồng lên đó có
  // thể vượt phần còn lại của giá (5.000.000 / 12 buổi, một no-show, hoàn đủ: 4.583.334 + 416.667 = P + 1). Nên khoản hoàn bị kẹp ở phần còn lại của giá
  // sau khi trừ tiền bồi thường, để con số bản xem trước báo, con số ghi có và pending hợp đồng thực sự giữ là cùng một số.
  const compensationCash = Prisma.Decimal.min(
    roundForClient(unitValue(input.price, input.totalSessions)).mul(input.compensatedSessions ?? 0),
    input.price,
  );
  // Khoản hoàn cũng không bao giờ vượt số pending của hợp đồng thực sự còn giữ sau khi trừ các buổi đã trả. Release từng buổi và giá trị đang giữ dùng
  // đơn giá làm tròn XUỐNG (computeSessionRelease), còn khoản hoàn làm tròn LÊN: với giá không chia hết, ba số này có thể chồng nhau vài đồng, và sổ cái
  // sẽ ghi có cho client ít hơn bản xem trước báo. Kẹp ở đây làm báo giá và ghi có là một số.
  const unitFloor = computeSessionRelease(input.price, input.totalSessions, input.rates).unit;
  const afterPaidOut = input.price
    .minus(unitFloor.mul(input.usedSessions + (input.unresolvedSessions ?? 0)))
    .minus(compensationCash);
  const refund = Prisma.Decimal.min(roundForClient(rawRefund), Prisma.Decimal.max(afterPaidOut, ZERO));
  if (refund.lessThan(0)) throw new Error(`refund went negative (${refund.toString()}) — formula bug`);
  if (refund.greaterThan(input.price)) {
    throw new Error(`refund ${refund.toString()} exceeds contract price ${input.price.toString()}`);
  }

  // Giá trị buổi đã bồi thường (PT no-show) đã rời hệ thống hoàn toàn trước khi chấm dứt chạy: compensateNoShow đã debit đúng số này khỏi các bucket
  // pending/available của ba bên và ghi có cho client, là một thao tác sổ cái riêng với khoá idempotency riêng. `entitlement` ở đây không được đòi lại
  // giá trị đó cho các bên, nếu không settleParty (contract-ledger.service.ts) sẽ cố bù cho một bên bằng tiền pending mà bồi thường đã lấy: thiếu hụt
  // âm thầm chứ không ném lỗi, vì settleParty kẹp theo số pending thực có.
  const compensationValue = compensationCash;
  // Phép chia ba tính trên MỌI THỨ không được hoàn, y như thể các buổi chưa phân xử đã được giao: hợp đồng mà các buổi chưa phân xử cuối cùng đều hoá ra
  // đã giao sẽ kết thúc với đúng các con số như khi chúng được xác nhận trước lúc rời đi. Giá trị đang giữ sau đó được cắt ra khỏi phần của mỗi bên
  // (không bao giờ nhiều hơn chính phần đó, chỉ đáng kể ở góc làm tròn dưới một đồng) và ở lại trong pending thay vì được bù.
  // Bồi thường đi trễ đã trả cho client (trừ vào các buổi mà nó đã được trả cho) nằm ngoài hũ của các bên, giống như bồi thường no-show.
  const lateSettled = input.lateArrival?.settled ?? { pt: ZERO, gym: ZERO, platform: ZERO };
  const lateOpen = input.lateArrival?.open ?? { pt: ZERO, gym: ZERO, platform: ZERO };
  const lateAllTotal = lateSettled.pt.plus(lateSettled.gym).plus(lateSettled.platform).plus(lateOpen.pt).plus(lateOpen.gym).plus(lateOpen.platform);
  const withheldAll = input.price.minus(compensationValue).minus(lateAllTotal).minus(refund);
  const fullEntitlement = splitThreeWays(withheldAll, input.rates);
  const idealHeldGross = unresolvedHeldValue(input.price, input.totalSessions, input.rates, input.unresolvedSessions ?? 0);
  const idealHeld = {
    ...idealHeldGross,
    pt: Prisma.Decimal.max(idealHeldGross.pt.minus(lateOpen.pt), ZERO),
    gym: Prisma.Decimal.max(idealHeldGross.gym.minus(lateOpen.gym), ZERO),
    platform: Prisma.Decimal.max(idealHeldGross.platform.minus(lateOpen.platform), ZERO),
  };
  // Pending của mỗi bên cho hợp đồng này thực sự giữ được bao nhiêu lúc này: phần của họ trong cả giá, trừ số mà release từng buổi (chia theo đơn giá
  // làm tròn xuống) và các khoản bồi thường (chia theo đơn giá làm tròn lên) đã lấy ra. Nền tảng nhận phần dư của MỌI lần chia, nên qua N buổi các lần release
  // của nó có thể cộng lại nhiều hơn phần của nó trong giá vài đồng; giữ nhiều hơn số bên đó có thì sổ cái chỉ kẹp lại rồi lệch với báo giá.
  // Kẹp phần giữ ở đây làm số báo giá và số giữ là một.
  const wholeSplit = splitThreeWays(input.price, input.rates);
  const onePaid = computeSessionRelease(input.price, input.totalSessions, input.rates);
  const oneComp = splitThreeWays(roundForClient(unitValue(input.price, input.totalSessions)), input.rates);
  const spentOf = (key: 'pt' | 'gym' | 'platform') =>
    onePaid[key].mul(input.usedSessions).plus(oneComp[key].mul(input.compensatedSessions ?? 0));
  // (khoản bồi thường đi trễ trên buổi đang giữ đã bị lấy ra khỏi pending này và chưa được hoàn lại)
  const pendingNow = (key: 'pt' | 'gym' | 'platform') => Prisma.Decimal.max(wholeSplit[key].minus(spentOf(key)).minus(lateOpen[key]), ZERO);
  const heldPt = Prisma.Decimal.min(idealHeld.pt, fullEntitlement.pt, pendingNow('pt'));
  const heldGym = Prisma.Decimal.min(idealHeld.gym, fullEntitlement.gym, pendingNow('gym'));
  const heldPlatform = Prisma.Decimal.min(idealHeld.platform, fullEntitlement.platform, pendingNow('platform'));
  const unresolvedHeld = { pt: heldPt, gym: heldGym, platform: heldPlatform, total: heldPt.plus(heldGym).plus(heldPlatform) };
  const entitlement = {
    pt: fullEntitlement.pt.minus(heldPt),
    gym: fullEntitlement.gym.minus(heldGym),
    platform: fullEntitlement.platform.minus(heldPlatform),
  };
  const withheld = withheldAll.minus(unresolvedHeld.total);

  const total = refund.plus(entitlement.pt).plus(entitlement.gym).plus(entitlement.platform).plus(unresolvedHeld.total);
  const expectedTotal = input.price.minus(compensationValue).minus(lateAllTotal);
  if (!total.equals(expectedTotal)) {
    throw new Error(`termination does not reconcile: ${total.toString()} != ${expectedTotal.toString()} (price ${input.price.toString()} minus compensation ${compensationValue.toString()} already paid out)`);
  }

  const ptFaultCompensationTarget = holdbackCompensationTarget(input, reason, remaining);

  return { reason, remaining, refund, withheld, ptFaultCompensationTarget, entitlement, unresolvedHeld };
}

/**
 * `n` buổi chưa phân xử giữ lại bao nhiêu: n × giá trị một buổi, theo CÙNG đơn vị và CÙNG phép chia ba mà releaseSession chuyển cho một buổi
 * (computeSessionRelease), để khi một buổi sau đó được phân xử là đã giao thì số tiền chuyển đúng bằng số đang giữ cho nó. Đồng nguyên theo cách xây:
 * đơn vị làm tròn xuống, PT và gym làm tròn xuống trong đó và nền tảng nhận phần dư. Phần lẻ dưới một đồng của P / N KHÔNG được giữ: nó ở lại
 * trong lần settle lúc rời đi (khoản hoàn làm tròn lên trên giá trị chính xác, các bên chia phần còn lại).
 */
export function unresolvedHeldValue(
  price: Prisma.Decimal,
  totalSessions: number,
  rates: RateTable,
  n: number,
): { pt: Prisma.Decimal; gym: Prisma.Decimal; platform: Prisma.Decimal; total: Prisma.Decimal; unit: Prisma.Decimal } {
  const one = computeSessionRelease(price, totalSessions, rates);
  const pt = one.pt.mul(n);
  const gym = one.gym.mul(n);
  const platform = one.platform.mul(n);
  return { pt, gym, platform, total: pt.plus(gym).plus(platform), unit: one.unit };
}

// ── Release theo từng buổi ───────────────────────────────────────────────────

/**
 * Số tiền chuyển từ bucket pending sang bucket available của mỗi bên khi một buổi được xác nhận. Release theo từng buổi (thay vì cuối hợp đồng) giữ
 * bucket pending đúng bằng giá trị các buổi chưa giao, tức đúng cái hũ mà hoàn tiền rút từ đó, nên hai cơ chế khớp nhau mà không cần sổ phụ.
 */
export function computeSessionRelease(
  price: Prisma.Decimal,
  totalSessions: number,
  rates: RateTable,
): { pt: Prisma.Decimal; gym: Prisma.Decimal; platform: Prisma.Decimal; unit: Prisma.Decimal } {
  const unit = unitValue(price, totalSessions).toDecimalPlaces(0, Prisma.Decimal.ROUND_DOWN);
  return { ...splitThreeWays(unit, rates), unit };
}

/**
 * Buổi mà PT không đến. Client được bồi thường giá trị một buổi bằng tiền mặt, tính cho ba bên theo tỷ lệ; nền tảng không được giữ hoa hồng của
 * một buổi chưa từng diễn ra.
 *
 * Caller cũng phải tăng compensatedSessions của hợp đồng thêm một (không bao giờ giảm totalSessions, bất biến sau khi ký). Bồi thường client MÀ để quyền
 * lợi không bị tiêu thụ sẽ đưa họ giá trị buổi này hai lần: một lần bằng tiền mặt bây giờ, một lần nữa trong `remaining` khi huỷ sau đó.
 */
export function computeNoShowCompensation(
  price: Prisma.Decimal,
  totalSessions: number,
  rates: RateTable,
): { compensation: Prisma.Decimal; pt: Prisma.Decimal; gym: Prisma.Decimal; platform: Prisma.Decimal } {
  const compensation = roundForClient(unitValue(price, totalSessions));
  const split = splitThreeWays(compensation, rates);
  return { compensation, ...split };
}

/**
 * Buổi online ở phòng mở: PT vào phòng nhưng sau thời gian ân hạn (hiện là 15 phút sau giờ bắt đầu). Nhẹ hơn no-show đầy đủ: PT có đến, nên quyền lợi
 * của client KHÔNG bị đụng tới (không mất buổi cũng không bị tính lại), nhưng họ được bồi thường tiền mặt cho thời gian bị mất, ở mức MỘT NỬA của no-show.
 *
 * Cố ý là hàm riêng, thêm vào, chứ không phải tham số thêm vào computeNoShowCompensation ở trên: công thức đó được nơi khác dựa vào đúng như hiện tại
 * và không bao giờ được đổi dạng với caller cũ. Hàm này chỉ gọi nó rồi giữ một nửa kết quả; nếu mức no-show đầy đủ có chỉnh lại thì hàm này đi theo
 * theo cấu trúc thay vì lệch với một công thức thứ hai viết cứng.
 */
export function computeLateArrivalCompensation(
  price: Prisma.Decimal,
  totalSessions: number,
  rates: RateTable,
): { compensation: Prisma.Decimal; pt: Prisma.Decimal; gym: Prisma.Decimal; platform: Prisma.Decimal } {
  const full = computeNoShowCompensation(price, totalSessions, rates);
  const compensation = roundForClient(full.compensation.mul(0.5));
  const split = splitThreeWays(compensation, rates);
  return { compensation, ...split };
}

// ── Báo cáo ──────────────────────────────────────────────────────────────────

export interface MoneyBreakdown {
  price: string;
  totalSessions: number;
  usedSessions: number;
  /** Số buổi đã dùng nhờ bồi thường bằng tiền mặt thay vì được dạy. */
  compensatedSessions: number;
  unit: string;
  remaining: string;
  rates: { platformRate: string; ptRate: string; gymRate: string };
  released: { pt: string; gym: string; platform: string };
  stillPending: { pt: string; gym: string; platform: string };
  /**
   * Số client nhận lại nếu hợp đồng kết thúc ngay bây giờ vì `reasonUsed`, do computeTermination tính, cùng hàm và cùng input mà terminateContract dùng,
   * nên bản xem trước không bao giờ lệch với tiền thật sự di chuyển. (Tên là tên cũ: trước đây là số khi client huỷ, trước khi lý do chọn được.)
   */
  refundIfCancelledNow: string;
  /** Lý do chấm dứt mà con số trên được tính cho. */
  reasonUsed: TerminationReason;
  /** Chỉ có khi unresolvedSessions > 0: số buổi không phải đã dùng cũng không phải chưa dùng. */
  unresolvedSessions?: number;
  /** Chỉ có khi unresolvedSessions > 0: giá trị được giữ lại cho đến khi chúng được phân xử. */
  unresolvedAmountHeld?: string;
}

export function buildMoneyBreakdown(input: ContractMoneyInput, reason: TerminationReason = 'CLIENT_CANCELLED'): MoneyBreakdown {
  validate(input);
  const unit = unitValue(input.price, input.totalSessions);
  const remaining = remainingValue(input);
  const perSession = computeSessionRelease(input.price, input.totalSessions, input.rates);
  const u = input.usedSessions;
  const c = input.compensatedSessions ?? 0;
  const lateSettled = input.lateArrival?.settled ?? { pt: ZERO, gym: ZERO, platform: ZERO };
  const lateOpen = input.lateArrival?.open ?? { pt: ZERO, gym: ZERO, platform: ZERO };
  const released = {
    pt: perSession.pt.mul(u).minus(lateSettled.pt),
    gym: perSession.gym.mul(u).minus(lateSettled.gym),
    platform: perSession.platform.mul(u).minus(lateSettled.platform),
  };
  // compensateNoShow đã debit số này khỏi pending/available cho buổi được bồi thường, giống như `released` làm cho buổi đã dùng. stillPending phải trừ cả
  // hai, nếu không bản xem trước của hợp đồng đã bồi thường sẽ hiện tiền pending đã được trả ra rồi.
  const compensationValue = input.price.mul(c).div(input.totalSessions);
  const compensationSplit = splitThreeWays(
    compensationValue.toDecimalPlaces(0, Prisma.Decimal.ROUND_DOWN),
    input.rates,
  );
  const whole = splitThreeWays(input.price, input.rates);
  const cancelNow = computeTermination(input, reason);
  const unresolved = input.unresolvedSessions ?? 0;

  return {
    price: input.price.toFixed(2),
    totalSessions: input.totalSessions,
    usedSessions: u,
    compensatedSessions: c,
    unit: unit.toDecimalPlaces(2, Prisma.Decimal.ROUND_DOWN).toFixed(2),
    remaining: remaining.toDecimalPlaces(2, Prisma.Decimal.ROUND_DOWN).toFixed(2),
    rates: {
      platformRate: input.rates.platformRate.toString(),
      ptRate: input.rates.ptRate.toString(),
      gymRate: input.rates.gymRate.toString(),
    },
    released: {
      pt: released.pt.toFixed(2),
      gym: released.gym.toFixed(2),
      platform: released.platform.toFixed(2),
    },
    stillPending: {
      pt: whole.pt.minus(released.pt).minus(compensationSplit.pt).minus(lateSettled.pt).minus(lateOpen.pt).toFixed(2),
      gym: whole.gym.minus(released.gym).minus(compensationSplit.gym).minus(lateSettled.gym).minus(lateOpen.gym).toFixed(2),
      platform: whole.platform.minus(released.platform).minus(compensationSplit.platform).minus(lateSettled.platform).minus(lateOpen.platform).toFixed(2),
    },
    refundIfCancelledNow: cancelNow.refund.toFixed(2),
    reasonUsed: reason,
    ...(unresolved > 0
      ? { unresolvedSessions: unresolved, unresolvedAmountHeld: cancelNow.unresolvedHeld.total.toFixed(2) }
      : {}),
  };
}
