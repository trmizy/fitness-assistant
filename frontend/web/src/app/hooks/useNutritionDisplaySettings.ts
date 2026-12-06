import { useCallback, useEffect, useState } from "react";

/**
 * Settings Center → Nutrition (docs/features/PRODUCT_COMPLETENESS_IMPACT_ANALYSIS.md
 * §10/§15). Cùng ngoại lệ chỉ-localStorage có lý do như useWorkoutSettings.ts — một nút bật/tắt
 * hiển thị, không phải dữ liệu miền. Được nối vào Food Library/Detail
 * (frontend/web/src/app/pages/client/library) để ẩn/hiện phần protein/carbs/fat; calo luôn hiện,
 * vì đó là con số mà mục tiêu dinh dưỡng thực sự được biểu diễn theo.
 *
 * Nhắc bữa ăn và nhắc uống nước cố ý KHÔNG nằm trong cài đặt này — user-service không có trường
 * NotificationPreference hay đường gửi nào cho cả hai (đã kiểm chứng; chỉ workoutUpcoming/
 * workoutRescheduled/workoutUnfinished/planUpdated/ptFeedback là thật), nên đưa nút bật/tắt cho
 * chúng sẽ vi phạm spec §9 ("mọi nút hiển thị phải đổi hành vi thật").
 */
export type NutritionDisplaySettings = {
  showMacros: boolean;
};

const STORAGE_KEY = "fitness-assistant.nutritionSettings.v1";
const DEFAULTS: NutritionDisplaySettings = { showMacros: true };

function readStored(): NutritionDisplaySettings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULTS;
    return { ...DEFAULTS, ...JSON.parse(raw) };
  } catch {
    return DEFAULTS;
  }
}

export function useNutritionDisplaySettings() {
  const [settings, setSettings] = useState<NutritionDisplaySettings>(() => readStored());

  useEffect(() => {
    function onStorage(e: StorageEvent) {
      if (e.key === STORAGE_KEY) setSettings(readStored());
    }
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  const update = useCallback((patch: Partial<NutritionDisplaySettings>) => {
    setSettings((current) => {
      const next = { ...current, ...patch };
      localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
      window.dispatchEvent(new StorageEvent("storage", { key: STORAGE_KEY }));
      return next;
    });
  }, []);

  return { settings, update };
}
