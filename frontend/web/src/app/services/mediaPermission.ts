/**
 * Lần đầu người dùng cấp quyền camera/mic, trình duyệt (hoặc hộp thoại của OS trên điện thoại) có thể chốt quyền SAU khi
 * lần getUserMedia đầu đã thất bại — lúc đó thao tác bấm trông như không phản hồi (diễn tập 19/11: "bấm gọi video lần đầu
 * không gọi được"). Thử lấy lại đúng một lần sau một khoảng ngắn khi lỗi thuộc loại mà quyền vừa được cấp sẽ khắc phục.
 * Bị từ chối thật thì hai lần đều lỗi giống nhau và được báo như cũ.
 */
const RETRYABLE = new Set(["NotAllowedError", "PermissionDeniedError", "AbortError", "NotReadableError", "TrackStartError"]);

export async function acquireWithPermissionRetry<T>(
  acquire: () => Promise<T>,
  opts: { retryDelayMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<T> {
  try {
    return await acquire();
  } catch (err) {
    const name = String((err as { name?: unknown })?.name ?? "");
    if (!RETRYABLE.has(name)) throw err;
    const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    await sleep(opts.retryDelayMs ?? 700);
    return acquire();
  }
}
