/**
 * Phiếu InBody TỔNG HỢP (TEST FIXTURE) cho các test che định danh: dựng bằng SVG + sharp với dữ liệu GIẢ hoàn toàn (số điện thoại, tên, phòng gym đều bịa),
 * KHÔNG dùng ảnh thật của ai. Bố cục mô phỏng phiếu InBody270: hàng tiêu đề ID | Height | Age | Gender | Test Date/Time có đường viền ô, khối liên hệ phòng gym góc trên bên phải,
 * các mục chỉ số, hai biểu đồ phân đoạn, hàng lịch sử và mã QR ở góc dưới bên phải (mã QR giả có đủ 3 finder pattern).
 * Trả kèm danh sách hình chữ nhật (toạ độ trên ảnh sinh ra) của vùng PHẢI che (pii) và vùng PHẢI còn nguyên (metric) để test kiểm trên byte thật.
 */
import assert from "node:assert/strict";
import sharp from "sharp";

export interface Rect {
  name: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface SyntheticSheet {
  png: Buffer;
  width: number;
  height: number;
  /** Vùng phải bị che đen hoàn toàn. */
  pii: Rect[];
  /** Vùng chỉ số phải giữ nguyên. */
  metrics: Rect[];
}

export const FAKE_ID_PHONE = "0912345678";
export const FAKE_GYM_PHONE = "0988111222";
export const FAKE_NAME = "NGUYEN VAN TEST";

const W = 1700;
const H = 2200;
const FONT = "Arial, 'Liberation Sans', 'DejaVu Sans', Helvetica, sans-serif";

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
}

/** Bộ sinh số giả ngẫu nhiên cố định seed: mã QR giống nhau giữa các lần chạy. */
function lcg(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

/** Mã QR giả 29x29 module: 3 finder pattern thật (7x7) + dữ liệu ngẫu nhiên. Không quét được, chỉ cần đúng hình học để bộ dò finder nhận ra. */
function fakeQr(x0: number, y0: number, module: number): string {
  const n = 29;
  const rnd = lcg(12345);
  const grid: boolean[][] = Array.from({ length: n }, () => Array.from({ length: n }, () => rnd() < 0.5));
  const finder = (ox: number, oy: number) => {
    for (let dy = -1; dy <= 7; dy++)
      for (let dx = -1; dx <= 7; dx++) {
        const x = ox + dx;
        const y = oy + dy;
        if (x < 0 || y < 0 || x >= n || y >= n) continue;
        const ring = dx === -1 || dy === -1 || dx === 7 || dy === 7 ? false : dx === 0 || dy === 0 || dx === 6 || dy === 6 ? true : dx >= 2 && dx <= 4 && dy >= 2 && dy <= 4;
        grid[y][x] = ring;
      }
  };
  finder(0, 0);
  finder(n - 7, 0);
  finder(0, n - 7);
  let out = "";
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) if (grid[y][x]) out += `<rect x="${x0 + x * module}" y="${y0 + y * module}" width="${module}" height="${module}" fill="#000"/>`;
  return out;
}

export async function renderSyntheticSheet(opts: { withName?: boolean; omitQr?: boolean } = {}): Promise<SyntheticSheet> {
  const parts: string[] = [];
  const metrics: Rect[] = [];
  const pii: Rect[] = [];
  const text = (x: number, y: number, s: string, size = 26, weight = "normal") =>
    parts.push(`<text x="${x}" y="${y}" font-family="${FONT}" font-size="${size}" font-weight="${weight}" fill="#111">${esc(s)}</text>`);
  const metric = (name: string, x: number, y: number, s: string, size = 26) => {
    text(x, y, s, size);
    metrics.push({ name, x: x - 4, y: y - size, w: Math.ceil(s.length * size * 0.58) + 8, h: size + 10 });
  };

  parts.push(`<rect width="${W}" height="${H}" fill="#fff"/>`);
  text(100, 150, "InBody", 100, "bold");
  text(960, 175, "[InBody270]", 28);

  // Hàng tiêu đề: cột (x, rộng) của từng ô. Phiếu có Name thì thêm ô Name bên trái ô ID.
  const cells = opts.withName
    ? { name: [100, 230], id: [330, 220], height: [550, 170], age: [720, 110], gender: [830, 130], test: [960, 300] }
    : { id: [100, 290], height: [390, 170], age: [560, 120], gender: [680, 140], test: [820, 360] };
  const top = 190;
  const bottom = 280;
  const lines = Object.values(cells).map((c) => c[0]);
  const endX = (cells.test as number[])[0] + (cells.test as number[])[1];
  for (const x of [...lines, endX]) parts.push(`<line x1="${x}" y1="${top}" x2="${x}" y2="${bottom}" stroke="#000" stroke-width="3"/>`);
  parts.push(`<line x1="100" y1="${top}" x2="${endX}" y2="${top}" stroke="#000" stroke-width="3"/>`);
  parts.push(`<line x1="100" y1="${bottom}" x2="${endX}" y2="${bottom}" stroke="#000" stroke-width="3"/>`);
  const label = (key: keyof typeof cells, s: string) => text((cells[key] as number[])[0] + 16, 226, s, 24);
  const value = (key: keyof typeof cells, s: string) => text((cells[key] as number[])[0] + 16, 266, s, 26);
  if (opts.withName) {
    label("name", "Name");
    value("name", FAKE_NAME);
    pii.push({ name: "name", x: (cells.name as number[])[0] + 12, y: 240, w: 190, h: 30 });
  }
  label("id", "ID");
  value("id", FAKE_ID_PHONE);
  pii.push({ name: "id", x: (cells.id as number[])[0] + 12, y: 240, w: 160, h: 30 });
  label("height", "Height");
  value("height", "173cm");
  metrics.push({ name: "height", x: (cells.height as number[])[0] + 12, y: 240, w: 100, h: 30 });
  label("age", "Age");
  value("age", "22");
  label("gender", "Gender");
  value("gender", "Male");
  label("test", "Test Date / Time");
  value("test", "30.11.2026 18:35");
  metrics.push({ name: "test_date", x: (cells.test as number[])[0] + 12, y: 240, w: 200, h: 30 });

  // Khối liên hệ phòng gym (dữ liệu bịa), góc trên bên phải.
  text(1310, 160, "FAKE FITNESS CLUB", 24);
  text(1310, 192, "99 SAMPLE ST, DIST 1", 24);
  text(1310, 224, FAKE_GYM_PHONE, 24);
  pii.push({ name: "gym_block", x: 1300, y: 140, w: 320, h: 100 });

  // Cột trái: Body Composition Analysis, Muscle-Fat, Obesity.
  text(100, 420, "Body Composition Analysis", 32, "bold");
  const rows: Array<[string, string, string]> = [
    ["water", "Total Body Water", "45.0"],
    ["protein", "Protein", "12.3"],
    ["mineral", "Mineral", "3.83"],
    ["bfm", "Body Fat Mass", "19.1"],
    ["weight", "Weight", "80.2"],
  ];
  rows.forEach(([name, lbl, val], i) => {
    const y = 475 + i * 52;
    text(100, y, lbl, 26);
    metric(name, 720, y, val);
    text(830, y, `(${(i + 3) * 3}.0~${(i + 3) * 3 + 8}.2)`, 22);
  });
  text(100, 790, "Muscle-Fat Analysis", 32, "bold");
  metric("smm", 720, 850, "35.0");
  text(100, 850, "SMM Skeletal Muscle Mass", 24);
  parts.push(`<rect x="300" y="880" width="380" height="22" fill="#222"/>`);
  text(100, 1010, "Obesity Analysis", 32, "bold");
  metric("bmi", 720, 1060, "26.8");
  metric("pbf", 720, 1110, "23.8");

  // Cột phải: điểm, thông số nghiên cứu (BMR, mỡ nội tạng), năng lượng tiêu hao.
  text(1000, 430, "InBody Score", 30, "bold");
  metric("score", 1000, 480, "77/100 Points", 34);
  text(1000, 640, "Visceral Fat Level", 28, "bold");
  metric("visceral", 1000, 690, "Level 8", 30);
  text(1000, 800, "Research Parameters", 28, "bold");
  text(1000, 850, "Fat Free Mass", 24);
  metric("ffm", 1300, 850, "61.1 kg", 26);
  text(1000, 900, "Basal Metabolic Rate", 24);
  metric("bmr", 1300, 900, "1689 kcal", 26);
  text(1000, 1000, "Calorie Expenditure of Exercise", 26, "bold");
  text(1000, 1045, "Golf 141   Walking 160   Tennis 241", 24);

  // Hai biểu đồ phân đoạn (nền xám + số).
  text(100, 1270, "Segmental Lean Analysis", 32, "bold");
  parts.push(`<rect x="100" y="1300" width="520" height="440" fill="#c8c8c8"/>`);
  metric("lean_ra", 130, 1380, "3.87 kg", 28);
  metric("lean_la", 460, 1380, "3.80 kg", 28);
  metric("lean_tr", 280, 1520, "29.1 kg", 28);
  metric("lean_rl", 130, 1650, "9.38 kg", 28);
  metric("lean_ll", 460, 1650, "9.20 kg", 28);
  text(680, 1270, "Segmental Fat Analysis", 32, "bold");
  parts.push(`<rect x="680" y="1300" width="520" height="440" fill="#c8c8c8"/>`);
  metric("fat_ra", 710, 1380, "1.0 kg", 28);
  metric("fat_la", 1040, 1380, "1.0 kg", 28);
  metric("fat_tr", 860, 1520, "10.7 kg", 28);
  metric("fat_rl", 710, 1650, "2.6 kg", 28);
  metric("fat_ll", 1040, 1650, "2.6 kg", 28);

  // Hàng lịch sử.
  text(100, 1840, "Body Composition History", 32, "bold");
  const hist = ["80.3", "80.0", "80.9", "78.9", "80.3", "79.0", "79.3", "80.2"];
  const dates = ["14.09.26", "25.09.26", "26.10.26", "09.10.26", "12.10.26", "26.10.26", "10.11.26", "30.11.26"];
  hist.forEach((v, i) => {
    metric(`hist_w${i}`, 130 + i * 140, 1920, v, 28);
    metric(`hist_d${i}`, 120 + i * 140, 2010, dates[i], 22);
  });

  // QR ở góc dưới bên phải + chữ dẫn.
  text(1250, 1780, "Results Interpretation QR Code", 26, "bold");
  text(1250, 1830, "Scan the QR Code to see", 22);
  text(1250, 1860, "results interpretation in", 22);
  text(1250, 1890, "more detail.", 22);
  const qx = 1480;
  const qy = 1910;
  if (!opts.omitQr) {
    parts.push(fakeQr(qx, qy, 6));
    pii.push({ name: "qr", x: qx, y: qy, w: 29 * 6, h: 29 * 6 });
  }
  text(1250, 2150, "Impedance", 28, "bold");

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">${parts.join("")}</svg>`;
  const png = await sharp(Buffer.from(svg)).png().toBuffer();
  return { png, width: W, height: H, pii, metrics };
}

/** Phép biến đổi của sharp.rotate(deg) quanh tâm trên canvas nới rộng: dùng để ánh xạ vùng của phiếu gốc sang ảnh đã nghiêng. */
export function rotationMapper(srcW: number, srcH: number, deg: number, outW: number, outH: number): (x: number, y: number) => [number, number] {
  const a = (deg * Math.PI) / 180;
  const c = Math.cos(a);
  const s = Math.sin(a);
  return (x, y) => {
    const dx = x - srcW / 2;
    const dy = y - srcH / 2;
    return [dx * c - dy * s + outW / 2, dx * s + dy * c + outH / 2];
  };
}

/** Độ sáng trung bình (0-255) và độ lệch tuyệt đối trung bình giữa hai ảnh xám cùng kích thước trong một hình chữ nhật. */
export function rectStats(gray: Buffer, width: number, r: { x: number; y: number; w: number; h: number }, ref?: Buffer): { mean: number; max: number; diff: number } {
  let sum = 0;
  let max = 0;
  let diff = 0;
  let n = 0;
  for (let y = Math.max(0, Math.round(r.y)); y < Math.round(r.y + r.h); y++)
    for (let x = Math.max(0, Math.round(r.x)); x < Math.min(width, Math.round(r.x + r.w)); x++) {
      const v = gray[y * width + x];
      sum += v;
      if (v > max) max = v;
      if (ref) diff += Math.abs(v - ref[y * width + x]);
      n++;
    }
  return { mean: sum / n, max, diff: diff / n };
}

/** Kiểm byte một ảnh đã che (vd ảnh được chuyển tới nhà cung cấp AI): vùng pii đen đặc, vùng chỉ số giống phiếu gốc, byte thật là JPEG. */
export async function assertSheetMasked(masked: Buffer, sheet: SyntheticSheet): Promise<void> {
  assert.equal(masked[0], 0xff);
  assert.equal(masked[1], 0xd8, "byte gửi đi phải là JPEG");
  const o = await sharp(masked).greyscale().raw().toBuffer({ resolveWithObject: true });
  const r = await sharp(sheet.png).greyscale().raw().toBuffer({ resolveWithObject: true });
  assert.equal(o.info.width, r.info.width);
  assert.equal(o.info.height, r.info.height);
  const inner = (rc: Rect) => ({ ...rc, x: rc.x + 4, y: rc.y + 4, w: Math.max(1, rc.w - 8), h: Math.max(1, rc.h - 8) });
  for (const p of sheet.pii) {
    const st = rectStats(o.data, o.info.width, inner(p));
    assert.ok(st.mean < 12 && st.max < 60, `vùng ${p.name} trong ảnh gửi đi phải đen đặc (mean=${st.mean.toFixed(1)} max=${st.max})`);
  }
  for (const m of sheet.metrics) {
    const st = rectStats(o.data, o.info.width, inner(m), r.data);
    assert.ok(st.diff < 8, `chỉ số ${m.name} trong ảnh gửi đi bị thay đổi (diff=${st.diff.toFixed(2)})`);
  }
}

/** Ảnh gốc (chưa che) có "đen" ở vùng pii không? Dùng để chứng minh test thực sự phân biệt được ảnh che và ảnh gốc. */
export async function isOriginalPiiVisible(buf: Buffer, sheet: SyntheticSheet): Promise<boolean> {
  const o = await sharp(buf).greyscale().raw().toBuffer({ resolveWithObject: true });
  const id = sheet.pii.find((p) => p.name === "id")!;
  return rectStats(o.data, o.info.width, id).mean > 100;
}
