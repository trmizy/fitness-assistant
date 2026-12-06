/**
 * Roadmap P1.4 "Active-workout offline resilience"
 * (docs/features/ACTIVE_WORKOUT_OFFLINE_RESILIENCE_IMPACT_ANALYSIS.md).
 *
 * Bản port cấu trúc trực tiếp của `withIdempotentLedgerOp` của payment-service
 * (ledger-idempotency.ts) — cùng mẫu, cùng lý lẽ: một caller (hàng đợi offline đang xả, hoặc một
 * lần retry mạng thường) có thể hợp lệ gửi lại đúng cùng thao tác sau một crash/timeout xảy ra
 * *sau khi* server đã commit nó nhưng *trước khi* caller biết. Không có khóa mức nghiệp vụ, lần
 * retry đó sẽ thực thi lại thao tác lần thứ hai.
 *
 * `eventId` là tùy chọn và PHẢI giữ vậy: mọi caller có sẵn của
 * updateSet/completeScheduleExercise/undoCompleteScheduleExercise không bao giờ gửi nó vẫn giữ
 * đúng hành vi hiện nay (`run()` chạy mọi lần, không có dòng sổ cái nào được ghi cho nó) — đây
 * thuần là bổ sung.
 *
 * Phải được gọi với CÙNG transaction (`tx`) mà thao tác tự chạy trong đó, để "dòng sổ cái tồn tại" và
 * "thao tác đã commit" không bao giờ mâu thuẫn: hoặc cả hai cùng commit, hoặc một crash giữa
 * transaction rollback cả hai và retry bắt đầu sạch.
 */
export async function withIdempotentEvent<T>(
  tx: any,
  eventId: string | undefined | null,
  userId: string,
  type: string,
  run: () => Promise<T>,
): Promise<T> {
  if (!eventId) return run();

  const existing = await tx.workoutMutationEvent.findUnique({ where: { id: eventId } });
  if (existing) {
    if (existing.userId !== userId) {
      // Một xung đột UUID giữa các người dùng là cực kỳ khó xảy ra, nhưng không bao giờ
      // lặng lẽ trả kết quả của người dùng khác nếu nó thật sự xảy ra — thất bại rõ ràng
      // thay vì làm lộ dữ liệu giữa các người dùng.
      throw { status: 409, message: "This event id was already used by a different session" };
    }
    return existing.result as T;
  }

  const result = await run();
  await tx.workoutMutationEvent.create({
    data: { id: eventId, userId, type, result: result as any },
  });
  return result;
}
