-- #1901: publisher provenance for PR-fix feedback bodies. The stored
-- `feedback` accumulates one body per observation, and the approved-advisory
-- recovery gates derive their advisory-only proof from those bodies. A machine
-- surface is suppression authority only from a configured reviewer publisher
-- (#1833), so this column records the login that published each body,
-- index-aligned with `feedback`. Empty entry = unrecorded: legacy rows,
-- dispatch-generated instruction walls, and operator enqueues with no forge
-- publisher. Unrecorded provenance proves nothing — the gates fail open and
-- the row dispatches exactly as before.
ALTER TABLE "PrFixQueueItem" ADD COLUMN IF NOT EXISTS "feedbackPublishers" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];
