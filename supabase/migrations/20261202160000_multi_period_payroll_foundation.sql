-- Migration: 20261202160000_multi_period_payroll_foundation.sql
-- Description:
--   Gelombang 1A: Multi-Period Payroll (Daily/Weekly/Biweekly/Monthly/Adhoc),
--   Separate Meal/Transport Allowances, and Piece-Rate (Borongan) Support.
--   100% Additive & Backward-Compatible with existing monthly employee_salaries.

-- 1. Extend public.employees with optional default compensation profile
ALTER TABLE public.employees
  ADD COLUMN IF NOT EXISTS pay_frequency text NOT NULL DEFAULT 'monthly'
    CHECK (pay_frequency IN ('monthly', 'weekly', 'biweekly', 'daily', 'piece_rate')),
  ADD COLUMN IF NOT EXISTS base_rate numeric NOT NULL DEFAULT 0
    CHECK (base_rate >= 0),
  ADD COLUMN IF NOT EXISTS default_unit_label text NOT NULL DEFAULT 'bulan',
  ADD COLUMN IF NOT EXISTS daily_allowance_rate numeric NOT NULL DEFAULT 0
    CHECK (daily_allowance_rate >= 0),
  ADD COLUMN IF NOT EXISTS piece_rate_default numeric NOT NULL DEFAULT 0
    CHECK (piece_rate_default >= 0);

-- 2. Extend public.employee_salaries with multi-period, piece-rate, and component breakdown
ALTER TABLE public.employee_salaries
  ADD COLUMN IF NOT EXISTS payroll_type text NOT NULL DEFAULT 'regular'
    CHECK (payroll_type IN ('regular', 'meal_transport', 'piece_rate', 'bonus')),
  ADD COLUMN IF NOT EXISTS pay_frequency text NOT NULL DEFAULT 'monthly'
    CHECK (pay_frequency IN ('monthly', 'weekly', 'biweekly', 'daily', 'adhoc')),
  ADD COLUMN IF NOT EXISTS period_start date,
  ADD COLUMN IF NOT EXISTS period_end date,
  ADD COLUMN IF NOT EXISTS work_units numeric NOT NULL DEFAULT 1
    CHECK (work_units > 0),
  ADD COLUMN IF NOT EXISTS unit_label text NOT NULL DEFAULT 'bulan',
  ADD COLUMN IF NOT EXISTS rate_per_unit numeric NOT NULL DEFAULT 0
    CHECK (rate_per_unit >= 0),
  ADD COLUMN IF NOT EXISTS allowances numeric NOT NULL DEFAULT 0
    CHECK (allowances >= 0),
  ADD COLUMN IF NOT EXISTS deductions numeric NOT NULL DEFAULT 0
    CHECK (deductions >= 0),
  ADD COLUMN IF NOT EXISTS notes text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'employee_salaries_period_range_check'
      AND conrelid = 'public.employee_salaries'::regclass
  ) THEN
    ALTER TABLE public.employee_salaries
      ADD CONSTRAINT employee_salaries_period_range_check
      CHECK (period_start IS NULL OR period_end IS NULL OR period_end >= period_start);
  END IF;
END $$;

-- 3. Backfill period_start, period_end, and rate_per_unit on legacy rows
WITH parsed_periods AS (
  SELECT
    id,
    TRIM(SPLIT_PART(period, ' (Batal', 1)) AS clean_period,
    amount,
    created_at
  FROM public.employee_salaries
)
UPDATE public.employee_salaries es
SET
  period_start = COALESCE(
    es.period_start,
    CASE
      WHEN pp.clean_period ~ '^\d{4}-\d{2}$' THEN (pp.clean_period || '-01')::date
      WHEN pp.clean_period ~ '^\d{4}-\d{2}-\d{2}$' THEN pp.clean_period::date
      ELSE pp.created_at::date
    END
  ),
  period_end = COALESCE(
    es.period_end,
    CASE
      WHEN pp.clean_period ~ '^\d{4}-\d{2}$' THEN ((pp.clean_period || '-01')::date + INTERVAL '1 month - 1 day')::date
      WHEN pp.clean_period ~ '^\d{4}-\d{2}-\d{2}$' THEN pp.clean_period::date
      ELSE pp.created_at::date
    END
  ),
  rate_per_unit = CASE
    WHEN COALESCE(es.rate_per_unit, 0) = 0 AND COALESCE(es.amount, 0) > 0 THEN es.amount
    ELSE es.rate_per_unit
  END
FROM parsed_periods pp
WHERE es.id = pp.id
  AND (es.period_start IS NULL OR es.period_end IS NULL OR COALESCE(es.rate_per_unit, 0) = 0);

-- 4. Replace old monthly-only unique index with Smart Partial Unique Index
--    Prevents duplicate active routine ('regular' / 'meal_transport') payslips for the exact same date range,
--    while allowing multiple 'piece_rate' or 'bonus' slips in the same period,
--    and allowing 'regular' + 'meal_transport' + 'piece_rate' to coexist for the same employee.
ALTER TABLE public.employee_salaries
  DROP CONSTRAINT IF EXISTS employee_salaries_employee_period_key;

DROP INDEX IF EXISTS public.employee_salaries_active_employee_period_idx;

CREATE UNIQUE INDEX IF NOT EXISTS employee_salaries_active_routine_period_idx
  ON public.employee_salaries (employee_id, payroll_type, pay_frequency, period_start, period_end)
  WHERE payment_status <> 'cancelled'
    AND payroll_type IN ('regular', 'meal_transport');

-- 5. Query performance indexes for multi-period listing & filtering
CREATE INDEX IF NOT EXISTS idx_employee_salaries_biz_period_end
  ON public.employee_salaries (business_id, period_end DESC);

CREATE INDEX IF NOT EXISTS idx_employee_salaries_biz_type_freq
  ON public.employee_salaries (business_id, payroll_type, pay_frequency);

-- Reload PostgREST schema cache
NOTIFY pgrst, 'reload schema';

