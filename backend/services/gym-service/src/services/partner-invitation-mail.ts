/** Tiêu đề thư mời nhân sự: "Lời mời làm lễ tân tại <tên>" — thiếu tên thì giữ dạng cũ "Lời mời làm lễ tân phòng tập". */
export function inviteSubject(label: string, venueName: string | null, resend = false): string {
  const base = venueName ? `Lời mời làm ${label} tại ${venueName}` : `Lời mời làm ${label} phòng tập`;
  return resend ? `${base} (gửi lại)` : base;
}
