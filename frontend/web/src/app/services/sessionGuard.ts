/** Định danh phiên trong tiến trình (generation) và hàng đợi tuần tự cho các lần ghi storage.
 *  Mỗi lần login/logout/đổi tài khoản tăng generation; request/ghi còn mang generation cũ sẽ
 *  bị chặn bằng SessionChangedError, tránh ghi token của phiên cũ đè lên phiên mới. */
export class SessionChangedError extends Error {
  constructor() { super("Session changed while the request was running"); this.name = "SessionChangedError"; }
}

export function createSessionGuard() {
  let generation = 0;
  let tail: Promise<unknown> = Promise.resolve();
  const current = () => generation;
  const assertCurrent = (expected: number) => {
    if (expected !== generation) throw new SessionChangedError();
  };
  return {
    current,
    begin: () => ++generation,
    assertCurrent,
    // Chỉ kiểm tra trước khi ghi là chưa đủ vì bản thân thao tác ghi storage cũng async.
    // Ghi của phiên mới phải chờ ghi của phiên cũ xong (xếp hàng qua `tail`), và kiểm
    // lại generation sau khi operation chạy xong.
    run<T>(expected: number, operation: () => Promise<T>): Promise<T> {
      const result = tail.then(async () => {
        assertCurrent(expected);
        const value = await operation();
        assertCurrent(expected);
        return value;
      });
      tail = result.catch(() => undefined);
      return result;
    },
  };
}

export const sessionGuard = createSessionGuard();
