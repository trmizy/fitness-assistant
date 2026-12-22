/**
 * "Báo cáo vấn đề" của hội viên (gym-service ComplaintIssueType / ComplaintStatus): nhãn dùng chung cho màn gửi báo cáo
 * và mục "Báo cáo của tôi" ở tab Hội viên. Server chỉ trả báo cáo của chính người gọi (GET /me/complaints), kèm `gymName`.
 */
export const COMPLAINT_ISSUE_TYPES: { value: string; label: string }[] = [
  { value: "CLEANLINESS", label: "Vệ sinh" },
  { value: "STAFF_BEHAVIOR", label: "Thái độ nhân viên" },
  { value: "EQUIPMENT_CONDITION", label: "Thiết bị hư hỏng" },
  { value: "FALSE_ADVERTISING", label: "Quảng cáo sai sự thật" },
  { value: "BILLING", label: "Tính phí sai" },
  { value: "SAFETY", label: "An toàn" },
  { value: "OTHER", label: "Khác" },
];

export const COMPLAINT_STATUS: Record<string, { label: string; tone: "info" | "warning" | "success" }> = {
  OPEN: { label: "Mới gửi", tone: "info" },
  IN_PROGRESS: { label: "Đang xử lý", tone: "warning" },
  RESOLVED: { label: "Đã xử lý", tone: "success" },
};

export type MyComplaint = {
  id: string;
  gymId: string;
  gymName?: string | null;
  issueType: string;
  description: string;
  status: string;
  adminResponse: string | null;
  createdAt: string;
  resolvedAt?: string | null;
};

export function complaintIssueLabel(issueType: string): string {
  return COMPLAINT_ISSUE_TYPES.find((t) => t.value === issueType)?.label ?? "Khác";
}

/** Bản ghi không hợp lệ (thiếu id/ngày) bị bỏ; mới nhất lên đầu. */
export function normalizeComplaints(raw: unknown): MyComplaint[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((c): c is MyComplaint => !!c && typeof c === "object" && typeof (c as MyComplaint).id === "string")
    .sort((a, b) => Date.parse(b.createdAt ?? "") - Date.parse(a.createdAt ?? "") || 0);
}
