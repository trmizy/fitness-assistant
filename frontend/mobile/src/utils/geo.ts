/**
 * Hộp bao của Việt Nam, gồm cả các đảo (Trường Sa ở đông nam, Hoàng Sa ở phía đông, mũi Cà Mau, Lũng Cú).
 * Dùng để không vẽ ghim bản đồ cho toạ độ không thể là chi nhánh ở Việt Nam (đảo lat/lng, 0,0, gõ nhầm);
 * N15M-13: từng có marker xuất hiện ngoài Việt Nam. Phòng gym vẫn có trong mọi danh sách; chỉ marker không được
 * vẽ và bản đồ không căn giữa vào đó.
 */
export const VIETNAM_BOUNDS = { minLat: 8.0, maxLat: 23.5, minLng: 102.0, maxLng: 117.5 } as const;

export function isInVietnam(latitude: unknown, longitude: unknown): boolean {
  return (
    typeof latitude === "number" &&
    typeof longitude === "number" &&
    Number.isFinite(latitude) &&
    Number.isFinite(longitude) &&
    latitude >= VIETNAM_BOUNDS.minLat &&
    latitude <= VIETNAM_BOUNDS.maxLat &&
    longitude >= VIETNAM_BOUNDS.minLng &&
    longitude <= VIETNAM_BOUNDS.maxLng
  );
}
