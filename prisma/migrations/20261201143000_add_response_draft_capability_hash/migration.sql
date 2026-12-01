-- Anonymous public drafts need a continuation capability that is not the
-- response id. Store only the SHA-256 hex. Do not backfill and do not mint a
-- token from an existing response id: rows left NULL stay publicly unusable.
ALTER TABLE "responses" ADD COLUMN "draft_capability_hash" TEXT;
