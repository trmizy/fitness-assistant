/* Lucian UX/UI Prompt #432 · MIT License (c) 2026 Seokwoooo · https://lucianlabs.dev/uxui-prompt/#432 */
import { useEffect, useRef, useState, type ChangeEvent, type DragEvent, type KeyboardEvent } from "react";
import "./FileDropzone432.css";

export type FileDropzoneStatus = "idle" | "uploading" | "done" | "error";

export interface FileDropzoneTexts {
  /** Idle headline. */
  title: string;
  /** Headline while a file is dragged over the zone. */
  dragTitle: string;
  /** Text before the browse button ("hoặc"). */
  or: string;
  /** Browse button label ("chọn tệp"). */
  browse: string;
  /** Limit / format line shown after the browse button, e.g. "JPG, PNG · tối đa 10 MB". */
  hint: string;
  /** Accessible name of the zone (role=button). */
  ariaLabel: string;
  uploading: string;
  done: string;
  /** Short red label beside the file name in the error state (the full sentence is `errorText`). */
  errorShort: string;
  /** Used when the size check fails and the parent gave no `validate`. */
  tooBig: (maxBytes: number) => string;
  /** Used when the type check fails and the parent gave no `validate`. */
  badType: string;
}

export const DEFAULT_DROPZONE_TEXTS: FileDropzoneTexts = {
  title: "Kéo thả tệp vào đây",
  dragTitle: "Thả để tải lên",
  or: "hoặc",
  browse: "chọn tệp",
  hint: "",
  ariaLabel: "Tải tệp lên",
  uploading: "Đang tải lên",
  done: "Đã tải lên",
  errorShort: "Không tải được",
  tooBig: (max) => `Tệp vượt quá ${formatMb(max)}. Hãy chọn tệp nhỏ hơn.`,
  badType: "Định dạng tệp không được hỗ trợ.",
};

export interface FileDropzone432Props {
  /** Passed to the hidden input; also used for the built-in type check unless `validate` is given. */
  accept?: string;
  /** Built-in size check (unless `validate` is given). */
  maxSizeBytes?: number;
  /** Replaces the built-in size/type check: return a message to reject the file, null to accept. */
  validate?: (file: File) => string | null;
  disabled?: boolean;
  /** Controlled by the parent. The component never fakes an upload. */
  status?: FileDropzoneStatus;
  /** 0–1. If undefined while uploading, an indeterminate fill (capped below 100%) is shown. */
  progress?: number;
  /** Override the displayed file name / size (defaults to the file just picked). */
  fileName?: string;
  fileSize?: number;
  /** Full error sentence, shown under the zone and announced. */
  errorText?: string;
  /** Called with the accepted file: the parent performs the real work. */
  onFile: (file: File) => void;
  /** Called when the built-in/`validate` check rejects a file (the zone itself already shows the error). */
  onReject?: (file: File, reason: string) => void;
  /** If set, the done/error state fades out after this many ms (use where the page shows its own result). */
  autoResetMs?: number;
  texts?: Partial<FileDropzoneTexts>;
  className?: string;
}

const RING = 289; // circumference used by the original stroke-dasharray
const COLORS: Record<string, string> = {
  pdf: "#E5484D",
  png: "#8E4EC6",
  jpg: "#0090FF",
  jpeg: "#0090FF",
  doc: "#2B63D9",
  docx: "#2B63D9",
  zip: "#C27A12",
};
const INDETERMINATE_CAP = 0.92;
const UPLOADING_CAP = 0.96;
const REJECT_FILL = 0.18;

function formatMb(bytes: number) {
  const mb = bytes / 1024 / 1024;
  return `${Number.isInteger(mb) ? mb : mb.toFixed(1)} MB`;
}

function formatSize(b: number) {
  return b < 1048576 ? `${Math.max(1, Math.round(b / 1024))}KB` : `${(b / 1048576).toFixed(1)}MB`;
}

function extOf(name: string) {
  return (/\.([a-z0-9]+)$/i.exec(name)?.[1] ?? "file").toLowerCase();
}

function matchesAccept(file: File, accept: string) {
  const tokens = accept
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (!tokens.length) return true;
  const name = file.name.toLowerCase();
  const type = (file.type || "").toLowerCase();
  return tokens.some((t) => (t.startsWith(".") ? name.endsWith(t) : t.endsWith("/*") ? type.startsWith(t.slice(0, -1)) : type === t));
}

const ease = (k: number) => (k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2);
const clamp01 = (n: number) => Math.max(0, Math.min(1, n));
const prefersReducedMotion = () => typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

interface Picked {
  id: number;
  name: string;
  size: number;
  ext: string;
}

export function FileDropzone432({
  accept,
  maxSizeBytes,
  validate,
  disabled = false,
  status = "idle",
  progress,
  fileName,
  fileSize,
  errorText,
  onFile,
  onReject,
  autoResetMs,
  texts,
  className,
}: FileDropzone432Props) {
  const t: FileDropzoneTexts = { ...DEFAULT_DROPZONE_TEXTS, ...texts };
  const rootRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const ringRef = useRef<SVGCircleElement>(null);
  const depth = useRef(0);
  const counter = useRef(0);
  const anim = useRef({ id: -1, shown: 0, t0: 0 });

  const [drag, setDrag] = useState(false);
  const [picked, setPicked] = useState<Picked | null>(null);
  const [rejection, setRejection] = useState<string | null>(null);
  const [fading, setFading] = useState(false);
  const [dismissedId, setDismissedId] = useState(-1);

  const st: FileDropzoneStatus = rejection ? "error" : status;
  const isUp = picked !== null && picked.id !== dismissedId && st !== "idle";
  const busy = status === "uploading";
  const message = rejection ?? errorText ?? "";
  const shownName = fileName ?? picked?.name ?? "";
  const shownSize = fileSize ?? picked?.size ?? 0;

  // Parent reset (status back to idle) clears the last file.
  useEffect(() => {
    if (status === "idle") setPicked((p) => (rejection ? p : null));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status]);

  // Ring: driven imperatively (rAF), cancelled on unmount / when inputs change. Never reaches 100% before status === "done".
  useEffect(() => {
    const ring = ringRef.current;
    if (!ring) return;
    const a = anim.current;
    const reduce = prefersReducedMotion();
    const paint = () => {
      ring.style.strokeDashoffset = (RING * (1 - a.shown)).toFixed(1);
    };
    if (!isUp || !picked) {
      a.id = -1;
      a.shown = 0;
      paint();
      return;
    }
    if (a.id !== picked.id) {
      a.id = picked.id;
      a.shown = 0;
      a.t0 = performance.now() + (reduce ? 0 : 450); // let the document land first
      paint();
    }
    let raf = 0;
    const step = (now: number) => {
      let more = true;
      if (rejection) {
        const k = clamp01((now - a.t0) / (reduce ? 300 : 1500));
        a.shown = Math.max(a.shown, ease(k) * REJECT_FILL);
        more = k < 1;
      } else if (st === "uploading") {
        if (progress === undefined) {
          const k = clamp01((now - a.t0) / (reduce ? 2500 : 6000));
          a.shown = Math.max(a.shown, ease(k) * INDETERMINATE_CAP);
        } else if (now >= a.t0) {
          const target = Math.min(clamp01(progress), UPLOADING_CAP);
          a.shown = target > a.shown ? a.shown + (target - a.shown) * (reduce ? 1 : 0.18) : a.shown;
          if (target - a.shown < 0.002) a.shown = Math.max(a.shown, target);
        }
      } else if (st === "done") {
        a.shown += (1 - a.shown) * (reduce ? 1 : 0.25);
        if (1 - a.shown < 0.002) {
          a.shown = 1;
          more = false;
        }
      } else {
        // parent-reported error: stall visibly (like the original over-size case) but never complete
        const target = Math.max(a.shown, REJECT_FILL);
        a.shown += (target - a.shown) * (reduce ? 1 : 0.2);
        more = target - a.shown > 0.002;
      }
      paint();
      if (more) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [isUp, st, progress, picked, rejection]);

  // Optional fade back to idle where the page shows its own result afterwards.
  useEffect(() => {
    if (!isUp || autoResetMs === undefined || (st !== "done" && st !== "error") || !picked) return;
    const id = picked.id;
    let inner: ReturnType<typeof setTimeout> | undefined;
    const outer = setTimeout(
      () => {
        setFading(true);
        inner = setTimeout(() => {
          setFading(false);
          setDismissedId(id);
        }, 350);
      },
      prefersReducedMotion() ? Math.min(autoResetMs, 900) : autoResetMs,
    );
    return () => {
      clearTimeout(outer);
      if (inner) clearTimeout(inner);
    };
  }, [isUp, st, autoResetMs, picked]);

  const check = (file: File): string | null => {
    if (validate) return validate(file);
    if (accept && !matchesAccept(file, accept)) return t.badType;
    if (maxSizeBytes !== undefined && file.size > maxSizeBytes) return t.tooBig(maxSizeBytes);
    return null;
  };

  const handleFile = (file: File | undefined) => {
    if (!file || disabled || busy) return;
    const id = ++counter.current;
    setPicked({ id, name: file.name, size: file.size, ext: extOf(file.name) });
    setFading(false);
    const problem = check(file);
    setRejection(problem);
    if (problem) {
      onReject?.(file, problem);
      return;
    }
    onFile(file);
  };

  const openPicker = () => {
    if (!disabled && !busy) inputRef.current?.click();
  };

  const onDragEnter = (e: DragEvent) => {
    e.preventDefault();
    depth.current++;
    if (!busy && !disabled) setDrag(true);
  };
  const onDragOver = (e: DragEvent) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = disabled || busy ? "none" : "copy";
  };
  const onDragLeave = () => {
    depth.current = Math.max(0, depth.current - 1);
    if (!depth.current) setDrag(false);
  };
  const onDrop = (e: DragEvent) => {
    e.preventDefault();
    depth.current = 0;
    setDrag(false);
    if (e.dataTransfer.files.length) handleFile(e.dataTransfer.files[0]);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if ((e.key === "Enter" || e.key === " ") && e.target === e.currentTarget) {
      e.preventDefault();
      openPicker();
    }
  };
  const onChange = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    handleFile(file);
  };

  let sub = "";
  if (st === "uploading") sub = progress === undefined ? t.uploading : `${Math.round(Math.min(clamp01(progress), 0.99) * 100)}%`;
  else if (st === "done") sub = formatSize(shownSize);
  else if (st === "error") sub = t.errorShort;

  let live = "";
  if (isUp || (st === "error" && message)) {
    if (st === "done") live = `${shownName} — ${t.done}`;
    else if (st === "error") live = message || t.errorShort;
  }

  const cls = [
    "lx-drop",
    drag && "is-drag",
    isUp && "is-up",
    isUp && st === "done" && "is-done",
    isUp && st === "error" && "is-err",
    fading && "is-out",
    disabled && "is-disabled",
    className,
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div ref={rootRef} className={cls}>
      <div
        className="lx-drop-dz"
        role="button"
        tabIndex={disabled ? -1 : 0}
        aria-label={t.ariaLabel}
        aria-disabled={disabled || undefined}
        aria-busy={busy || undefined}
        onClick={(e) => {
          if (e.target !== inputRef.current) openPicker();
        }}
        onKeyDown={onKeyDown}
        onDragEnter={onDragEnter}
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
      >
        <div className="lx-drop-idle">
          <span className="lx-drop-ar" aria-hidden="true">
            <svg viewBox="0 0 24 24">
              <path d="M12 16V5M7 9.5 12 4.5l5 5" />
              <path d="M5 15v2.5A2.5 2.5 0 0 0 7.5 20h9a2.5 2.5 0 0 0 2.5-2.5V15" />
            </svg>
          </span>
          <b>{t.title}</b>
          <b aria-hidden="true">{t.dragTitle}</b>
          <small>
            {t.or}{" "}
            <button type="button" className="lx-drop-br" tabIndex={-1}>
              {t.browse}
            </button>
            {t.hint ? ` · ${t.hint}` : ""}
          </small>
        </div>
        <div className="lx-drop-up" aria-hidden="true" key={picked?.id ?? 0}>
          <div className="lx-drop-st">
            <svg className="lx-drop-ring" viewBox="0 0 100 100">
              <circle className="tk" cx="50" cy="50" r="46" />
              <circle className="pg" cx="50" cy="50" r="46" ref={ringRef} />
            </svg>
            <svg className="lx-drop-doc" viewBox="0 0 50 62">
              <path className="pp" d="M6 1h26l15 15v39a6 6 0 0 1-6 6H6a6 6 0 0 1-6-6V7a6 6 0 0 1 6-6z" />
              <path className="fd" d="M32 1v10a5 5 0 0 0 5 5h10z" />
              <rect className="ln" x="9" y="22" width="24" height="3" rx="1.5" />
              <rect className="ln" x="9" y="29" width="30" height="3" rx="1.5" />
              <rect className="tg" x="-4" y="40" width="28" height="14" rx="3.5" style={{ ["--c" as string]: COLORS[picked?.ext ?? ""] ?? "#6B7280" }} />
              <text x="10" y="50" textAnchor="middle">
                {(picked?.ext ?? "file").slice(0, 4).toUpperCase()}
              </text>
            </svg>
            <span className="lx-drop-ok">
              <svg viewBox="0 0 24 24">
                <path d="m5 12.5 4.5 4.5L19 7.5" />
              </svg>
            </span>
          </div>
          <p className="lx-drop-nm">
            {shownName} <small>· {sub}</small>
          </p>
        </div>
        <input ref={inputRef} className="lx-drop-file" type="file" tabIndex={-1} aria-hidden="true" accept={accept} disabled={disabled} onChange={onChange} />
      </div>
      {st === "error" && message && (
        <p className="lx-drop-err" aria-hidden="true">
          {message}
        </p>
      )}
      <p className="lx-drop-live" role="status">
        {live}
      </p>
    </div>
  );
}
