import * as Haptics from "expo-haptics";

/**
 * Mọi rung phản hồi mà design system phát ra, đặt tên theo Ý ĐỊNH chứ không theo cường độ, để việc ánh xạ sang
 * hiệu ứng của nền tảng chỉnh được ở một chỗ, và màn hình không phải cân nhắc "medium hay heavy".
 *
 * Bản web tham chiếu không có haptic (trình duyệt không làm được), nên đây là phần hoàn thiện chỉ có trên native mà
 * kế hoạch migration yêu cầu từ Phase 3, không phải thứ port sang.
 *
 * Tất cả đều fire-and-forget: máy không có motor rung, hoặc người dùng đã tắt rung, sẽ reject promise, và
 * một cú rung thất bại không được làm hỏng thao tác đã kích hoạt nó.
 */

function fire(run: () => Promise<void>): void {
  void run().catch(() => {
    // Không có motor rung, hoặc người dùng đã tắt haptic: không cần làm gì.
  });
}

export const haptics = {
  /** A button, card or row was pressed. The most common one by far. */
  tap: () => fire(() => Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)),

  /** A control moved to a new discrete position: a segmented tab, a stepper, a picker. */
  selection: () => fire(() => Haptics.selectionAsync()),

  /** A gesture crossed the threshold that commits it — a sheet about to dismiss, a row about to
   *  reveal its action. Fires at the moment the outcome becomes inevitable, not on release. */
  threshold: () => fire(() => Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium)),

  /** Something the user asked for completed. */
  success: () =>
    fire(() => Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success)),

  /** Something needs attention but is not an error (a limit reached, a pending state). */
  warning: () =>
    fire(() => Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning)),

  /** An action failed. */
  error: () =>
    fire(() => Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error)),
};
