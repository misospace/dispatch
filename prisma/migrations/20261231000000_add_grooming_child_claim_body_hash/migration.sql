-- Hash of the rendered child body, so a reused claim refreshes only when the plan changes (#1992).
ALTER TABLE "GroomingChildClaim" ADD COLUMN "bodyHash" TEXT;
