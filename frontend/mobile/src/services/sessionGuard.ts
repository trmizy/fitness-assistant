/**
 * Định danh phiên trong process và việc xếp hàng các lệnh ghi storage native.
 * `generation` tăng mỗi lần bắt đầu phiên mới (login/logout/đổi tài khoản); tác vụ bất đồng bộ của phiên cũ
 * kiểm tra lại generation và dừng bằng SessionChangedError, nên không ghi token/user của phiên cũ đè lên phiên mới.
 */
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
    // Chỉ kiểm tra trước Preferences.set là chưa đủ vì bản thân lệnh ghi native cũng bất đồng bộ.
    // Lệnh ghi của phiên mới phải đợi các lệnh ghi cũ xong (xếp hàng qua `tail`).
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
