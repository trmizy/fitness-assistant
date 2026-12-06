-- Vietnamese display name for the USDA food catalog (additive, nullable: older code ignores the columns).
-- Data is loaded separately by foods-name-vi-seed.service.ts (src/data/foods_name_vi.json); rollback = drop both columns.
ALTER TABLE "foods" ADD COLUMN IF NOT EXISTS "name_vi" TEXT;
ALTER TABLE "foods" ADD COLUMN IF NOT EXISTS "name_vi_normalized" TEXT;
