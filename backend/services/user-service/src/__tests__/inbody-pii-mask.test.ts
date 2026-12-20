/**
 * Che định danh trên ảnh phiếu InBody (inbody-pii-mask.service.ts). TEST FIXTURE: chỉ dùng phiếu TỔNG HỢP với dữ liệu bịa (xem inbody-synthetic-sheet.test-helper.ts), OCR tesseract chạy thật cục bộ.
 * Kiểm trên BYTE đầu ra (giải mã JPEG rồi đo điểm ảnh), không chỉ kiểm giá trị trả về của hàm phụ: vùng ID / Name / số điện thoại gym / mã QR phải đen đặc; các chỉ số phải còn nguyên; metadata phải sạch.
 */
import test from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import { InBodyPiiMaskError, maskInBodyPii, __testing as T } from "../services/inbody-pii-mask.service";
import { renderSyntheticSheet, rectStats, rotationMapper, type Rect, type SyntheticSheet } from "./inbody-synthetic-sheet.test-helper";

const BLACK_MEAN_MAX = 12; // JPEG q92 trên vùng đen đặc: nhiễu vài mức xám là đủ
const METRIC_DIFF_MAX = 8; // sai khác tuyệt đối trung bình cho phép của vùng chỉ số sau khi qua JPEG

const gray = async (buf: Buffer) => sharp(buf).greyscale().raw().toBuffer({ resolveWithObject: true });

/** Kiểm byte đầu ra: mọi vùng pii đen, mọi vùng metric giống ảnh làm việc (`reference` cùng lưới điểm ảnh). `map` đổi toạ độ phiếu gốc sang toạ độ ảnh. */
async function assertMaskedBytes(out: Buffer, reference: Buffer, sheet: SyntheticSheet, map: (r: Rect) => Rect): Promise<void> {
  const o = await gray(out);
  const r = await gray(reference);
  assert.equal(o.info.width, r.info.width);
  assert.equal(o.info.height, r.info.height);
  for (const p of sheet.pii) {
    const st = rectStats(o.data, o.info.width, shrink(map(p)));
    assert.ok(st.mean < BLACK_MEAN_MAX && st.max < 60, `vùng ${p.name} phải đen đặc: mean=${st.mean.toFixed(1)} max=${st.max}`);
  }
  for (const m of sheet.metrics) {
    const st = rectStats(o.data, o.info.width, shrink(map(m)), r.data);
    assert.ok(st.diff < METRIC_DIFF_MAX, `chỉ số ${m.name} bị thay đổi: diff=${st.diff.toFixed(2)}`);
  }
}

// Co vùng kiểm vào trong 4 điểm ảnh để bỏ qua viền khử răng cưa/JPEG ở mép.
const shrink = (r: Rect): Rect => ({ ...r, x: r.x + 4, y: r.y + 4, w: Math.max(1, r.w - 8), h: Math.max(1, r.h - 8) });
const identity = (r: Rect): Rect => r;

function assertCleanJpeg(buf: Buffer) {
  assert.equal(buf[0], 0xff);
  assert.equal(buf[1], 0xd8, "byte thật phải là JPEG (khớp media type image/jpeg)");
}

test("phiếu thẳng: che ID, số điện thoại gym, QR; giữ nguyên chỉ số; metadata sạch", async () => {
  const sheet = await renderSyntheticSheet();
  const r = await maskInBodyPii(sheet.png);
  assert.equal(r.mediaType, "image/jpeg");
  assertCleanJpeg(r.buffer);
  assert.ok(r.regionCounts.id_cell >= 1 && r.regionCounts.gym_block === 1 && r.regionCounts.qr === 1, JSON.stringify(r.regionCounts));
  await assertMaskedBytes(r.buffer, sheet.png, sheet, identity);
  const meta = await sharp(r.buffer).metadata();
  assert.equal(meta.exif, undefined);
  assert.equal(meta.icc, undefined);
  assert.equal(meta.xmp, undefined);
  assert.equal(meta.orientation, undefined);
});

test("phiếu có ô Name: Name cũng bị che, Height và ngày giờ vẫn đọc được", async () => {
  const sheet = await renderSyntheticSheet({ withName: true });
  assert.ok(sheet.pii.some((p) => p.name === "name"));
  const r = await maskInBodyPii(sheet.png);
  await assertMaskedBytes(r.buffer, sheet.png, sheet, identity);
});

test("EXIF orientation được áp trước và GPS bị loại khỏi đầu ra", async () => {
  const sheet = await renderSyntheticSheet();
  // Điểm ảnh lưu xoay 270 độ + cờ EXIF orientation 6 (xoay 90 CW khi hiển thị) = phiếu thẳng khi hiển thị. Kèm GPS giả trong EXIF.
  const tagged = await sharp(sheet.png)
    .rotate(270)
    .withMetadata({ orientation: 6, exif: { IFD3: { GPSLatitudeRef: "N", GPSLongitudeRef: "E" } } })
    .jpeg({ quality: 92 })
    .toBuffer();
  const inMeta = await sharp(tagged).metadata();
  assert.equal(inMeta.orientation, 6, "đầu vào phải mang cờ orientation");
  assert.ok(inMeta.exif && inMeta.exif.length > 0, "đầu vào phải mang EXIF (kèm GPS)");
  const r = await maskInBodyPii(tagged);
  await assertMaskedBytes(r.buffer, sheet.png, sheet, identity);
  const outMeta = await sharp(r.buffer).metadata();
  assert.equal(outMeta.exif, undefined, "EXIF (có thể chứa GPS) phải bị bỏ");
  assert.equal(outMeta.orientation, undefined);
  assert.ok(!r.buffer.includes(Buffer.from("GPS")), "không còn chuỗi GPS trong byte đầu ra");
});

for (const deg of [4, -4]) {
  test(`phiếu chụp nghiêng ${deg} độ: vùng che bám theo hình học, chỉ số vẫn còn nguyên`, async () => {
    const sheet = await renderSyntheticSheet();
    const tilted = await sharp(sheet.png).rotate(deg, { background: "#1c1c1c" }).png().toBuffer();
    const tm = await sharp(tilted).metadata();
    const map = rotationMapper(sheet.width, sheet.height, deg, tm.width!, tm.height!);
    // Vùng nghiêng: kiểm tâm và các góc trong của hình chữ nhật đã ánh xạ (hình chữ nhật xoay không còn là hình chữ nhật trục).
    const base = await T.prepareWorkImage(tilted);
    assert.equal(base.width, tm.width, "ảnh nghiêng đủ nhỏ để không bị co (toạ độ ánh xạ đúng lưới)");
    const r = await maskInBodyPii(tilted);
    const o = await gray(r.buffer);
    const ref = await gray(base.png);
    const inner = (rc: Rect): Array<[number, number]> => {
      const pts: Array<[number, number]> = [];
      for (const fx of [0.15, 0.5, 0.85]) for (const fy of [0.3, 0.7]) pts.push(map(rc.x + rc.w * fx, rc.y + rc.h * fy));
      return pts;
    };
    for (const p of sheet.pii)
      for (const [x, y] of inner(p)) {
        const st = rectStats(o.data, o.info.width, { x: x - 3, y: y - 3, w: 6, h: 6 });
        assert.ok(st.mean < BLACK_MEAN_MAX, `điểm trong vùng ${p.name} chưa đen ở ảnh nghiêng ${deg}: ${st.mean.toFixed(1)}`);
      }
    // Chỉ số: đoạn quanh tâm vùng phải GIỐNG ảnh làm việc (không bị tô).
    for (const m of sheet.metrics) {
      const [cx, cy] = map(m.x + m.w / 2, m.y + m.h / 2);
      const st = rectStats(o.data, o.info.width, { x: cx - 6, y: cy - 6, w: 12, h: 12 }, ref.data);
      assert.ok(st.diff < METRIC_DIFF_MAX, `chỉ số ${m.name} bị che nhầm ở ảnh nghiêng ${deg}: diff=${st.diff.toFixed(1)}`);
    }
  });
}

test("phiếu bị xoay 90 độ (không có EXIF): vẫn định vị được và xuất ảnh thẳng", async () => {
  const sheet = await renderSyntheticSheet();
  const sideways = await sharp(sheet.png).rotate(90).png().toBuffer();
  const r = await maskInBodyPii(sideways);
  await assertMaskedBytes(r.buffer, sheet.png, sheet, identity);
});

test("ảnh thu nhỏ: toạ độ vùng che co theo, chỉ số vẫn còn", async () => {
  const sheet = await renderSyntheticSheet();
  const small = await sharp(sheet.png).resize({ width: 1100 }).jpeg({ quality: 80 }).toBuffer();
  const base = await T.prepareWorkImage(small);
  const k = base.width / sheet.width;
  const r = await maskInBodyPii(small);
  await assertMaskedBytes(r.buffer, base.png, sheet, (rc) => ({ ...rc, x: rc.x * k, y: rc.y * k, w: rc.w * k, h: rc.h * k }));
});

// ───────────── Fail closed ─────────────

async function expectMaskFailure(input: Buffer, reason: string, opts?: { timeoutMs?: number }) {
  await assert.rejects(
    maskInBodyPii(input, opts),
    (e: unknown) => {
      assert.ok(e instanceof InBodyPiiMaskError, "phải là lỗi có kiểu InBodyPiiMaskError");
      assert.equal((e as InBodyPiiMaskError).reason, reason);
      assert.equal((e as InBodyPiiMaskError).status, 422);
      assert.equal((e as InBodyPiiMaskError).code, "INBODY_PII_MASK_FAILED");
      assert.match((e as Error).message, /chụp lại|nhập số liệu thủ công/);
      return true;
    },
  );
}

test("fail closed: ảnh trắng/không phải phiếu -> không định vị được ô ID", async () => {
  const blank = await sharp({ create: { width: 1200, height: 1600, channels: 3, background: "#ffffff" } }).jpeg().toBuffer();
  await expectMaskFailure(blank, "header_not_located");
});

test("fail closed: byte không phải ảnh", async () => {
  await expectMaskFailure(Buffer.from("this is not an image at all"), "image_unreadable");
});

test("fail closed: OCR hết giờ", async () => {
  const sheet = await renderSyntheticSheet();
  await expectMaskFailure(sheet.png, "ocr_timeout", { timeoutMs: 1 });
});

test("fail closed: OCR lỗi (không nạp được dữ liệu ngôn ngữ)", async () => {
  const sheet = await renderSyntheticSheet();
  const saved = T.getLangPath();
  T.setLangPath("D:/this/path/does/not/exist");
  try {
    await expectMaskFailure(sheet.png, "ocr_failed");
  } finally {
    T.setLangPath(saved);
  }
});

test("fail closed: phiếu có chữ QR mà không dò được mã QR -> từ chối (chọn an toàn)", async () => {
  const sheet = await renderSyntheticSheet({ omitQr: true });
  await expectMaskFailure(sheet.png, "qr_not_located");
});

// ───────────── Số điện thoại / email nhận diện ─────────────

const word = (text: string, x: number, y: number): ReturnType<typeof T.geo> => T.geo({ text, conf: 95, x0: x, y0: y, x1: x + text.length * 14, y1: y + 24 });

test("nhận diện số điện thoại/email nhưng KHÔNG nhầm với chuỗi số của chỉ số", () => {
  const kinds = (ws: ReturnType<typeof word>[]) => T.phoneEmailRegions(ws, 4).map((r) => r.kind);
  assert.deepEqual(kinds([word("0912345678", 0, 0)]), ["phone"]);
  assert.deepEqual(kinds([word("0912", 0, 0), word("345", 70, 0), word("678", 120, 0)]), ["phone", "phone", "phone"]);
  assert.deepEqual(kinds([word("+84912345678", 0, 0)]), ["phone"]);
  assert.deepEqual(kinds([word("a.b@mail.com", 0, 0)]), ["email"]);
  // Chuỗi số của chỉ số/ngày giờ trên phiếu: không được coi là điện thoại.
  assert.deepEqual(kinds([word("07.", 0, 0), word("08.", 60, 0), word("2026", 120, 0), word("18:35", 200, 0)]), []);
  assert.deepEqual(kinds([word("09.10.26", 0, 0), word("79.3", 120, 0), word("80.3", 200, 0), word("1689", 280, 0), word("30.11.26", 360, 0)]), []);
  assert.deepEqual(kinds([word("258.7", 0, 0), word("253.7", 80, 0), word("28.0", 160, 0), word("248.8", 240, 0), word("237.1", 320, 0)]), []);
});
