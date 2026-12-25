-- Gymini AI plans: a platform-only gateway purchase (ai-service owns the order). Additive enum values only.
-- AlterEnum
ALTER TYPE "PurposeType" ADD VALUE 'AI_SUBSCRIPTION';

-- AlterEnum
ALTER TYPE "RelatedEntityType" ADD VALUE 'AI_SUBSCRIPTION';
