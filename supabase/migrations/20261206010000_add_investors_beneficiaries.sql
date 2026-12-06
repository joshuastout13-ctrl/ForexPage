-- =============================================================================
-- Migration (DRAFT — NOT APPLIED): Add investors.beneficiaries Column
-- Target: Supabase PostgreSQL (public.investors)
-- Order:  Prerequisite for 20261206020000_update_investor_rpc_beneficiaries.sql
--
-- SAFETY & DEPLOYMENT NOTES:
--   1. Additive display-only JSONB column on public.investors.
--   2. Existing and newly inserted investors default to beneficiaries = '[]'::jsonb
--      with NOT NULL and JSON-array CHECK constraint enforced.
--   3. Zero financial columns, financial records, accounting formulas, or policies
--      are modified.
--   4. Safe and idempotent to re-run; requires explicit owner authorization before
--      applying to Production.
-- =============================================================================

BEGIN;

-- 1. Add column if absent (PostgreSQL 11+ metadata-only default fill to '[]')
ALTER TABLE public.investors
  ADD COLUMN IF NOT EXISTS beneficiaries JSONB NOT NULL DEFAULT '[]'::jsonb;

-- 2. Ensure default, backfill any pre-existing NULLs, and enforce NOT NULL
ALTER TABLE public.investors
  ALTER COLUMN beneficiaries SET DEFAULT '[]'::jsonb;

UPDATE public.investors
SET beneficiaries = '[]'::jsonb
WHERE beneficiaries IS NULL;

ALTER TABLE public.investors
  ALTER COLUMN beneficiaries SET NOT NULL;

-- 3. Idempotently add JSON-array CHECK constraint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint
    WHERE conname = 'investors_beneficiaries_is_array'
      AND conrelid = 'public.investors'::regclass
  ) THEN
    ALTER TABLE public.investors
      ADD CONSTRAINT investors_beneficiaries_is_array
      CHECK (jsonb_typeof(beneficiaries) = 'array');
  END IF;
END $$;

COMMENT ON COLUMN public.investors.beneficiaries IS
  'Optional array of designated beneficiaries ({name, relationship, share_pct}) displayed on the investor portal landing page. Default [].';

NOTIFY pgrst, 'reload schema';

COMMIT;
