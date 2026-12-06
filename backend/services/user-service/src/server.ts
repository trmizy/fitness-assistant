import dotenv from "dotenv";
dotenv.config();

import app from "./app";
import { prisma } from "./repositories/profile.repository";
import { logger } from "@gym-coach/shared";
import { startSessionAutoConfirmJob } from "./services/session-autoconfirm.service";
import { startRescheduleExpiryJob } from "./services/reschedule-expiry.service";
import { startSessionSettlementSweepJob } from "./services/session-settlement-sweep.service";
import { startContractExpirySweepJob } from "./services/contract-expiry-sweep.service";
import { startRoomCloseResolutionJob } from "./services/room-close-resolution.service";
import { startPtListingSweepJob } from "./services/pt-listing-sweep.service";
import { startPtDiscoveryStatsJob } from "./services/pt-discovery-stats.service";
import { startIpUaRetentionSweepJob } from "./services/ip-ua-retention.service";
import { startDisputeExecutionSweepJob } from "./services/dispute-case/execution-sweep.service";
import { startDisputeTimersSweepJob } from "./services/dispute-case/dispute-timers.service";
import { auditDisputeRuntimeGate } from "./services/dispute-case/flags";
import { startPeerVerdictMonitor } from "./services/dispute-case/payment-peer";
import { installGracefulShutdown } from "./lifecycle";

const PORT = process.env.PORT || 3004;

// Mỗi start*Job trả về hàm dừng timer của nó, để khi nhận tín hiệu tắt thì dừng các tick trước.
const stopJobs: Array<() => void> = [];

const server = app.listen(PORT, () => {
  logger.info(`👤 User Service running on port ${PORT}`);
  // Kiểm tra cấu hình runtime của luồng dispute lúc khởi động (xem dispute-case/flags.ts).
  auditDisputeRuntimeGate();
  stopJobs.push(startPeerVerdictMonitor());
  // Tự chốt các buổi tập mà client không phản hồi, để PT không bị treo tiền mãi vì sự im lặng
  // (xem session-autoconfirm.service.ts).
  stopJobs.push(startSessionAutoConfirmJob());
  stopJobs.push(startRescheduleExpiryJob());
  // Thử lại các bước đền bù no-show / giải phóng buổi / kết thúc hợp đồng đã thất bại ở lần đầu
  // (xem session-settlement-sweep.service.ts).
  stopJobs.push(startSessionSettlementSweepJob());
  // Tất toán các hợp đồng đã quá endDate mà vẫn ACTIVE, để tiền còn nằm ở pending cho những buổi chưa từng được đặt
  // không bị kẹt mãi (xem contract-expiry-sweep.service.ts).
  stopJobs.push(startContractExpirySweepJob());
  // Buổi online dạng phòng mở: khi cửa sổ của phòng đóng thì xác định ai đã có mặt, nên kết quả buổi ONLINE không còn
  // phụ thuộc việc hai bên bấm nút hoàn thành/no-show thủ công (xem room-close-resolution.service.ts).
  stopJobs.push(startRoomCloseResolutionJob());
  // Quản lý listing: dọn các lượt upload ảnh bị bỏ dở, ảnh thể hình STAGED mồ côi, ảnh đã gỡ từ lâu
  // (xem pt-listing-sweep.service.ts).
  stopJobs.push(startPtListingSweepJob());
  // Thống kê xếp hạng khi khám phá PT: tính trước theo epoch (dựng lại định kỳ mỗi 5 phút, và bù ngay lúc khởi động nếu chưa có).
  stopJobs.push(startPtDiscoveryStatsJob());
  // Dữ liệu cá nhân: xoá ip_address / user_agent trên bản ghi đồng ý điều khoản PT và audit cũ hơn 12 tháng (không xoá dòng,
  // bỏ qua dòng đang bị legal hold) - xem ip-ua-retention.service.ts.
  stopJobs.push(startIpUaRetentionSweepJob());
  // Dispute Case: quyết định bị tiến trình chết bỏ lại ở EXECUTING sẽ được đối soát (xem trạng thái thật trước, không thử lại mù quáng).
  // Không làm gì nếu cờ thực thi (fail-closed) chưa bật hiệu lực.
  stopJobs.push(startDisputeExecutionSweepJob());
  // Timer của dispute V2.1 (đồng hồ phản hồi, S2.4, SLA ngày 10/14, rà soát tiền đang giữ): không di chuyển tiền;
  // không làm gì nếu DISPUTE_CASE_TIMERS_ENABLED chưa có hiệu lực.
  stopJobs.push(startDisputeTimersSweepJob());
});

// SIGTERM / SIGINT: dừng các tick, ngừng nhận request mới, để request và sweep đang chạy chạy cho XONG (tối đa
// SHUTDOWN_GRACE_MS), rồi đóng Prisma và thoát (xem lifecycle.ts). Trước đây ngắt kết nối và thoát ngay, nên mỗi lần
// rolling deploy đều giết giữa chừng bước tiền đang chạy.
installGracefulShutdown({
  server,
  stopJobs: () => stopJobs.forEach((stop) => stop()),
  disconnect: () => prisma.$disconnect(),
});
