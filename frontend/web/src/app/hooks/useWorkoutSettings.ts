import { useCallback, useEffect, useState } from "react";

/**
 * Settings Center → Workout (docs/features/PRODUCT_COMPLETENESS_IMPACT_ANALYSIS.md
 * §14/§15). Cố ý chỉ dùng localStorage, cùng ngoại lệ có lý do như theme/ngôn ngữ trong
 * SettingsContext.tsx: đây là các nút bật/tắt giao diện lúc tập (không phải dữ liệu miền), và
 * đưa chúng qua vòng profile sẽ phải sửa state phiên tập của WorkoutLogPage.tsx (8900+ dòng),
 * quá xa so với việc cần làm để nút có tác dụng thật. Mỗi key ở đây điều khiển hành vi THẬT
 * được render trong WorkoutLogPage.tsx — không có gì chỉ để trang trí (theo spec §9: "mọi nút
 * hiển thị phải đổi hành vi thật"). Lưu theo trình duyệt, không theo tài khoản.
 */

export type WorkoutSettings = {
  // Ẩn thanh trượt RPE/RIR + phần giải thích khi đang ghi set.
  // Được nối ở khối RPE/RIR trong chi tiết set của WorkoutLogPage.tsx.
  showRpeRir: boolean;
  // Dùng khi set/bài tập không có thời gian nghỉ theo chương trình.
  defaultRestSeconds: number;
  // Điều khiển tích hợp Screen Wake Lock có sẵn trong lúc đồng hồ chạy.
  keepScreenAwake: boolean;
  // Phản hồi chỉ ở trình duyệt khi đồng hồ nghỉ về 0.
  restTimerSound: boolean;
  restTimerVibration: boolean;
  // Bật/tắt việc điền sẵn set đang tập dựa trên kết quả lần trước/tiến trình.
  smartPrefill: boolean;
};

const STORAGE_KEY = "fitness-assistant.workoutSettings.v1";

const DEFAULTS: WorkoutSettings = {
  showRpeRir: true,
  defaultRestSeconds: 90,
  keepScreenAwake: true,
  restTimerSound: true,
  restTimerVibration: true,
  smartPrefill: true,
};

export function normalizeRestSeconds(value: unknown): number {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return DEFAULTS.defaultRestSeconds;
  return Math.min(300, Math.max(15, Math.round(numeric / 15) * 15));
}

function readStored(): WorkoutSettings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULTS;
    const parsed = JSON.parse(raw);
    return {
      ...DEFAULTS,
      ...parsed,
      defaultRestSeconds: normalizeRestSeconds(parsed?.defaultRestSeconds),
      keepScreenAwake:
        typeof parsed?.keepScreenAwake === "boolean"
          ? parsed.keepScreenAwake
          : DEFAULTS.keepScreenAwake,
      restTimerSound:
        typeof parsed?.restTimerSound === "boolean"
          ? parsed.restTimerSound
          : DEFAULTS.restTimerSound,
      restTimerVibration:
        typeof parsed?.restTimerVibration === "boolean"
          ? parsed.restTimerVibration
          : DEFAULTS.restTimerVibration,
      smartPrefill:
        typeof parsed?.smartPrefill === "boolean"
          ? parsed.smartPrefill
          : DEFAULTS.smartPrefill,
    };
  } catch {
    return DEFAULTS;
  }
}

export function playRestTimerFeedback(settings: {
  restTimerSound: boolean;
  restTimerVibration: boolean;
}) {
  if (settings.restTimerVibration && typeof navigator !== "undefined") {
    try {
      navigator.vibrate?.([120, 70, 120]);
    } catch {
      // Rung chỉ làm theo khả năng, không đảm bảo.
    }
  }

  if (!settings.restTimerSound || typeof window === "undefined") return;
  try {
    const AudioContextCtor =
      window.AudioContext ?? (window as any).webkitAudioContext;
    if (!AudioContextCtor) return;

    const ctx = new AudioContextCtor();
    const now = ctx.currentTime;
    const gain = ctx.createGain();
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(0.12, now + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.35);
    gain.connect(ctx.destination);

    [0, 0.13].forEach((offset) => {
      const osc = ctx.createOscillator();
      osc.type = "sine";
      osc.frequency.setValueAtTime(880, now + offset);
      osc.connect(gain);
      osc.start(now + offset);
      osc.stop(now + offset + 0.09);
    });

    window.setTimeout(() => {
      ctx.close().catch(() => {});
    }, 500);
  } catch {
    // Hạn chế autoplay/âm thanh không bao giờ được làm hỏng đồng hồ.
  }
}

/**
 * Hai component cần hook này độc lập (WorkoutSection trong Settings, và chính WorkoutLogPage,
 * hai bên không có quan hệ cha/con lúc mount) — listener sự kiện "storage" giữ cho thay đổi ở một
 * tab hiện sang tab khác mà không cần một context provider chung mà không trang nào có lý do
 * để nằm bên trong.
 */
export function useWorkoutSettings() {
  const [settings, setSettings] = useState<WorkoutSettings>(() => readStored());

  useEffect(() => {
    function onStorage(e: StorageEvent) {
      if (e.key === STORAGE_KEY) setSettings(readStored());
    }
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  const update = useCallback((patch: Partial<WorkoutSettings>) => {
    setSettings((current) => {
      const next = { ...current, ...patch };
      if (patch.defaultRestSeconds !== undefined) {
        next.defaultRestSeconds = normalizeRestSeconds(patch.defaultRestSeconds);
      }
      localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
      // Consumer cùng tab (vd. WorkoutLogPage đã mount) không nhận sự kiện "storage" gốc cho lần
      // ghi từ chính tab của nó — tự phát một sự kiện để thay đổi trong Settings có hiệu lực ngay
      // nếu một buổi tập đang mở ở tab khác của cùng app, và để các instance khác của hook này
      // trong cùng tab đọc lại nhất quán.
      window.dispatchEvent(new StorageEvent("storage", { key: STORAGE_KEY }));
      return next;
    });
  }, []);

  return { settings, update };
}
