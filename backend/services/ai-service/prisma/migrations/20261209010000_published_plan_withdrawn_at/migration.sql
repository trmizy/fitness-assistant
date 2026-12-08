-- Additive: a withdrawn listing that someone bought is hidden instead of deleted. NULL = not withdrawn.
ALTER TABLE "published_plans" ADD COLUMN "withdrawn_at" TIMESTAMP(3);
