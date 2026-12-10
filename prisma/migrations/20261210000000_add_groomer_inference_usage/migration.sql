-- #1790: per-stage inference usage attribution for hosted-groomer runs.
-- "inferenceUsage" holds the run's effective stage model bindings (the model
-- each stage asked under), the budgets each stage runs under, and one bounded
-- record per logical model call (exploration rounds, the plan call and its
-- repair turn): requested vs served model, transport attempts,
-- provider-reported token counts (null when the provider reported none, never
-- a fabricated number), elapsed milliseconds and the call's outcome.
--
-- Additive only: a new nullable column, no existing column drop or type
-- change, so rows predating the contract stay readable (the column is null on
-- them) and `prisma migrate deploy` is safe against a database already at
-- 20261129000000_add_pr_fix_review_conflict_flag.

ALTER TABLE "GroomingRun" ADD COLUMN "inferenceUsage" JSONB;