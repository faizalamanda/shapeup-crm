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
  ADD COLUMN IF NOT EXISTS notes text,
  ADD COLUMN IF NOT EXISTS slip_title text,
  ADD COLUMN IF NOT EXISTS salary_items jsonb NOT NULL DEFAULT '[]'::jsonb;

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
  ON public.employee_salaries (
    employee_id,
    payroll_type,
    COALESCE(NULLIF(TRIM(slip_title), ''), payroll_type),
    pay_frequency,
    period_start,
    period_end
  )
  WHERE payment_status <> 'cancelled'
    AND payroll_type IN ('regular', 'meal_transport');

-- 5. Query performance indexes for multi-period listing & filtering
CREATE INDEX IF NOT EXISTS idx_employee_salaries_biz_period_end
  ON public.employee_salaries (business_id, period_end DESC);

CREATE INDEX IF NOT EXISTS idx_employee_salaries_biz_type_freq
  ON public.employee_salaries (business_id, payroll_type, pay_frequency);

-- 6. Upgrade get_ledger_balances Case 5 (Cash Basis Salary Payments) to pro-rate multi-COA salary accrual lines
CREATE OR REPLACE FUNCTION public.get_ledger_balances(
    p_business_id uuid,
    p_start_date timestamptz DEFAULT NULL,
    p_end_date timestamptz DEFAULT NULL,
    p_basis text DEFAULT 'accrual'
)
RETURNS TABLE (
    account_id uuid,
    debit_sum numeric,
    credit_sum numeric
)
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_cash_account_ids uuid[];
    v_default_salary_account_id uuid;
BEGIN
    -- Multi-Tenant Security Guard Clause (AGENTS.md Rule #14)
    IF COALESCE(current_setting('request.jwt.claim.role', true), '') <> 'service_role'
       AND current_user NOT IN ('postgres', 'service_role') THEN
        IF NOT EXISTS (
            SELECT 1 FROM public.businesses
            WHERE id = p_business_id AND owner_id = auth.uid()
            UNION
            SELECT 1 FROM public.business_staff
            WHERE business_id = p_business_id AND profile_id = auth.uid()
        ) THEN
            RAISE EXCEPTION 'Akses ditolak: Anda tidak memiliki akses ke unit bisnis ini.';
        END IF;
    END IF;

    IF p_basis = 'cash' THEN
        SELECT array_agg(id) INTO v_cash_account_ids
        FROM public.accounts
        WHERE business_id = p_business_id
          AND type = 'ASSET'
          AND (
            sub_type = 'bank_cash' OR
            (sub_type IS NULL AND (
              code LIKE '101%' OR 
              code LIKE '1100%' OR
              LOWER(name) LIKE '%kas%' OR
              LOWER(name) LIKE '%bank%' OR
              LOWER(name) LIKE '%qris%'
            ))
          );

        IF v_cash_account_ids IS NULL THEN
            v_cash_account_ids := '{}';
        END IF;

        SELECT id INTO v_default_salary_account_id
        FROM public.accounts
        WHERE business_id = p_business_id
          AND (code = '503300' OR code = '503100' OR LOWER(name) LIKE '%gaji%')
        ORDER BY code ASC
        LIMIT 1;

        RETURN QUERY
        SELECT 
            a.id AS account_id,
            COALESCE(sub.debit_sum, 0)::numeric AS debit_sum,
            COALESCE(sub.credit_sum, 0)::numeric AS credit_sum
        FROM public.accounts a
        LEFT JOIN (
            SELECT 
                raw_lines.account_id,
                SUM(raw_lines.debit) AS debit_sum,
                SUM(raw_lines.credit) AS credit_sum
            FROM (
                -- Case 1: Pure direct cash transactions (date predicate pushed down)
                SELECT 
                    jl.account_id,
                    jl.debit,
                    jl.credit
                FROM public.transactions t
                JOIN public.journal_lines jl ON jl.transaction_id = t.id
                JOIN public.accounts a_line ON jl.account_id = a_line.id
                WHERE t.business_id = p_business_id
                  AND (p_start_date IS NULL OR t.date >= p_start_date)
                  AND (p_end_date IS NULL OR t.date <= p_end_date)
                  AND a_line.type IN ('REVENUE', 'EXPENSE')
                  AND EXISTS (
                      SELECT 1 FROM public.journal_lines jl2
                      WHERE jl2.transaction_id = t.id 
                        AND jl2.account_id = ANY(v_cash_account_ids)
                  )
                  AND NOT EXISTS (
                      SELECT 1 FROM public.journal_lines jl3
                      JOIN public.accounts a3 ON jl3.account_id = a3.id
                      WHERE jl3.transaction_id = t.id 
                        AND (
                          a3.sub_type IN ('receivable', 'payable', 'current_liabilities', 'salary_payable')
                          OR (a3.sub_type IS NULL AND (
                            a3.code IN ('103000', '201000', '201100') OR 
                            LOWER(a3.name) LIKE '%piutang%' OR 
                            LOWER(a3.name) LIKE '%hutang%' OR 
                            LOWER(a3.name) LIKE '%utang%'
                          ))
                        )
                  )
                  AND NOT EXISTS (SELECT 1 FROM public.expense_payments ep WHERE ep.transaction_id = t.id)
                  AND NOT EXISTS (SELECT 1 FROM public.purchase_payments pp WHERE pp.transaction_id = t.id)
                  AND NOT EXISTS (SELECT 1 FROM public.salary_payments sp WHERE sp.transaction_id = t.id OR sp.reversal_transaction_id = t.id)

                UNION ALL

                -- Case 2: Payments on Invoices (AR) with LATERAL single-pass AR total & date pushdown
                SELECT 
                    jl_sales.account_id,
                    (
                        CASE WHEN jl_pay.debit > 0 THEN -jl_sales.debit ELSE jl_sales.debit END
                        * (ABS(jl_pay.debit - jl_pay.credit) / COALESCE(NULLIF(ar_tot.total_ar, 0), 1))
                    )::numeric AS debit,
                    (
                        CASE WHEN jl_pay.debit > 0 THEN -jl_sales.credit ELSE jl_sales.credit END
                        * (ABS(jl_pay.debit - jl_pay.credit) / COALESCE(NULLIF(ar_tot.total_ar, 0), 1))
                    )::numeric AS credit
                FROM public.transactions t_pay
                JOIN public.journal_lines jl_pay ON jl_pay.transaction_id = t_pay.id
                JOIN public.accounts a_pay ON jl_pay.account_id = a_pay.id
                JOIN public.transactions t_sales
                    ON t_sales.business_id = t_pay.business_id
                   AND t_sales.order_id = t_pay.order_id
                   AND t_sales.id <> t_pay.id
                LEFT JOIN LATERAL (
                    SELECT SUM(ABS(jl_inner.debit - jl_inner.credit)) AS total_ar
                    FROM public.journal_lines jl_inner
                    WHERE jl_inner.transaction_id = t_sales.id
                      AND jl_inner.account_id = a_pay.id
                ) ar_tot ON true
                JOIN public.journal_lines jl_sales ON jl_sales.transaction_id = t_sales.id
                JOIN public.accounts a_sales ON jl_sales.account_id = a_sales.id
                WHERE t_pay.business_id = p_business_id
                  AND t_pay.order_id IS NOT NULL
                  AND (p_start_date IS NULL OR t_pay.date >= p_start_date)
                  AND (p_end_date IS NULL OR t_pay.date <= p_end_date)
                  AND (
                    a_pay.sub_type = 'receivable' 
                    OR (a_pay.sub_type IS NULL AND (a_pay.code = '103000' OR LOWER(a_pay.name) LIKE '%piutang%'))
                  )
                  AND a_sales.type IN ('REVENUE', 'EXPENSE')
                  AND COALESCE(t_sales.description, '') NOT LIKE '%Pembayaran%'
                  AND COALESCE(t_sales.description, '') NOT LIKE '%Pelunasan%'
                  AND (
                      (
                          COALESCE(t_pay.description, '') NOT LIKE '%Pembatalan%' AND COALESCE(t_pay.description, '') NOT LIKE '%Retur%' AND COALESCE(t_pay.description, '') NOT LIKE '%Refund%' AND COALESCE(t_pay.description, '') NOT LIKE '%Reversal%'
                          AND COALESCE(t_sales.description, '') NOT LIKE '%Pembatalan%' AND COALESCE(t_sales.description, '') NOT LIKE '%Retur%' AND COALESCE(t_sales.description, '') NOT LIKE '%Refund%' AND COALESCE(t_sales.description, '') NOT LIKE '%Reversal%'
                      )
                      OR
                      (
                          (COALESCE(t_pay.description, '') LIKE '%Pembatalan%' OR COALESCE(t_pay.description, '') LIKE '%Retur%' OR COALESCE(t_pay.description, '') LIKE '%Refund%' OR COALESCE(t_pay.description, '') LIKE '%Reversal%')
                          AND (COALESCE(t_sales.description, '') LIKE '%Pembatalan%' OR COALESCE(t_sales.description, '') LIKE '%Retur%' OR COALESCE(t_sales.description, '') LIKE '%Refund%' OR COALESCE(t_sales.description, '') LIKE '%Reversal%')
                      )
                  )

                UNION ALL

                -- Case 3: Payments on Expenses (AP) with date pushdown
                SELECT 
                    e.category_account_id AS account_id,
                    ep.amount AS debit,
                    0::numeric AS credit
                FROM public.transactions t_pay
                JOIN public.expense_payments ep ON ep.transaction_id = t_pay.id
                JOIN public.expenses e ON ep.expense_id = e.id
                WHERE t_pay.business_id = p_business_id
                  AND (p_start_date IS NULL OR t_pay.date >= p_start_date)
                  AND (p_end_date IS NULL OR t_pay.date <= p_end_date)

                UNION ALL

                -- Case 4: Payments on Purchases (AP) with date pushdown
                SELECT 
                    jl_orig.account_id,
                    (jl_orig.debit * (pp.amount / COALESCE(NULLIF(p.grand_total, 0), 1)))::numeric AS debit,
                    (jl_orig.credit * (pp.amount / COALESCE(NULLIF(p.grand_total, 0), 1)))::numeric AS credit
                FROM public.transactions t_pay
                JOIN public.purchase_payments pp ON pp.transaction_id = t_pay.id
                JOIN public.purchases p ON pp.purchase_id = p.id
                JOIN public.transactions t_orig ON p.transaction_id = t_orig.id
                JOIN public.journal_lines jl_orig ON jl_orig.transaction_id = t_orig.id
                JOIN public.accounts a_orig ON jl_orig.account_id = a_orig.id
                WHERE t_pay.business_id = p_business_id
                  AND (p_start_date IS NULL OR t_pay.date >= p_start_date)
                  AND (p_end_date IS NULL OR t_pay.date <= p_end_date)
                  AND a_orig.type IN ('REVENUE', 'EXPENSE')

                UNION ALL

                -- Case 5: Active Payments on Salaries (AP) with pro-rated multi-COA expense support
                SELECT 
                    COALESCE(orig_exp.account_id, v_default_salary_account_id) AS account_id,
                    CASE
                        WHEN orig_exp.account_id IS NULL THEN sp.amount
                        ELSE (orig_exp.debit * (sp.amount / COALESCE(NULLIF(s.amount, 0), 1)))::numeric
                    END AS debit,
                    CASE
                        WHEN orig_exp.account_id IS NULL THEN 0::numeric
                        ELSE (orig_exp.credit * (sp.amount / COALESCE(NULLIF(s.amount, 0), 1)))::numeric
                    END AS credit
                FROM public.transactions t_pay
                JOIN public.salary_payments sp ON sp.transaction_id = t_pay.id
                JOIN public.employee_salaries s ON sp.salary_id = s.id
                LEFT JOIN LATERAL (
                    SELECT jl_e.account_id, jl_e.debit, jl_e.credit
                    FROM public.journal_lines jl_e
                    JOIN public.accounts a_e ON jl_e.account_id = a_e.id
                    WHERE jl_e.transaction_id = s.transaction_id
                      AND a_e.type = 'EXPENSE'
                ) orig_exp ON true
                WHERE t_pay.business_id = p_business_id
                  AND (p_start_date IS NULL OR t_pay.date >= p_start_date)
                  AND (p_end_date IS NULL OR t_pay.date <= p_end_date)
                  AND COALESCE(sp.status, 'active') = 'active'
                  AND s.payment_status <> 'cancelled'
            ) raw_lines
            GROUP BY raw_lines.account_id
        ) sub ON sub.account_id = a.id
        WHERE a.business_id = p_business_id;
    ELSE
        -- Accrual Basis
        RETURN QUERY
        SELECT 
            a.id AS account_id,
            COALESCE(sub.debit_sum, 0)::numeric AS debit_sum,
            COALESCE(sub.credit_sum, 0)::numeric AS credit_sum
        FROM public.accounts a
        LEFT JOIN (
            SELECT 
                jl.account_id,
                SUM(jl.debit) AS debit_sum,
                SUM(jl.credit) AS credit_sum
            FROM public.transactions t
            JOIN public.journal_lines jl ON jl.transaction_id = t.id
            WHERE t.business_id = p_business_id
              AND (p_start_date IS NULL OR t.date >= p_start_date)
              AND (p_end_date IS NULL OR t.date <= p_end_date)
            GROUP BY jl.account_id
        ) sub ON sub.account_id = a.id
        WHERE a.business_id = p_business_id;
    END IF;
END;
$$;

GRANT EXECUTE ON FUNCTION public.get_ledger_balances(uuid, timestamptz, timestamptz, text) TO authenticated, service_role;

-- Reload PostgREST schema cache
NOTIFY pgrst, 'reload schema';

