-- 2026-12-06: nutrition programs saved from AI plans were named "Ke hoach dinh duong - <GOAL_ENUM>" (no accents, raw enum). New plans get
-- "Kế hoạch dinh dưỡng - <goal label>" (services/nutrition-plan-name.ts, labels from llm/enum_labels.ts); this renames
-- the existing rows the same way. Display text only; idempotent (renamed rows no longer match).
UPDATE "nutrition_programs"
SET "name" = 'Kế hoạch dinh dưỡng - ' || CASE substring("name" from 23)
    WHEN 'WEIGHT_LOSS' THEN 'giảm cân'
    WHEN 'FAT_LOSS' THEN 'giảm mỡ'
    WHEN 'MUSCLE_GAIN' THEN 'tăng cơ'
    WHEN 'MAINTENANCE' THEN 'duy trì'
    WHEN 'ATHLETIC_PERFORMANCE' THEN 'nâng cao thành tích thể thao'
    WHEN 'RECOMPOSITION' THEN 'vừa giảm mỡ vừa tăng cơ'
    ELSE substring("name" from 23)
  END
WHERE "name" LIKE 'Ke hoach dinh duong - %' AND length("name") > 22;

UPDATE "nutrition_programs" SET "name" = 'Kế hoạch dinh dưỡng' WHERE "name" IN ('Ke hoach dinh duong', 'Ke hoach dinh duong - ');
