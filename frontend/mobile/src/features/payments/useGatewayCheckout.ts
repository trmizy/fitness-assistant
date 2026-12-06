import { useState } from "react";
import { router } from "expo-router";
import { useMutation, useQueryClient, type QueryKey } from "@tanstack/react-query";

import { useToast } from "../../components/ui";
import { useApp } from "../../context/AppContext";
import { openPaymentGateway } from "./openGateway";
import { rememberPaymentReturn } from "./paymentReturnStore";
import { checkoutErrorMessage, isSyntheticCheckoutError, readCheckout, resultHref } from "./payments";

/**
 * Phase 14.1: luồng duy nhất đứng sau mọi nút "Thanh toán": chọn cổng, server tạo giao dịch, cổng mở trong tab
 * trình duyệt, rồi màn kết quả hỏi lại server.
 *
 * `target` là thứ nút đang thanh toán (gói phòng gym, hợp đồng, một gói cần mua); khi nó được đặt thì sheet chọn
 * cổng đang mở. Sheet đóng trước khi trình duyệt mở, nên quay lại không bao giờ gặp bộ chọn cũ.
 *
 * Response của checkout là một redirect, không phải thanh toán đã hoàn tất, nên ở đây không có gì nói "đã trả".
 * Ngoại lệ duy nhất mà server tự đưa ra (chốt ngay, `status: PAID`) vẫn đi qua màn kết quả, nơi xác nhận bằng
 * sync như mọi trường hợp khác.
 *
 * Bị từ chối vì bản ghi là dữ liệu mẫu (SYNTHETIC) là lỗi duy nhất giữ sheet mở: `blockedMessage` hiện cố định
 * ngay trong sheet (toast bật lên lúc cửa sổ native của sheet đang đóng rất dễ bị bỏ lỡ; đó là lỗi "bấm lần đầu
 * sheet đóng lặng lẽ"). Mọi lỗi khác vẫn đóng sheet và hiện toast như trước.
 */
export function useGatewayCheckout<T>({
  start,
  invalidate,
  returnTo,
}: {
  start: (target: T, provider: string) => Promise<unknown>;
  /** Các danh sách vừa có thêm giao dịch/dòng đang chờ; được refetch ngay khi checkout được tạo. */
  invalidate: QueryKey[];
  /** Đường dẫn trong app để màn kết quả đề nghị quay lại khi checkout này kết thúc (vd về bước yêu cầu PT). */
  returnTo?: string | null;
}) {
  const toast = useToast();
  const queryClient = useQueryClient();
  const { user } = useApp();
  const [target, setTarget] = useState<T | null>(null);
  const [blockedMessage, setBlockedMessage] = useState<string | null>(null);

  const mutation = useMutation({
    mutationFn: ({ target: t, provider }: { target: T; provider: string }) => start(t, provider),
    onSuccess: async (raw) => {
      setTarget(null);
      for (const queryKey of invalidate) void queryClient.invalidateQueries({ queryKey });
      const checkout = readCheckout(raw);
      if (checkout.redirectUrl) {
        try {
          await openPaymentGateway({
            url: checkout.redirectUrl,
            transactionId: checkout.transactionId,
            userId: user?.id,
            returnTo,
          });
        } catch {
          toast.show("Không mở được trang thanh toán — thử lại.", "danger");
        }
        return;
      }
      if (checkout.alreadyPaid && checkout.transactionId) {
        if (returnTo) await rememberPaymentReturn(checkout.transactionId, user?.id, returnTo);
        router.navigate(resultHref(checkout.transactionId) as never);
        return;
      }
      toast.show(
        checkout.failureReason ?? "Cổng thanh toán không trả về liên kết — thử lại hoặc chọn cổng khác.",
        "danger",
      );
    },
    onError: (error) => {
      if (isSyntheticCheckoutError(error)) {
        // Server chưa tạo gì nên không có gì để refetch; giữ sheet mở kèm lý do.
        setBlockedMessage(checkoutErrorMessage(error));
        return;
      }
      setTarget(null);
      for (const queryKey of invalidate) void queryClient.invalidateQueries({ queryKey });
      toast.show(checkoutErrorMessage(error), "danger");
    },
  });

  return {
    /** Thứ sheet đang mở dùng để thanh toán; null khi sheet đóng. */
    target,
    /** Lý do cố định khiến mục này không mua được (dữ liệu mẫu); null nếu không có. */
    blockedMessage,
    choose: (next: T) => {
      setBlockedMessage(null);
      setTarget(next);
    },
    close: () => {
      if (mutation.isPending) return;
      setBlockedMessage(null);
      setTarget(null);
    },
    pay: (provider: string) => {
      if (target != null && blockedMessage == null) mutation.mutate({ target, provider });
    },
    submitting: mutation.isPending,
  };
}
