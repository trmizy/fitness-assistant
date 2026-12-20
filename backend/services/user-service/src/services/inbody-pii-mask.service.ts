// Che thông tin định danh trên ảnh phiếu InBody NGAY TRÊN SERVER của mình trước khi ảnh được gửi cho bất kỳ AI bên ngoài nào (Claude, Gemini, kể cả nhánh dự phòng).
// Phiếu InBody in số điện thoại (ô ID), có thể in cả Name, và khối liên hệ của phòng gym ở góc trên bên phải; thêm mã QR dẫn tới trang kết quả. Những thứ đó không cần cho việc đọc chỉ số nên không được rời máy.
//
// Cách làm: OCR cục bộ (tesseract.js, dữ liệu ngôn ngữ nằm trong gói @tesseract.js-data/eng, KHÔNG tải từ CDN) để tìm TỪ NEO rồi tô kín các vùng bằng hình đa giác đen đặc (không làm mờ/pixelate: làm mờ có thể khôi phục được).
// Không dùng toạ độ cố định của trang: vị trí của mỗi vùng được suy ra từ các từ neo (Height/Age/Gender/Test trên hàng tiêu đề) và hình học (góc nghiêng của hàng đó), nên ảnh chụp nghiêng hoặc lệch vẫn đúng.
// FAIL CLOSED: OCR lỗi/hết giờ, không định vị được hàng tiêu đề (ô ID), hoặc phiếu có chữ "QR" mà không tìm thấy mã QR thì ném InBodyPiiMaskError và KHÔNG có ảnh nào được gửi đi.
// Không bao giờ ghi nội dung OCR/ID/số điện thoại/tên vào log: chỉ ghi số lượng và loại vùng đã che, kèm thời gian.
import path from "path";
import sharp from "sharp";
import { Worker as NodeWorker } from "worker_threads";
import type { PSM, Worker as OcrWorker } from "tesseract.js";
import { logger } from "@gym-coach/shared";


/**
 * Nạp tesseract.js sao cho worker thread của nó KHÔNG kế thừa execArgv của tiến trình cha. Mặc định worker kế thừa các cờ `--import`/`--require` của cha: dưới `tsx watch` (dev) hay bộ test chạy `--import <preload .ts>` thread con nạp lại preload đó và có thể chết ngay khi khởi động (đã gặp: ERR_MODULE_NOT_FOUND trong worker) làm OCR treo tới hết giờ.
 * Worker của tesseract là JavaScript thuần, không cần loader nào. tesseract.js lấy `Worker` từ worker_threads đúng một lần lúc nạp module, nên bọc lớp Worker CHỈ trong lúc nạp (và chỉ áp cho file worker của tesseract), rồi trả lại nguyên trạng.
 */
let lastSpawnedThread: NodeWorker | undefined;

function loadTesseract(): typeof import("tesseract.js") {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const wt = require("worker_threads") as { Worker: typeof NodeWorker };
  const Original = wt.Worker;
  wt.Worker = class extends Original {
    constructor(file: string | URL, options?: ConstructorParameters<typeof NodeWorker>[1]) {
      super(file, String(file).includes("tesseract.js") ? { ...options, execArgv: [] } : options);
      // Giữ tay cầm thread vừa sinh: khi tesseract lỗi lúc khởi tạo thì createWorker không bao giờ resolve, ta không có đối tượng worker để terminate và thread con sẽ giữ tiến trình sống mãi.
      if (String(file).includes("tesseract.js")) lastSpawnedThread = this;
    }
  } as typeof NodeWorker;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return require("tesseract.js");
  } finally {
    wt.Worker = Original;
  }
}
const Tesseract = loadTesseract();

// ───────────────────────── Lỗi có kiểu ─────────────────────────

export type PiiMaskFailureReason =
  | "image_unreadable"
  | "ocr_failed"
  | "ocr_timeout"
  | "header_not_located"
  | "qr_not_located"
  | "mask_unsafe";

/** Lỗi fail-closed: ảnh KHÔNG được gửi đi. status 422 để controller trả đúng mã 4xx kèm `code` cho client. */
export class InBodyPiiMaskError extends Error {
  readonly status = 422;
  readonly code = "INBODY_PII_MASK_FAILED";
  constructor(
    public readonly reason: PiiMaskFailureReason,
  ) {
    super(
      "Chưa thể che thông tin cá nhân (số điện thoại, tên, mã QR) trên ảnh phiếu InBody nên ảnh chưa được gửi đi. Hãy chụp lại phiếu thẳng, rõ nét, đủ sáng và thấy đủ phần đầu phiếu, hoặc nhập số liệu thủ công.",
    );
    this.name = "InBodyPiiMaskError";
  }
}

/** Ảnh gửi lên không giải mã được (dùng cho endpoint nội bộ phát hiện phiếu: 4xx). */
export class InBodyImageError extends Error {
  readonly status = 400;
  constructor(message = "Image could not be decoded") {
    super(message);
    this.name = "InBodyImageError";
  }
}

/** OCR không chạy được/hết giờ ở endpoint phát hiện phiếu: 5xx, KHÔNG được coi là "không phải phiếu". */
export class InBodyOcrUnavailableError extends Error {
  readonly status = 503;
  constructor(public readonly reason: "ocr_failed" | "ocr_timeout") {
    super("InBody sheet detection unavailable (local OCR failed)");
    this.name = "InBodyOcrUnavailableError";
  }
}

// ───────────────────────── OCR cục bộ ─────────────────────────

interface OcrWord {
  text: string;
  conf: number;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

const OCR_TIMEOUT_MS = 60_000;
// Mỗi worker tesseract (wasm) tốn khoảng vài trăm MB: giới hạn số worker chạy đồng thời trong cả tiến trình.
const MAX_OCR_WORKERS = 4;

// Dữ liệu ngôn ngữ lấy từ gói npm cục bộ (LSTM, bản best_int ~3 MB nén) nên chạy được offline và trên Lambda.
let langPath = path.join(path.dirname(require.resolve("@tesseract.js-data/eng/package.json")), "4.0.0_best_int");

let activeWorkers = 0;
const waiters: Array<() => void> = [];
async function acquireSlot(): Promise<void> {
  if (activeWorkers < MAX_OCR_WORKERS) {
    activeWorkers++;
    return;
  }
  await new Promise<void>((resolve) => waiters.push(resolve));
}
function releaseSlot(): void {
  const next = waiters.shift();
  if (next) next();
  else activeWorkers--;
}

interface OcrJob {
  promise: Promise<OcrWord[]>;
  cancel: () => void;
}

/**
 * Chạy MỘT lượt OCR trong một worker riêng rồi luôn terminate nó (không giữ worker nền: Lambda đóng băng giữa các lần gọi, và worker còn sống sẽ giữ tiến trình không thoát).
 * cacheMethod "none": mặc định tesseract.js ghi `eng.traineddata` vào thư mục hiện tại, mà Lambda chỉ cho ghi /tmp.
 */
function runOcr(png: Buffer, psm: PSM, timeoutMs: number): OcrJob {
  let worker: OcrWorker | undefined;
  let thread: NodeWorker | undefined;
  let cancelled = false;
  let timer: NodeJS.Timeout | undefined;
  let rejectOuter: (e: unknown) => void = () => {};
  // Worker đã bị terminate thì lời gọi createWorker/recognize đang chờ KHÔNG bao giờ settle: đua với promise này để `work` luôn kết thúc và nhả slot.
  let abortWork: (e: unknown) => void = () => {};
  const aborted = new Promise<never>((_, reject) => (abortWork = reject));
  aborted.catch(() => undefined);

  const stop = async () => {
    cancelled = true;
    abortWork(new Error("stopped"));
    if (timer) clearTimeout(timer);
    const w = worker;
    worker = undefined;
    if (w) await w.terminate().catch(() => undefined);
    // Dự phòng khi createWorker chưa trả về (lỗi/hết giờ lúc khởi tạo): chấm dứt thẳng thread con.
    const t = thread;
    thread = undefined;
    if (t) await t.terminate().catch(() => undefined);
  };

  const work = (async () => {
    await acquireSlot();
    try {
      if (cancelled) throw new Error("cancelled");
      lastSpawnedThread = undefined;
      const creating = Tesseract.createWorker("eng", Tesseract.OEM.LSTM_ONLY, {
        langPath,
        gzip: true,
        cacheMethod: "none",
        // Bắt buộc có errorHandler: không có thì tesseract.js `throw` ngay trong callback message của worker (ngoại lệ không ai bắt, làm sập cả tiến trình) và có lỗi (vd thiếu file dữ liệu ngôn ngữ) cũng không làm createWorker reject.
        errorHandler: () => {
          rejectOuter(new OcrFailure());
          void stop();
        },
      });
      thread = lastSpawnedThread; // createWorker sinh thread đồng bộ trong lời gọi
      const w = await Promise.race([creating, aborted]);
      if (cancelled) {
        await w.terminate().catch(() => undefined);
        throw new Error("cancelled");
      }
      worker = w;
      await Promise.race([w.setParameters({ tessedit_pageseg_mode: psm }), aborted]);
      const res = await Promise.race([w.recognize(png, {}, { blocks: true }), aborted]);
      const words: OcrWord[] = [];
      for (const block of res.data.blocks ?? [])
        for (const para of block.paragraphs)
          for (const line of para.lines)
            for (const wd of line.words) {
              const text = (wd.text ?? "").trim();
              if (text) words.push({ text, conf: wd.confidence, x0: wd.bbox.x0, y0: wd.bbox.y0, x1: wd.bbox.x1, y1: wd.bbox.y1 });
            }
      return words;
    } finally {
      await stop();
      releaseSlot();
    }
  })();

  const promise = new Promise<OcrWord[]>((resolve, reject) => {
    rejectOuter = reject;
    timer = setTimeout(() => {
      reject(new OcrTimeout());
      void stop();
    }, timeoutMs);
    work.then(resolve, reject);
  });
  // Tránh "unhandled rejection" khi job bị huỷ giữa chừng.
  promise.catch(() => undefined);
  return {
    promise,
    cancel: () => {
      rejectOuter(new Error("cancelled"));
      void stop();
    },
  };
}

class OcrTimeout extends Error {}
class OcrFailure extends Error {}

// ───────────────────────── Chuẩn bị ảnh ─────────────────────────

interface WorkImage {
  png: Buffer;
  width: number;
  height: number;
}

const MAX_INPUT_PIXELS = 100_000_000;

/**
 * Áp EXIF orientation trước (ảnh điện thoại thường lưu xoay bằng EXIF), làm phẳng nền trong suốt, và đưa cạnh dài về khoảng 1800-2560 px:
 * ảnh nhỏ được phóng lên để OCR đọc được chữ nhỏ, ảnh lớn được thu xuống để giới hạn bộ nhớ. Ảnh làm việc này cũng chính là ảnh đầu ra (đã bỏ metadata).
 */
async function prepareWorkImage(input: Buffer, fixedLongSide?: number): Promise<WorkImage> {
  try {
    const meta = await sharp(input, { limitInputPixels: MAX_INPUT_PIXELS }).metadata();
    if (!meta.width || !meta.height) throw new Error("no size");
    // Orientation 5-8 hoán đổi chiều rộng/cao sau khi áp EXIF.
    const swap = (meta.orientation ?? 1) >= 5;
    const w = swap ? meta.height : meta.width;
    const h = swap ? meta.width : meta.height;
    const long = Math.max(w, h);
    const target = fixedLongSide ?? (long > 2560 ? 2560 : long < 1800 ? 2200 : long);
    const { data, info } = await sharp(input, { limitInputPixels: MAX_INPUT_PIXELS })
      .rotate()
      .flatten({ background: "#ffffff" })
      .resize({ width: w >= h ? target : undefined, height: h > w ? target : undefined })
      .png({ compressionLevel: 1 })
      .toBuffer({ resolveWithObject: true });
    return { png: data, width: info.width, height: info.height };
  } catch {
    throw new InBodyImageError();
  }
}

async function rotateWork(img: WorkImage, degrees: 0 | 90 | 180 | 270): Promise<WorkImage> {
  if (degrees === 0) return img;
  const png = await sharp(img.png).rotate(degrees).png({ compressionLevel: 1 }).toBuffer();
  const info = await sharp(png).metadata();
  return { png, width: info.width!, height: info.height! };
}

// ───────────────────────── Hình học ─────────────────────────

type Pt = [number, number];
interface Region {
  kind: "id_cell" | "name_cell" | "gym_block" | "phone" | "email" | "qr";
  poly: Pt[]; // đa giác lồi, thứ tự bất kỳ theo chiều kim đồng hồ hoặc ngược lại
}

interface GWord extends OcrWord {
  cx: number;
  cy: number;
  w: number;
  h: number;
}

const geo = (w: OcrWord): GWord => ({ ...w, cx: (w.x0 + w.x1) / 2, cy: (w.y0 + w.y1) / 2, w: w.x1 - w.x0, h: w.y1 - w.y0 });

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

function editDistance(a: string, b: string): number {
  const dp = Array.from({ length: a.length + 1 }, (_, i) => [i, ...new Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) dp[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return dp[a.length][b.length];
}

// Chỉ dùng từ nhãn của hàng tiêu đề: Height / Age / Gender / Test. "Age" ngắn nên bắt buộc khớp chính xác, các từ dài cho phép sai 1 ký tự.
type AnchorKey = "height" | "age" | "gender" | "test";
const ANCHOR_ORDER: AnchorKey[] = ["height", "age", "gender", "test"];
function anchorKeyOf(text: string, conf: number): AnchorKey | null {
  if (conf < 40) return null;
  const n = norm(text);
  if (n === "age") return "age";
  if (n === "test") return "test";
  if (n.length >= 5 && editDistance(n, "height") <= 1) return "height";
  if (n.length >= 5 && editDistance(n, "gender") <= 1) return "gender";
  return null;
}

interface Frame {
  cosT: number;
  sinT: number;
  s(x: number, y: number): number; // toạ độ dọc theo hàng tiêu đề
  t(x: number, y: number): number; // toạ độ vuông góc (hướng xuống)
  pt(s: number, t: number): Pt;
}

function makeFrame(theta: number): Frame {
  const c = Math.cos(theta);
  const sn = Math.sin(theta);
  return {
    cosT: c,
    sinT: sn,
    s: (x, y) => x * c + y * sn,
    t: (x, y) => -x * sn + y * c,
    pt: (s, t) => [s * c - t * sn, s * sn + t * c],
  };
}

interface Header {
  anchors: Partial<Record<AnchorKey, GWord>>;
  frame: Frame;
  h: number; // chiều cao chữ của nhãn
  tRow: number; // t trung tâm của hàng nhãn
}

/**
 * Tìm hàng nhãn Height/Age/Gender/Test: ít nhất 3 nhãn thẳng hàng, đúng thứ tự trái -> phải. Height là biên phải của ô ID nên ưu tiên có nó;
 * nhưng nhãn Height hay bị OCR đọc hỏng vì dính đường viền ô ("Height" thành "Kent"), nên cho phép thiếu Height khi cả Age, Gender, Test đều có (xem headerRegions: khi đó biên ô ID lấy theo khoảng trống trên hàng giá trị).
 */
function locateHeader(words: GWord[], imgW: number, imgH: number): Header | null {
  const cands: Record<AnchorKey, GWord[]> = { height: [], age: [], gender: [], test: [] };
  for (const w of words) {
    const k = anchorKeyOf(w.text, w.conf);
    // Hàng tiêu đề nằm ở phần trên của phiếu; loại bớt nhiễu ở nửa dưới.
    if (k && w.cy < imgH * 0.6) cands[k].push(w);
  }
  if (cands.age.length + cands.gender.length + cands.test.length < 3) return null;
  let best: { picks: GWord[]; keys: AnchorKey[]; theta: number; resid: number; score: number } | null = null;
  const pools = ANCHOR_ORDER.map((k) => [null as GWord | null, ...cands[k].slice(0, 4)]);
  // Thiếu Height thì bắt buộc đủ ba nhãn còn lại.
  for (const hCand of [null, ...cands.height.slice(0, 4)]) {
    for (const a of pools[1])
      for (const g of pools[2])
        for (const te of pools[3]) {
          const picks = [hCand, a, g, te].filter((x): x is GWord => !!x);
          const keys = ANCHOR_ORDER.filter((_, i) => [hCand, a, g, te][i]);
          if (picks.length < 3) continue;
          // Góc của hàng: hồi quy bình phương tối thiểu trên tâm các nhãn.
          const n = picks.length;
          const mx = picks.reduce((p, q) => p + q.cx, 0) / n;
          const my = picks.reduce((p, q) => p + q.cy, 0) / n;
          let sxx = 0;
          let sxy = 0;
          for (const p of picks) {
            sxx += (p.cx - mx) ** 2;
            sxy += (p.cx - mx) * (p.cy - my);
          }
          if (sxx < 1) continue;
          const theta = Math.atan(sxy / sxx);
          if (Math.abs(theta) > (20 * Math.PI) / 180) continue;
          const f = makeFrame(theta);
          const ts = picks.map((p) => f.t(p.cx, p.cy));
          const tm = ts.reduce((p, q) => p + q, 0) / n;
          const h = picks.reduce((p, q) => p + q.h, 0) / n;
          const resid = Math.max(...ts.map((x) => Math.abs(x - tm))) / h;
          if (resid > 0.7) continue;
          const ss = picks.map((p) => f.s(p.cx, p.cy));
          if (!ss.every((v, i) => i === 0 || v > ss[i - 1])) continue; // đúng thứ tự trái -> phải
          const score = picks.length + (hCand ? 10 : 0);
          if (!best || score > best.score || (score === best.score && resid < best.resid)) best = { picks, keys, theta, resid, score };
        }
  }
  if (!best) return null;
  const frame = makeFrame(best.theta);
  const anchors: Partial<Record<AnchorKey, GWord>> = {};
  best.keys.forEach((k, i) => (anchors[k] = best!.picks[i]));
  const h = best.picks.reduce((p, q) => p + q.h, 0) / best.picks.length;
  const tRow = best.picks.reduce((p, q) => p + frame.t(q.cx, q.cy), 0) / best.picks.length;
  if (h < 6 || h > Math.min(imgW, imgH) * 0.08) return null;
  return { anchors, frame, h, tRow };
}

const BIG = 100_000;
const poly = (f: Frame, s0: number, s1: number, t0: number, t1: number): Pt[] => [f.pt(s0, t0), f.pt(s1, t0), f.pt(s1, t1), f.pt(s0, t1)];

const wordBox = (w: GWord, pad: number): Pt[] => [
  [w.x0 - pad, w.y0 - pad],
  [w.x1 + pad, w.y0 - pad],
  [w.x1 + pad, w.y1 + pad],
  [w.x0 - pad, w.y1 + pad],
];

// ───────────────────────── Vùng cần che ─────────────────────────

// Hộp bao trục của từ chữ nghiêng phình ra theo chiều cao (từ dài + nghiêng 5 độ cao thêm ~10% chiều dài): trừ phần phình đó để lấy chiều cao chữ thật, nếu không các dòng dưới bị coi là "dính" nhau.
const textHeight = (w: GWord, f: Frame) => Math.min(w.h, Math.max(0.35 * w.h, (w.h - w.w * Math.abs(f.sinT)) / f.cosT));

function headerRegions(words: GWord[], hd: Header): Region[] {
  const { frame: f, h, tRow, anchors } = hd;
  const sOf = (w: GWord) => f.s(w.cx, w.cy);
  const tOf = (w: GWord) => f.t(w.cx, w.cy);
  const labelBottomT = tRow + h / 2;
  // Biên phải của ô ID (tọa độ s). Có nhãn Height thì lấy mép trái nhãn; thiếu thì lấy khoảng trống lớn nhất trên hàng giá trị (ngay dưới hàng nhãn) bên trái nhãn Age: giá trị ID nằm một bên, giá trị Height ("173cm") bên kia.
  let sBoundary: number;
  if (anchors.height) {
    sBoundary = sOf(anchors.height) - anchors.height.w / 2 - 0.6 * h;
  } else {
    const sAge = sOf(anchors.age!) - anchors.age!.w / 2;
    const row = words
      .filter((w) => tOf(w) > labelBottomT - 0.3 * h && tOf(w) < labelBottomT + 2.6 * h && sOf(w) + w.w / 2 < sAge)
      .map((w) => ({ s0: sOf(w) - w.w / 2, s1: sOf(w) + w.w / 2 }))
      .sort((a, b) => a.s0 - b.s0);
    let bestGap = 0;
    let at: number | null = null;
    let edge = row.length ? row[0].s1 : 0;
    for (let i = 1; i < row.length; i++) {
      if (row[i].s0 - edge > bestGap) {
        bestGap = row[i].s0 - edge;
        at = (row[i].s0 + edge) / 2;
      }
      edge = Math.max(edge, row[i].s1);
    }
    // Khoảng trống phải đủ rõ (>= 1.5h), nếu không thì không dám đoán biên.
    if (at === null || bestGap < 1.5 * h) throw new InBodyPiiMaskError("header_not_located");
    sBoundary = at;
  }
  const tTop = tRow - h / 2 - 0.7 * h;
  let tBottom = tRow + h / 2 + 2.6 * h;
  // Giá trị đọc được dưới nhãn (ID/Name) kéo dài hơn dự tính thì mở rộng đáy ô, nhưng chỉ xét các từ trong 3.6h dưới nhãn (tiêu đề mục kế tiếp nằm cách ~6h, không được kéo vào).
  for (const w of words) {
    const s = f.s(w.cx, w.cy);
    const t = f.t(w.cx, w.cy);
    if (s < sBoundary && t > tRow + h / 2 && t < tRow + h / 2 + 3.6 * h) tBottom = Math.max(tBottom, t + textHeight(w, f) / 2 + 0.4 * h);
  }
  const regions: Region[] = [];
  // Ô ID (và Name nếu có) nằm BÊN TRÁI nhãn Height trên cùng hàng: che từ mép trái ảnh tới sát nhãn Height. Không dựa vào việc OCR đọc được chữ "ID" (nhãn này hay bị mất vì dính đường viền ô).
  regions.push({ kind: "id_cell", poly: poly(f, -BIG, sBoundary, tTop, tBottom) });

  // Nhãn "Name"/"ID" đứng giữa hàng (kiểu phiếu khác): che từ nhãn tới nhãn kế tiếp, vẫn không đụng Height/Age/Gender/Test.
  const labelBoundaries = Object.values(anchors).map((a) => f.s(a!.cx, a!.cy) - a!.w / 2);
  for (const w of words) {
    const n = norm(w.text);
    if (!(n === "name" || n === "id") || w.conf < 40) continue;
    const s0 = f.s(w.cx, w.cy) - w.w / 2;
    if (s0 < sBoundary || Math.abs(f.t(w.cx, w.cy) - tRow) > 0.9 * h) continue;
    const next = labelBoundaries.filter((b) => b > s0 + w.w).sort((a, b) => a - b)[0];
    regions.push({ kind: "name_cell", poly: poly(f, s0 - 0.6 * h, (next ?? s0 + w.w + 8 * h) - 0.6 * h, tTop, tBottom) });
  }

  // Khối liên hệ phòng gym (không có nhãn): nằm bên phải ô Test Date/Time, cao tới đáy hàng tiêu đề. Biên trái = mép phải của cụm chữ chứa nhãn cuối cùng (gộp các từ cách nhau <= 2.5h), cộng 1.2h.
  const lastA = anchors.test ?? anchors.gender ?? anchors.age!;
  const sLast0 = f.s(lastA.cx, lastA.cy) - lastA.w / 2;
  // Bỏ các "từ" rác do nền tối/viền giấy sinh ra (rất rộng, quá cao hoặc độ tin cậy thấp): chúng từng kéo biên trái của khối gym ra tận mép ảnh.
  const plausible = (w: GWord) => w.conf >= 40 && w.h <= 2.6 * h && w.w <= 14 * h;
  const band = words
    .filter(plausible)
    .map((w) => ({ w, s0: f.s(w.cx, w.cy) - w.w / 2, s1: f.s(w.cx, w.cy) + w.w / 2, t: f.t(w.cx, w.cy) }))
    .filter((x) => x.s1 >= sLast0 && x.t <= tBottom)
    .sort((a, b) => a.s0 - b.s0);
  let edge = f.s(lastA.cx, lastA.cy) + lastA.w / 2;
  for (const x of band) {
    if (x.s0 - edge > 2.5 * h) break;
    edge = Math.max(edge, x.s1);
  }
  const gymLeft = edge + 1.2 * h;
  // Khối này có thể cao hơn hàng tiêu đề: nối thêm các dòng nằm ngay dưới (khoảng cách < 0.9h) để không sót dòng cuối.
  let gymBottom = tBottom;
  for (let i = 0; i < 20; i++) {
    const extra = words.filter(plausible).find((w) => {
      const s0 = f.s(w.cx, w.cy) - w.w / 2;
      const t0 = f.t(w.cx, w.cy) - textHeight(w, f) / 2;
      const t1 = f.t(w.cx, w.cy) + textHeight(w, f) / 2;
      return s0 >= gymLeft && t0 <= gymBottom + 0.9 * h && t1 > gymBottom;
    });
    if (!extra) break;
    gymBottom = f.t(extra.cx, extra.cy) + textHeight(extra, f) / 2 + 0.3 * h;
  }
  regions.push({ kind: "gym_block", poly: poly(f, gymLeft, BIG, -BIG, gymBottom) });
  return regions;
}

// Số điện thoại / email ở BẤT KỲ chỗ nào trên phiếu (ngoài các ô đã che theo cấu trúc).
// Dạng có nhóm: 0372 246 113, 0889.555.559, +84 90 123 4567... Mỗi nhóm sau đầu số phải >= 3 chữ số nên ngày "30.11.2026", "07. 08. 2026" hay số thập phân không khớp.
const PHONE_GROUPED = /^(?:\+?84|0)\d{1,3}(?:[ .-]\d{3,4}){2,3}$/;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z0-9.-]+/;

function phoneEmailRegions(words: GWord[], pad: number): Region[] {
  const out: Region[] = [];
  const hit = new Set<number>();
  for (let i = 0; i < words.length; i++) {
    const t = words[i].text;
    const digits = t.replace(/\D/g, "");
    if (EMAIL.test(t) || (t.includes("@") && /\.[A-Za-z]{2,}/.test(t))) {
      out.push({ kind: "email", poly: wordBox(words[i], pad) });
      hit.add(i);
      continue;
    }
    // Một từ gồm toàn chữ số (có thể lẫn dấu) mà dài >= 9 chữ số thì không phải chỉ số cơ thể nào.
    if (digits.length >= 9 && digits.length / t.length >= 0.85) {
      out.push({ kind: "phone", poly: wordBox(words[i], pad) });
      hit.add(i);
    }
  }
  // Cửa sổ 2-4 từ liền nhau trên cùng một dòng, nối bằng dấu cách.
  for (let i = 0; i < words.length; i++) {
    if (hit.has(i)) continue;
    for (let n = 2; n <= 4 && i + n <= words.length; n++) {
      const slice = words.slice(i, i + n);
      const sameLine = slice.every((w) => Math.abs(w.cy - slice[0].cy) < 0.6 * Math.max(w.h, slice[0].h));
      if (!sameLine) break;
      const joined = slice.map((w) => w.text).join(" ");
      const d = joined.replace(/\D/g, "").length;
      if (d >= 9 && d <= 13 && PHONE_GROUPED.test(joined)) {
        for (const w of slice) out.push({ kind: "phone", poly: wordBox(w, pad) });
        break;
      }
    }
  }
  return out;
}

// ───────────────────────── Mã QR ─────────────────────────

interface Cand {
  x: number;
  y: number;
  m: number;
  n: number;
}

/** Nhị phân hoá theo ngưỡng cục bộ (ảnh chụp bằng điện thoại sáng không đều): điểm tối nếu thấp hơn 90% trung bình lân cận. */
function binarize(gray: Buffer, w: number, h: number): Uint8Array {
  const W = w + 1;
  const integ = new Uint32Array(W * (h + 1));
  for (let y = 0; y < h; y++) {
    let row = 0;
    for (let x = 0; x < w; x++) {
      row += gray[y * w + x];
      integ[(y + 1) * W + x + 1] = integ[y * W + x + 1] + row;
    }
  }
  const r = Math.max(16, Math.round(w / 32));
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    const y0 = Math.max(0, y - r);
    const y1 = Math.min(h, y + r + 1);
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - r);
      const x1 = Math.min(w, x + r + 1);
      const sum = integ[y1 * W + x1] - integ[y0 * W + x1] - integ[y1 * W + x0] + integ[y0 * W + x0];
      const mean = sum / ((x1 - x0) * (y1 - y0));
      out[y * w + x] = gray[y * w + x] < mean * 0.9 ? 1 : 0;
    }
  }
  return out;
}

/**
 * Xoá các đường kẻ ô (viền bảng) khỏi BẢN SAO dùng để OCR. Hàng tiêu đề ID | Height | Age | Gender | Test Date/Time nằm trong một khung kẻ ô kín: tesseract coi khung như hình/bảng và có thể bỏ sót toàn bộ chữ bên trong (đã gặp trên phiếu tổng hợp), hoặc dính vạch đứng vào nhãn ("Height" thành "Kent").
 * Đường kẻ được tìm bằng cách bám theo các điểm tối liên tiếp (cho lệch tối đa ~7 độ nên ảnh nghiêng vẫn bắt được): dọc đủ dài (~chiều cao 2 dòng chữ) hoặc ngang rất dài. Chữ thường không đủ dài liền mạch nên không bị xoá. Ảnh đầu ra gửi đi KHÔNG bị xoá đường kẻ: chỉ bản OCR.
 */
function eraseRuledLines(gray: Buffer, w: number, h: number): Buffer {
  const bin = binarize(gray, w, h);
  const long = Math.max(w, h);
  const erase = new Uint8Array(w * h);
  const trace = (horizontal: boolean, minLen: number) => {
    const A = horizontal ? w : h;
    const B = horizontal ? h : w;
    const idx = (a: number, b: number) => (horizontal ? b * w + a : a * w + b);
    for (let b = 0; b < B; b++)
      for (let a = 0; a < A; a++) {
        if (!bin[idx(a, b)] || (a > 0 && bin[idx(a - 1, b)])) continue;
        let ca = a;
        let cb = b;
        let len = 0;
        while (ca < A && bin[idx(ca, cb)]) {
          len++;
          if (ca + 1 >= A) break;
          if (bin[idx(ca + 1, cb)]) ca++;
          else if (cb > 0 && bin[idx(ca + 1, cb - 1)]) {
            ca++;
            cb--;
          } else if (cb + 1 < B && bin[idx(ca + 1, cb + 1)]) {
            ca++;
            cb++;
          } else break;
        }
        if (len < minLen || Math.abs(cb - b) > 0.12 * len) continue;
        // Đánh dấu lại đường đi (theo cùng quy tắc bám) cùng 2 điểm ảnh mỗi bên cho bề dày nét.
        let pa = a;
        let pb = b;
        for (let i = 0; i < len; i++) {
          for (let d = -2; d <= 2; d++) {
            const bb = pb + d;
            if (bb >= 0 && bb < B && bin[idx(pa, bb)]) erase[idx(pa, bb)] = 1;
          }
          if (bin[idx(pa + 1, pb)]) pa++;
          else if (pb > 0 && bin[idx(pa + 1, pb - 1)]) {
            pa++;
            pb--;
          } else if (pb + 1 < B && bin[idx(pa + 1, pb + 1)]) {
            pa++;
            pb++;
          } else break;
        }
      }
  };
  trace(false, Math.round(0.019 * long));
  trace(true, Math.round(0.07 * long));
  const out = Buffer.from(gray);
  for (let i = 0; i < out.length; i++) if (erase[i]) out[i] = 255;
  return out;
}

const ratioOk = (runs: number[]): number | null => {
  const total = runs[0] + runs[1] + runs[2] + runs[3] + runs[4];
  const m = total / 7;
  if (m < 2) return null;
  const tol = m * 0.6;
  if (Math.abs(runs[0] - m) > tol || Math.abs(runs[1] - m) > tol || Math.abs(runs[3] - m) > tol || Math.abs(runs[4] - m) > tol) return null;
  if (Math.abs(runs[2] - 3 * m) > 1.3 * m) return null;
  return m;
};

/** Đo 5 đoạn tối-sáng-tối-sáng-tối theo một hướng, đi ra từ điểm (x,y) nằm trong đoạn tối giữa. */
function crossRuns(bin: Uint8Array, w: number, h: number, x: number, y: number, dx: number, dy: number): number[] | null {
  const at = (i: number) => {
    const px = x + dx * i;
    const py = y + dy * i;
    return px < 0 || py < 0 || px >= w || py >= h ? -1 : bin[py * w + px];
  };
  // Gom run theo từng hướng đi ra từ điểm xuất phát: [nửa đoạn tối giữa, sáng, tối ngoài].
  const collect = (dir: 1 | -1): number[] | null => {
    const lens: number[] = [];
    let i = 0;
    let cur = bin[y * w + x];
    let n = 0;
    for (; Math.abs(i) < 600; i++) {
      const v = at(i * dir);
      if (v === -1) return null;
      if (v === cur) n++;
      else {
        lens.push(n);
        cur = v;
        n = 1;
        if (lens.length === 3) break;
      }
    }
    return lens.length === 3 ? lens : null;
  };
  const a = collect(1);
  const b = collect(-1);
  if (!a || !b) return null;
  // a[0] + b[0] đều đếm điểm xuất phát (cùng đoạn tối giữa): trừ trùng 1.
  const centre = a[0] + b[0] - 1;
  return [b[2], b[1], centre, a[1], a[2]];
}

function findFinderCandidates(bin: Uint8Array, w: number, h: number): Cand[] {
  const raw: Cand[] = [];
  const step = 2;
  for (let y = 0; y < h; y += step) {
    // Mã hoá run-length của hàng y.
    const starts: number[] = [];
    const lens: number[] = [];
    const vals: number[] = [];
    let x = 0;
    while (x < w) {
      const v = bin[y * w + x];
      let e = x + 1;
      while (e < w && bin[y * w + e] === v) e++;
      starts.push(x);
      lens.push(e - x);
      vals.push(v);
      x = e;
    }
    for (let i = 0; i + 4 < lens.length; i++) {
      if (vals[i] !== 1) continue;
      const runs = [lens[i], lens[i + 1], lens[i + 2], lens[i + 3], lens[i + 4]];
      const m = ratioOk(runs);
      if (m === null) continue;
      const cx = Math.round(starts[i + 2] + lens[i + 2] / 2);
      // Kiểm theo chiều dọc tại cột tâm: phải cũng 1:1:3:1:1.
      const v = crossRuns(bin, w, h, cx, y, 0, 1);
      if (!v) continue;
      const mv = ratioOk(v);
      if (mv === null || Math.abs(mv - m) > m * 0.5) continue;
      // Tâm dọc: điểm giữa của đoạn tối giữa theo chiều dọc.
      let top = y;
      while (top > 0 && bin[(top - 1) * w + cx] === 1) top--;
      let bot = y;
      while (bot < h - 1 && bin[(bot + 1) * w + cx] === 1) bot++;
      raw.push({ x: cx, y: (top + bot) / 2, m: (m + mv) / 2, n: 1 });
    }
  }
  // Gom cụm các ứng viên gần nhau.
  const clusters: Cand[] = [];
  for (const c of raw) {
    const hit = clusters.find((k) => Math.hypot(k.x - c.x, k.y - c.y) < Math.max(k.m, c.m) * 2);
    if (hit) {
      hit.x = (hit.x * hit.n + c.x) / (hit.n + 1);
      hit.y = (hit.y * hit.n + c.y) / (hit.n + 1);
      hit.m = (hit.m * hit.n + c.m) / (hit.n + 1);
      hit.n++;
    } else clusters.push({ ...c });
  }
  return clusters.filter((k) => k.n >= 3);
}

/** Tìm các bộ ba finder pattern tạo thành góc vuông cân (đặc trưng của mã QR) và trả đa giác bao quanh mã (kèm vùng yên tĩnh). */
function findQrRegions(bin: Uint8Array, w: number, h: number): Region[] {
  const cs = findFinderCandidates(bin, w, h);
  const found: { poly: Pt[]; size: number }[] = [];
  for (const A of cs)
    for (const B of cs)
      for (const C of cs) {
        if (B === A || C === A || B === C || B.x > C.x) continue; // B<C tránh trùng hoán vị
        const ab = [B.x - A.x, B.y - A.y];
        const ac = [C.x - A.x, C.y - A.y];
        const lab = Math.hypot(ab[0], ab[1]);
        const lac = Math.hypot(ac[0], ac[1]);
        const m = (A.m + B.m + C.m) / 3;
        if (lab < 8 * m || lac < 8 * m || lab > 150 * m || lac > 150 * m) continue;
        if (Math.max(A.m, B.m, C.m) / Math.min(A.m, B.m, C.m) > 1.5) continue;
        if (Math.max(lab, lac) / Math.min(lab, lac) > 1.2) continue;
        const cos = (ab[0] * ac[0] + ab[1] * ac[1]) / (lab * lac);
        if (Math.abs(cos) > 0.2) continue; // lệch góc vuông quá ~11 độ
        const e1: Pt = [ab[0] / lab, ab[1] / lab];
        const e2: Pt = [ac[0] / lac, ac[1] / lac];
        // Tâm finder cách mép ngoài 3.5 module; nới thêm 1.5 module cho vùng yên tĩnh + sai số.
        const k = 5 * m;
        const D: Pt = [B.x + C.x - A.x, B.y + C.y - A.y];
        const P: Pt[] = [
          [A.x - (e1[0] + e2[0]) * k, A.y - (e1[1] + e2[1]) * k],
          [B.x + (e1[0] - e2[0]) * k, B.y + (e1[1] - e2[1]) * k],
          [D[0] + (e1[0] + e2[0]) * k, D[1] + (e1[1] + e2[1]) * k],
          [C.x + (-e1[0] + e2[0]) * k, C.y + (-e1[1] + e2[1]) * k],
        ];
        found.push({ poly: P, size: lab * lac });
      }
  // Giữ bộ ba lớn nhất cho mỗi mã (nhiều bộ ba có thể trùng nhau trên cùng một mã).
  found.sort((a, b) => b.size - a.size);
  const kept: Pt[][] = [];
  for (const f of found) {
    const cxy: Pt = [f.poly.reduce((p, q) => p + q[0], 0) / 4, f.poly.reduce((p, q) => p + q[1], 0) / 4];
    if (kept.some((k) => pointInPoly(cxy, k))) continue;
    kept.push(f.poly);
  }
  return kept.map((p) => ({ kind: "qr", poly: p }));
}

function pointInPoly(p: Pt, poly: Pt[]): boolean {
  // Đa giác lồi: điểm nằm cùng phía với mọi cạnh.
  let sign = 0;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    const cr = (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);
    if (cr === 0) continue;
    const sg = cr > 0 ? 1 : -1;
    if (sign === 0) sign = sg;
    else if (sg !== sign) return false;
  }
  return true;
}

// ───────────────────────── Kiểm tra an toàn + vẽ ─────────────────────────

const DECIMAL_METRIC = /^\d{1,4}[.,]\d{1,2}$/;

/**
 * Chốt chặn cuối: vùng che KHÔNG được đè lên nhãn Height/Age/Gender/Test hay một số thập phân (cân nặng, SMM, mỡ... đều có dạng này). Nếu có, logic định vị đang sai: thà từ chối còn hơn gửi ảnh mất chỉ số hoặc ảnh chưa che đủ.
 */
function assertMaskIsSafe(words: GWord[], regions: Region[], hd: Header): void {
  const protectedWords: GWord[] = [
    ...(Object.values(hd.anchors) as GWord[]),
    ...words.filter((w) => w.conf >= 50 && DECIMAL_METRIC.test(w.text)),
  ];
  for (const w of protectedWords)
    for (const r of regions) if (pointInPoly([w.cx, w.cy], r.poly)) throw new InBodyPiiMaskError("mask_unsafe");
}

async function paint(img: WorkImage, regions: Region[]): Promise<Buffer> {
  const polys = regions
    .map((r) => `<polygon points="${r.poly.map((p) => `${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(" ")}" fill="#000" fill-opacity="1" stroke="#000" stroke-width="2" stroke-linejoin="miter"/>`)
    .join("");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${img.width}" height="${img.height}" viewBox="0 0 ${img.width} ${img.height}">${polys}</svg>`;
  // Không gọi withMetadata(): sharp bỏ EXIF/ICC/GPS khỏi đầu ra. Luôn xuất JPEG, nên media type khai báo (image/jpeg) khớp đúng byte thật.
  return sharp(img.png)
    .composite([{ input: Buffer.from(svg), top: 0, left: 0 }])
    .jpeg({ quality: 92, chromaSubsampling: "4:4:4" })
    .toBuffer();
}

// ───────────────────────── API: che ảnh ─────────────────────────

export interface MaskOptions {
  /** Chỉ để test ép lỗi hết giờ; không có cách nào tắt việc che. */
  timeoutMs?: number;
}

export interface MaskedImage {
  buffer: Buffer;
  mediaType: "image/jpeg";
  /** Số vùng đã che theo loại (không chứa nội dung OCR). */
  regionCounts: Record<string, number>;
  durationMs: number;
}

const ROTATIONS: Array<0 | 90 | 180 | 270> = [0, 90, 180, 270];

interface Analysis {
  img: WorkImage;
  words: GWord[];
  header: Header;
}

async function ocrWords(img: WorkImage, psm: PSM, timeoutMs: number, job?: (j: OcrJob) => void): Promise<GWord[]> {
  // OCR trên bản đã xoá đường kẻ ô (cùng kích thước nên toạ độ từ vẫn khớp với ảnh đầu ra).
  const gray = await sharp(img.png).greyscale().raw().toBuffer();
  const erased = await sharp(eraseRuledLines(gray, img.width, img.height), { raw: { width: img.width, height: img.height, channels: 1 } })
    .png({ compressionLevel: 1 })
    .toBuffer();
  const j = runOcr(erased, psm, timeoutMs);
  job?.(j);
  try {
    return (await j.promise).map(geo);
  } catch (e) {
    if (e instanceof OcrTimeout) throw new InBodyPiiMaskError("ocr_timeout");
    throw new InBodyPiiMaskError("ocr_failed");
  }
}

/** Thử hướng thẳng trước; không thấy hàng tiêu đề thì thử xoay 90/270/180 song song (phiếu chụp ngang hoặc ngược). Mọi lượt đều phải chạy xong thì mới kết luận "không định vị được". */
async function analyse(base: WorkImage, timeoutMs: number): Promise<Analysis> {
  const tryRot = async (deg: 0 | 90 | 180 | 270, jobs?: OcrJob[]): Promise<Analysis | null> => {
    const img = await rotateWork(base, deg);
    const words = await ocrWords(img, Tesseract.PSM.SPARSE_TEXT, timeoutMs, (j) => jobs?.push(j));
    const header = locateHeader(words, img.width, img.height);
    return header ? { img, words, header } : null;
  };
  const upright = await tryRot(0);
  if (upright) return upright;
  const jobs: OcrJob[] = [];
  const results = await Promise.allSettled(ROTATIONS.slice(1).map((d) => tryRot(d, jobs)));
  const ok = results.find((r) => r.status === "fulfilled" && r.value);
  if (ok && ok.status === "fulfilled" && ok.value) return ok.value;
  const failed = results.find((r) => r.status === "rejected");
  if (failed && failed.status === "rejected") throw failed.reason;
  throw new InBodyPiiMaskError("header_not_located");
}

const QR_HINT = (words: GWord[]) =>
  words.some((w) => {
    const n = norm(w.text);
    return n === "qr" || (n.length >= 10 && editDistance(n, "interpretation") <= 2);
  });

export async function maskInBodyPii(input: Buffer, opts: MaskOptions = {}): Promise<MaskedImage> {
  const started = Date.now();
  const timeoutMs = opts.timeoutMs ?? OCR_TIMEOUT_MS;
  let base: WorkImage;
  try {
    base = await prepareWorkImage(input);
  } catch {
    throw new InBodyPiiMaskError("image_unreadable");
  }
  try {
    const { img, words, header } = await analyse(base, timeoutMs);
    const regions: Region[] = [...headerRegions(words, header), ...phoneEmailRegions(words, header.h * 0.35)];

    const gray = await sharp(img.png).greyscale().raw().toBuffer();
    const qr = findQrRegions(binarize(gray, img.width, img.height), img.width, img.height);
    // Có chữ "QR" trên phiếu mà không tìm được mã: chưa chắc mã đã bị che, nên từ chối (chọn an toàn). Không có chữ QR và không thấy mã thì coi như phiếu không in mã.
    if (qr.length === 0 && QR_HINT(words)) throw new InBodyPiiMaskError("qr_not_located");
    regions.push(...qr);

    assertMaskIsSafe(words, regions, header);
    const buffer = await paint(img, regions);
    const regionCounts: Record<string, number> = {};
    for (const r of regions) regionCounts[r.kind] = (regionCounts[r.kind] ?? 0) + 1;
    const durationMs = Date.now() - started;
    logger.info({ regionCounts, durationMs }, "InBody PII mask applied");
    return { buffer, mediaType: "image/jpeg", regionCounts, durationMs };
  } catch (err) {
    const reason = err instanceof InBodyPiiMaskError ? err.reason : "ocr_failed";
    logger.warn({ reason, durationMs: Date.now() - started }, "InBody PII mask failed closed");
    if (err instanceof InBodyPiiMaskError) throw err;
    throw new InBodyPiiMaskError("ocr_failed");
  }
}

// ───────────────────────── API: phát hiện phiếu InBody ─────────────────────────

// Cụm từ đặc trưng của phiếu InBody (đã bỏ dấu cách/ký tự lạ để OCR tách chữ sai vẫn khớp). Cụm dài = 2 điểm, cụm ngắn = 1 điểm; đủ 2 điểm thì coi là phiếu (nghiêng về "có" khi gần ngưỡng).
const STRONG_TERMS = [
  "bodycompositionanalysis",
  "musclefatanalysis",
  "segmentalleananalysis",
  "segmentalfatanalysis",
  "skeletalmusclemass",
  "visceralfatlevel",
  "basalmetabolicrate",
  "researchparameters",
  "calorieexpenditure",
  "resultsinterpretationqrcode",
];
const WEAK_TERMS = ["inbody", "impedance", "totalbodywater", "bodyfatmass", "obesityanalysis", "waisthipratio", "percentbodyfat", "bodymassindex", "leanmassevaluation", "fatfreemass"];

/** Khoảng cách chỉnh sửa nhỏ nhất giữa `term` và một đoạn con bất kỳ của `text` (Sellers). */
function bestSubstringDistance(term: string, text: string): number {
  let prev = new Array(term.length + 1).fill(0).map((_, i) => i);
  let best = term.length;
  for (let j = 1; j <= text.length; j++) {
    const cur = [0];
    for (let i = 1; i <= term.length; i++)
      cur[i] = Math.min(prev[i] + 1, cur[i - 1] + 1, prev[i - 1] + (term[i - 1] === text[j - 1] ? 0 : 1));
    if (cur[term.length] < best) best = cur[term.length];
    prev = cur;
  }
  return best;
}

export function inBodyTermScore(words: Array<{ text: string }>): number {
  const text = norm(words.map((w) => w.text).join(" "));
  if (!text) return 0;
  const hit = (term: string) => bestSubstringDistance(term, text) <= (term.length >= 10 ? Math.floor(term.length / 7) : term.length >= 6 ? 1 : 0);
  let score = 0;
  for (const t of STRONG_TERMS) if (hit(t)) score += 2;
  for (const t of WEAK_TERMS) if (hit(t)) score += 1;
  return score;
}

// Phát hiện chỉ cần đọc được các tiêu đề mục, không cần chính xác từng chữ số: ảnh nhỏ hơn thì OCR nhanh hơn.
const DETECT_LONG_SIDE = 1500;
// Ngắn hơn ngưỡng của luồng che: bên gọi (ai-service) đang chờ trong lúc người dùng gửi tin chat; quá ngưỡng này thì trả 5xx để họ chặn ảnh thay vì giữ worker OCR lâu.
const DETECT_TIMEOUT_MS = 25_000;

export async function detectInBodySheet(input: Buffer, opts: MaskOptions = {}): Promise<{ isInBodySheet: boolean; durationMs: number }> {
  const started = Date.now();
  const timeoutMs = opts.timeoutMs ?? DETECT_TIMEOUT_MS;
  const base = await prepareWorkImage(input, DETECT_LONG_SIDE); // InBodyImageError (4xx) nếu không giải mã được
  const jobs: OcrJob[] = [];
  try {
    // Bốn hướng chạy song song: ảnh chụp xoay 90/180 độ vẫn nhận ra, và độ trễ gần bằng một lượt OCR.
    const tasks = ROTATIONS.map(async (deg) => {
      const img = await rotateWork(base, deg);
      const j = runOcr(img.png, Tesseract.PSM.AUTO, timeoutMs);
      jobs.push(j);
      const words = await j.promise;
      return inBodyTermScore(words) >= 2;
    });
    const verdict = await new Promise<boolean>((resolve, reject) => {
      let pending = tasks.length;
      let firstError: unknown;
      for (const t of tasks)
        t.then(
          (positive) => {
            if (positive) resolve(true);
            else if (--pending === 0) {
              if (firstError) reject(firstError);
              else resolve(false);
            }
          },
          (e) => {
            firstError ??= e;
            if (--pending === 0) reject(firstError);
          },
        );
    });
    logger.info({ isInBodySheet: verdict, durationMs: Date.now() - started }, "InBody sheet detection done");
    return { isInBodySheet: verdict, durationMs: Date.now() - started };
  } catch (e) {
    const reason = e instanceof OcrTimeout ? "ocr_timeout" : "ocr_failed";
    logger.warn({ reason, durationMs: Date.now() - started }, "InBody sheet detection failed");
    throw new InBodyOcrUnavailableError(reason);
  } finally {
    for (const j of jobs) j.cancel();
  }
}

/** Điểm chèn cho unit test/chẩn đoán, không dùng ở code production. */
export const __testing = { setLangPath: (p: string) => (langPath = p), getLangPath: () => langPath, prepareWorkImage, rotateWork, analyse, headerRegions, phoneEmailRegions, geo, findQrRegions, binarize, pointInPoly, locateHeader };
