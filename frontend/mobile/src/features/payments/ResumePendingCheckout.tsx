import { useEffect, useRef } from "react";
import { router, usePathname } from "expo-router";

import { useApp } from "../../context/AppContext";
import { resultHref } from "./payments";
import { takePendingCheckout } from "./pendingCheckout";

/**
 * Phase 14.1: một lần cho mỗi client đã đăng nhập, đưa lại checkout mà app bị kill giữa chừng
 * (xem pendingCheckout.ts). Không render gì.
 *
 * Được mount bên trong các guard của workspace client, nên chỉ chạy với client đã đăng nhập và bản ghi
 * được so đúng với user đó. Nếu deep link của cổng đã tới nơi thì màn kết quả đang hiện sẵn và ở đây chỉ xoá bản ghi.
 */
export function ResumePendingCheckout() {
  const { user } = useApp();
  const pathname = usePathname();
  const checkedFor = useRef<string | null>(null);

  useEffect(() => {
    const userId = user?.id;
    if (!userId || checkedFor.current === userId) return;
    checkedFor.current = userId;
    const alreadyThere = pathname.startsWith("/client/payments/result");
    void takePendingCheckout(userId).then((transactionId) => {
      if (transactionId && !alreadyThere) router.navigate(resultHref(transactionId) as never);
    });
    // Một lần cho mỗi user, ở lần render đầu có user; các lần đổi đường dẫn sau đó không được chạy lại.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.id]);

  return null;
}
