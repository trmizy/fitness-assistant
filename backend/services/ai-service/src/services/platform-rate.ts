/**
 * P0 cụm C3: phần nền tảng giữ lại của một khoản bán trong marketplace (Personalized Service và gói tập PT). Sàn 10%, cùng PT contract
 * và gym membership (đọc từ env PLATFORM_COMMISSION_RATE; giá trị không hợp lệ hoặc dưới 10% thì dùng 10%).
 */
export const PLATFORM_RATE = (() => {
  const raw = Number(process.env.PLATFORM_COMMISSION_RATE ?? "0.10");
  return (Number.isFinite(raw) && raw >= 0.1 && raw <= 1 ? raw : 0.1).toFixed(4);
})();
