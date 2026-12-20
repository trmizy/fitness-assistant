/**
 * Readable muscle-group labels for answers shown to users. The schedule answer printed the raw catalog values
 * ("Nhóm cơ: LOWER_BODY, hamstrings, glutes", partner report 2026-12-02): Exercise.bodyPart is the BodyPart enum and
 * Exercise.muscleGroupsActivated is free-text English. Display only — prompts/trace blocks keep the raw values.
 *
 * Vietnamese wording matches the web's labels (frontend/web/src/app/utils/labels.vi.ts: BODY_PART_VI, MUSCLE_CODE_VI)
 * so the chat and the workout pages name a muscle the same way. Unknown values are humanised (underscores → spaces,
 * lower-case) instead of passed through raw.
 */
type Lang = "vi" | "en";

const BODY_PART: Record<string, Record<Lang, string>> = {
  UPPER_BODY: { vi: "Thân trên", en: "Upper body" },
  LOWER_BODY: { vi: "Thân dưới", en: "Lower body" },
  CORE: { vi: "Cơ lõi", en: "Core" },
  FULL_BODY: { vi: "Toàn thân", en: "Full body" },
};

// Keys are lower-case with spaces/hyphens folded to "_" (see key()).
const MUSCLE_VI: Record<string, string> = {
  chest: "Ngực", upper_chest: "Ngực trên", mid_chest: "Ngực giữa", lower_chest: "Ngực dưới", pecs: "Ngực",
  shoulders: "Vai", shoulder: "Vai", delts: "Vai", deltoids: "Vai",
  front_delts: "Vai trước", side_delts: "Vai giữa", rear_delts: "Vai sau", rotator_cuff: "Chóp xoay vai",
  biceps: "Tay trước", triceps: "Tay sau", forearms: "Cẳng tay", arms: "Tay",
  back: "Lưng", lats: "Lưng xô", upper_back: "Lưng trên", mid_back: "Lưng giữa", middle_back: "Lưng giữa",
  lower_back: "Lưng dưới", traps: "Cơ thang", spinal_erectors: "Cơ dựng sống",
  core: "Cơ lõi", abs: "Cơ bụng", abdominals: "Cơ bụng", transverse_abs: "Cơ bụng ngang",
  obliques: "Cơ liên sườn (bụng chéo)",
  legs: "Chân", glutes: "Mông", quads: "Đùi trước", quadriceps: "Đùi trước", hamstrings: "Đùi sau",
  adductors: "Cơ khép đùi", abductors: "Cơ dạng đùi", hip_flexors: "Cơ gập hông", calves: "Bắp chân",
  cardiovascular: "Tim mạch", cardio: "Tim mạch", mobility: "Linh hoạt", full_body: "Toàn thân",
};

function key(value: string): string {
  return value.trim().toLowerCase().replace(/[\s-]+/g, "_");
}

export function muscleGroupLabel(value: string | null | undefined, lang: Lang = "vi"): string | undefined {
  if (value == null || !String(value).trim()) return undefined;
  const raw = String(value).trim();
  const k = key(raw);
  const bodyPart = BODY_PART[k.toUpperCase()];
  if (bodyPart) return bodyPart[lang];
  if (lang === "vi" && MUSCLE_VI[k]) return MUSCLE_VI[k];
  const words = k.replace(/_/g, " ");
  return lang === "en" ? words.charAt(0).toUpperCase() + words.slice(1) : words;
}

/** Labels for a list, de-duplicated after labelling ("Legs" + "legs" → one entry), order kept. */
export function muscleGroupLabels(values: readonly string[], lang: Lang = "vi"): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const label = muscleGroupLabel(value, lang);
    if (!label || seen.has(label.toLowerCase())) continue;
    seen.add(label.toLowerCase());
    out.push(label);
  }
  return out;
}
