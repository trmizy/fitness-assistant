import { useQueries } from "@tanstack/react-query";
import { sessionService } from "../services/api";
import { acceptedMovesOf } from "../utils/reschedule";

/**
 * Mỗi buổi CONFIRMED đã bị dời bao nhiêu lần (tối đa 2, do server cưỡng chế), đọc trước từ lịch sử dời lịch của nó -
 * danh sách buổi sắp tới chỉ mang đề xuất đang mở. Trả undefined cho buổi chưa tải xong lịch sử, để nơi gọi
 * không bao giờ khẳng định đã chạm giới hạn khi chưa biết. Phải invalidate ["session-reschedule-history"] sau mọi thao tác dời lịch.
 */
export function useAcceptedMoves(sessions: ReadonlyArray<{ id: string; status: string }>): (sessionId: string) => number | undefined {
  const ids = sessions.filter((s) => s.status === "CONFIRMED").map((s) => s.id);
  const queries = useQueries({
    queries: ids.map((id) => ({
      queryKey: ["session-reschedule-history", id],
      queryFn: () => sessionService.getRescheduleHistory(id),
      staleTime: 30_000,
    })),
  });
  const moves = new Map<string, number>();
  ids.forEach((id, i) => {
    if (queries[i]?.isSuccess) moves.set(id, acceptedMovesOf(queries[i].data));
  });
  return (sessionId: string) => moves.get(sessionId);
}
