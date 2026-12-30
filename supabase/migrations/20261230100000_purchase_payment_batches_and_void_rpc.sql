-- ============================================================================
-- Migration: Purchase Payment Batches, Multi-Bill ACID RPC, Append-Only Void,
--            v_all_payments & Cash Flow Non-Cash Credit Guard
-- Date: 2026-12-30
-- ============================================================================

-- 1. Table: public.purchase_payment_batches (1 Transfer / Payment ID -> N Purchase Allocations)
CREATE TABLE IF NOT EXISTS public.purchase_payment_batches (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  payment_number TEXT NOT NULL,
  supplier_id UUID REFERENCES public.suppliers(id) ON DELETE SET NULL,
  contact_id UUID REFERENCES public.contacts(id) ON DELETE SET NULL,
  date DATE NOT NULL DEFAULT current_date,
  payment_method_account_id UUID REFERENCES public.accounts(id) ON DELETE SET NULL,
  is_supplier_credit BOOLEAN NOT NULL DEFAULT false,
  total_amount NUMERIC NOT NULL CHECK (total_amount > 0),
  total_write_off NUMERIC NOT NULL DEFAULT 0,
  reference_number TEXT,
  attachment_url TEXT,
  notes TEXT,
  idempotency_key TEXT,
  status TEXT NOT NULL DEFAULT 'posted' CHECK (status IN ('posted', 'partial_void', 'void')),
  voided_at TIMESTAMPTZ,
  voided_by UUID,
  void_reason TEXT,
  created_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_purchase_payment_batches_biz_number
  ON public.purchase_payment_batches (business_id, payment_number);

CREATE UNIQUE INDEX IF NOT EXISTS uq_purchase_payment_batches_idempotency
  ON public.purchase_payment_batches (business_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_purchase_payment_batches_biz_date
  ON public.purchase_payment_batches (business_id, date DESC, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_purchase_payment_batches_supplier
  ON public.purchase_payment_batches (business_id, supplier_id);

ALTER TABLE public.purchase_payment_batches ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Tenant access purchase_payment_batches" ON public.purchase_payment_batches;
CREATE POLICY "Tenant access purchase_payment_batches" ON public.purchase_payment_batches
  FOR ALL TO authenticated
  USING (
    business_id IN (
      SELECT id FROM public.businesses WHERE owner_id = auth.uid()
      UNION
      SELECT business_id FROM public.business_staff WHERE profile_id = auth.uid()
    )
    OR business_id = (SELECT active_business_id FROM public.profiles WHERE id = auth.uid())
  )
  WITH CHECK (
    business_id IN (
      SELECT id FROM public.businesses WHERE owner_id = auth.uid()
      UNION
      SELECT business_id FROM public.business_staff WHERE profile_id = auth.uid()
    )
    OR business_id = (SELECT active_business_id FROM public.profiles WHERE id = auth.uid())
  );

GRANT SELECT, INSERT, UPDATE, DELETE ON public.purchase_payment_batches TO authenticated;
GRANT ALL ON public.purchase_payment_batches TO service_role;

-- 2. Extend public.purchase_payments with optional batch_id, payment_number, reference_number
ALTER TABLE public.purchase_payments
  ADD COLUMN IF NOT EXISTS batch_id UUID REFERENCES public.purchase_payment_batches(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS payment_number TEXT,
  ADD COLUMN IF NOT EXISTS reference_number TEXT;

CREATE INDEX IF NOT EXISTS idx_purchase_payments_batch_id
  ON public.purchase_payments (batch_id)
  WHERE batch_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_purchase_payments_biz_date
  ON public.purchase_payments (business_id, date DESC, created_at DESC);

-- 3. Update v_all_payments so voided & non-cash supplier_credit purchase_payments
--    do not inflate outbound cash totals in /accounting/payments
CREATE OR REPLACE VIEW public.v_all_payments
WITH (security_invoker = true) AS

-- Branch 1: Inbound & Reversals from Orders (POS, Invoices, Online)
SELECT
    op.id,
    op.business_id,
    op.date,
    CASE WHEN op.payment_kind IN ('refund', 'void') THEN 'outbound' ELSE 'inbound' END::text AS payment_type,
    COALESCE(o.source_platform, 'Sales')::text AS channel,
    'order'::text AS source_document_type,
    op.order_id AS source_document_id,
    COALESCE(o.order_number, '')::text AS document_number,
    COALESCE(c.name, 'Customer Walk-in')::text AS partner_name,
    op.payment_method::text AS payment_method,
    op.amount::numeric AS amount,
    op.payment_method_account_id AS account_id,
    op.transaction_id,
    op.shift_id,
    COALESCE(op.cash_received, 0)::numeric AS cash_received,
    COALESCE(op.change_amount, 0)::numeric AS change_amount,
    op.reference_number::text AS reference_number,
    op.notes::text AS notes,
    op.created_at
FROM public.order_payments op
JOIN public.orders o ON op.order_id = o.id
LEFT JOIN public.customers c ON o.customer_id = c.id

UNION ALL

-- Branch 2: Outbound Cash/Bank Payments (Purchase Bills - Active Cash Only)
SELECT
    pp.id, pp.business_id, pp.date,
    'outbound'::text, 'Purchases'::text, 'purchase'::text,
    pp.purchase_id, COALESCE(pp.payment_number, p.purchase_number, '')::text,
    COALESCE(s.name, 'Supplier')::text, 'bank_transfer'::text,
    pp.amount::numeric, pp.payment_method_account_id, pp.transaction_id,
    NULL::uuid, 0::numeric, 0::numeric, pp.reference_number::text, pp.notes::text, pp.created_at
FROM public.purchase_payments pp
JOIN public.purchases p ON pp.purchase_id = p.id
LEFT JOIN public.suppliers s ON p.supplier_id = s.id
WHERE COALESCE(pp.status, 'posted') = 'posted'
  AND COALESCE(pp.is_supplier_credit, false) = false

UNION ALL

-- Branch 3: Outbound Payments (Expenses)
SELECT
    ep.id, ep.business_id, ep.date,
    'outbound'::text, 'Expenses'::text, 'expense'::text,
    ep.expense_id, ('EXP-' || SUBSTRING(e.id::text, 1, 8))::text,
    COALESCE(e.vendor_name, e.description, 'Pengeluaran')::text, 'cash_or_bank'::text,
    ep.amount::numeric, ep.payment_method_account_id, ep.transaction_id,
    NULL::uuid, 0::numeric, 0::numeric, NULL::text, ep.notes::text, ep.created_at
FROM public.expense_payments ep
JOIN public.expenses e ON ep.expense_id = e.id

UNION ALL

-- Branch 4: Outbound Payments (Payroll - Active Only)
SELECT
    sp.id, sp.business_id, sp.date,
    'outbound'::text, 'Payroll'::text, 'salary'::text,
    sp.salary_id, ('GAJI-' || COALESCE(es.period, ''))::text,
    COALESCE(emp.name, 'Karyawan')::text, 'bank_transfer'::text,
    sp.amount::numeric, sp.payment_method_account_id, sp.transaction_id,
    NULL::uuid, 0::numeric, 0::numeric, NULL::text, sp.notes::text, sp.created_at
FROM public.salary_payments sp
JOIN public.employee_salaries es ON sp.salary_id = es.id
LEFT JOIN public.employees emp ON es.employee_id = emp.id
WHERE COALESCE(sp.status, 'active') = 'active'
  AND es.payment_status <> 'cancelled'

UNION ALL

-- Branch 5: Outbound Payments (Tax Remittance - Active Cash Payments Only)
SELECT
    tp.id,
    tp.business_id,
    tp.payment_date AS date,
    'outbound'::text AS payment_type,
    'Tax'::text AS channel,
    'tax'::text AS source_document_type,
    tp.id AS source_document_id,
    COALESCE(tp.document_number, 'TAX-' || SUBSTRING(tp.id::text, 1, 8))::text AS document_number,
    COALESCE(tp.tax_name, 'Setoran Pajak Negara')::text AS partner_name,
    COALESCE(tp.payment_method, 'bank_transfer')::text AS payment_method,
    tp.amount::numeric AS amount,
    tp.payment_method_account_id AS account_id,
    tp.transaction_id,
    NULL::uuid AS shift_id,
    0::numeric AS cash_received,
    0::numeric AS change_amount,
    tp.ntpn_reference::text AS reference_number,
    tp.notes::text AS notes,
    tp.created_at
FROM public.tax_payments tp
WHERE COALESCE(tp.status, 'posted') = 'posted'
  AND tp.payment_method_account_id IS NOT NULL;

GRANT SELECT ON public.v_all_payments TO authenticated, service_role;

-- 4. Update get_cash_flow_summary to exclude non-cash supplier_credit redemptions (105200)
--    from ops_suppliers_q while preserving PSAK 2 cross-period reversal cash conservation.
CREATE OR REPLACE FUNCTION public.get_cash_flow_summary(
    p_business_id uuid,
    p_start_date timestamptz,
    p_end_date timestamptz
)
RETURNS json
LANGUAGE plpgsql
STABLE SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_starting_cash numeric := 0;
    v_ending_cash numeric := 0;
    v_cash_account_ids uuid[];
    v_default_salary_account_id uuid;
    v_default_cogs_account_id uuid;
    v_default_payable_account_id uuid;
    v_ops_inflows json;
    v_ops_outflows_suppliers json;
    v_ops_outflows_expenses json;
    v_ops_outflows_taxes json;
    v_inv_outflows json;
    v_fin_flows json;
BEGIN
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

    IF v_cash_account_ids IS NULL OR array_length(v_cash_account_ids, 1) IS NULL THEN
        RETURN json_build_object(
            'starting_cash', 0,
            'ending_cash', 0,
            'net_change', 0,
            'ops_inflows', '[]'::json,
            'ops_outflows_suppliers', '[]'::json,
            'ops_outflows_expenses', '[]'::json,
            'ops_outflows_taxes', '[]'::json,
            'inv_outflows', '[]'::json,
            'fin_flows', '[]'::json
        );
    END IF;

    SELECT id INTO v_default_salary_account_id
    FROM public.accounts
    WHERE business_id = p_business_id
      AND (code = '503300' OR code = '503100' OR LOWER(name) LIKE '%gaji%')
    ORDER BY code ASC
    LIMIT 1;

    SELECT id INTO v_default_cogs_account_id
    FROM public.accounts
    WHERE business_id = p_business_id
      AND code = '501000'
    LIMIT 1;

    SELECT id INTO v_default_payable_account_id
    FROM public.accounts
    WHERE business_id = p_business_id
      AND code = '201000'
    LIMIT 1;

    SELECT
        COALESCE(SUM(jl.debit - jl.credit) FILTER (WHERE t.date < p_start_date), 0),
        COALESCE(SUM(jl.debit - jl.credit), 0)
    INTO v_starting_cash, v_ending_cash
    FROM public.transactions t
    JOIN public.journal_lines jl ON jl.transaction_id = t.id
    WHERE t.business_id = p_business_id
      AND t.date <= p_end_date
      AND jl.account_id = ANY(v_cash_account_ids);

    WITH period_cash_txs AS MATERIALIZED (
        SELECT DISTINCT
            t.id AS transaction_id,
            (
                EXISTS (SELECT 1 FROM public.expense_payments ep WHERE ep.transaction_id = t.id)
                OR EXISTS (
                    SELECT 1 FROM public.purchase_payments pp
                    WHERE pp.transaction_id = t.id
                      AND COALESCE(pp.is_supplier_credit, false) = false
                )
                OR EXISTS (
                    SELECT 1 FROM public.salary_payments sp
                    WHERE sp.transaction_id = t.id OR sp.reversal_transaction_id = t.id
                )
            ) AS is_subledger_payment
        FROM public.transactions t
        JOIN public.journal_lines jl_cash ON jl_cash.transaction_id = t.id
        WHERE t.business_id = p_business_id
          AND t.date >= p_start_date
          AND t.date <= p_end_date
          AND jl_cash.account_id = ANY(v_cash_account_ids)
    ),
    counter_lines AS MATERIALIZED (
        SELECT
            jl.account_id,
            jl.debit,
            jl.credit,
            pct.is_subledger_payment
        FROM period_cash_txs pct
        JOIN public.journal_lines jl ON jl.transaction_id = pct.transaction_id
        WHERE NOT (jl.account_id = ANY(v_cash_account_ids))
    ),
    ops_inflows_q AS (
        SELECT
            a.id AS account_id,
            a.code,
            a.name,
            a.type,
            a.sub_type,
            SUM(cl.credit - cl.debit) AS amount
        FROM counter_lines cl
        JOIN public.accounts a ON cl.account_id = a.id
        WHERE NOT cl.is_subledger_payment
          AND (
              a.type = 'REVENUE'
              OR a.sub_type = 'receivable'
              OR (a.sub_type IS NULL AND (a.code LIKE '103%' OR LOWER(a.name) LIKE '%piutang%'))
          )
        GROUP BY a.id, a.code, a.name, a.type, a.sub_type
        HAVING SUM(cl.credit - cl.debit) <> 0
        ORDER BY a.code ASC
    ),
    ops_expenses_q AS (
        SELECT
            a.id AS account_id,
            a.code,
            a.name,
            a.type,
            a.sub_type,
            SUM(eff.amount) AS amount
        FROM (
            SELECT
                cl.account_id,
                (cl.debit - cl.credit) AS amount
            FROM counter_lines cl
            WHERE NOT cl.is_subledger_payment

            UNION ALL

            SELECT
                e.category_account_id AS account_id,
                ep.amount AS amount
            FROM public.transactions t
            JOIN public.expense_payments ep ON ep.transaction_id = t.id
            JOIN public.expenses e ON ep.expense_id = e.id
            WHERE t.business_id = p_business_id
              AND t.date >= p_start_date
              AND t.date <= p_end_date
              AND e.category_account_id IS NOT NULL

            UNION ALL

            SELECT
                COALESCE(jl_orig.account_id, v_default_salary_account_id) AS account_id,
                sp.amount AS amount
            FROM public.transactions t
            JOIN public.salary_payments sp ON sp.transaction_id = t.id
            JOIN public.employee_salaries s ON sp.salary_id = s.id
            LEFT JOIN public.journal_lines jl_orig
                ON jl_orig.transaction_id = s.transaction_id AND jl_orig.debit > 0
            WHERE t.business_id = p_business_id
              AND t.date >= p_start_date
              AND t.date <= p_end_date
              AND COALESCE(sp.status, 'active') = 'active'
              AND s.payment_status <> 'cancelled'
        ) eff
        JOIN public.accounts a ON eff.account_id = a.id
        WHERE a.type = 'EXPENSE'
          AND COALESCE(a.sub_type, '') <> 'income_tax'
          AND a.code <> '506000'
        GROUP BY a.id, a.code, a.name, a.type, a.sub_type
        HAVING SUM(eff.amount) <> 0
        ORDER BY a.code ASC
    ),
    ops_suppliers_q AS (
        SELECT
            a.id AS account_id,
            a.code,
            a.name,
            a.type,
            a.sub_type,
            SUM(eff.amount) AS amount
        FROM (
            -- 1. Cash/Bank Purchase Payments resolved 1-to-1 via LATERAL (excludes non-cash supplier_credit 105200)
            SELECT
                COALESCE(jl_orig.account_id, v_default_payable_account_id, v_default_cogs_account_id) AS account_id,
                pp.amount AS amount
            FROM public.transactions t
            JOIN public.purchase_payments pp ON pp.transaction_id = t.id
            JOIN public.purchases p ON pp.purchase_id = p.id
            LEFT JOIN LATERAL (
                SELECT jl_sub.account_id
                FROM public.journal_lines jl_sub
                JOIN public.accounts acc_sub ON acc_sub.id = jl_sub.account_id
                WHERE jl_sub.transaction_id = p.transaction_id
                  AND jl_sub.debit > 0
                  AND acc_sub.type <> 'EXPENSE'
                ORDER BY
                  CASE WHEN acc_sub.code = '102000' THEN 0 ELSE 1 END,
                  jl_sub.debit DESC
                LIMIT 1
            ) jl_orig ON TRUE
            WHERE t.business_id = p_business_id
              AND t.date >= p_start_date
              AND t.date <= p_end_date
              AND COALESCE(pp.is_supplier_credit, false) = false

            UNION ALL

            -- 2. Direct cash lines to suppliers / inventory / prepaid assets (includes payment void reversals)
            SELECT
                cl.account_id,
                (cl.debit - cl.credit) AS amount
            FROM counter_lines cl
            WHERE NOT cl.is_subledger_payment
        ) eff
        JOIN public.accounts a ON eff.account_id = a.id
        WHERE (
            a.sub_type IN ('payable', 'cogs')
            OR (a.type = 'ASSET' AND a.sub_type = 'current_assets')
            OR (a.sub_type IS NULL AND (
                (a.code LIKE '201%' AND a.code NOT LIKE '2012%')
                OR LOWER(a.name) LIKE '%pemasok%'
                OR a.code = '501000'
                OR a.code LIKE '102%'
                OR a.code LIKE '104%'
                OR a.code LIKE '105%'
                OR LOWER(a.name) LIKE '%persediaan%'
            ))
        )
        AND a.type <> 'EXPENSE'
        GROUP BY a.id, a.code, a.name, a.type, a.sub_type
        HAVING SUM(eff.amount) <> 0
        ORDER BY a.code ASC
    ),
    ops_taxes_q AS (
        SELECT
            a.id AS account_id,
            a.code,
            a.name,
            a.type,
            a.sub_type,
            SUM(eff.amount) AS amount
        FROM (
            SELECT
                cl.account_id,
                (cl.debit - cl.credit) AS amount
            FROM counter_lines cl
            WHERE NOT cl.is_subledger_payment

            UNION ALL

            SELECT
                e.category_account_id AS account_id,
                ep.amount AS amount
            FROM public.transactions t
            JOIN public.expense_payments ep ON ep.transaction_id = t.id
            JOIN public.expenses e ON ep.expense_id = e.id
            WHERE t.business_id = p_business_id
              AND t.date >= p_start_date
              AND t.date <= p_end_date
              AND e.category_account_id IS NOT NULL
        ) eff
        JOIN public.accounts a ON eff.account_id = a.id
        WHERE (
            (a.type = 'LIABILITY' AND (a.sub_type = 'current_liabilities' OR (a.sub_type IS NULL AND a.code LIKE '2012%')))
            OR (a.type = 'EXPENSE' AND (a.sub_type = 'income_tax' OR a.code = '506000'))
        )
        GROUP BY a.id, a.code, a.name, a.type, a.sub_type
        HAVING SUM(eff.amount) <> 0
        ORDER BY a.code ASC
    ),
    inv_outflows_q AS (
        SELECT
            a.id AS account_id,
            a.code,
            a.name,
            a.type,
            a.sub_type,
            SUM(eff.amount) AS amount
        FROM (
            SELECT
                cl.account_id,
                (cl.debit - cl.credit) AS amount
            FROM counter_lines cl
            WHERE NOT cl.is_subledger_payment

            UNION ALL

            SELECT
                e.category_account_id AS account_id,
                ep.amount AS amount
            FROM public.transactions t
            JOIN public.expense_payments ep ON ep.transaction_id = t.id
            JOIN public.expenses e ON ep.expense_id = e.id
            WHERE t.business_id = p_business_id
              AND t.date >= p_start_date
              AND t.date <= p_end_date
              AND e.category_account_id IS NOT NULL
        ) eff
        JOIN public.accounts a ON eff.account_id = a.id
        WHERE a.type = 'ASSET'
          AND (
              a.sub_type IN ('fixed_assets', 'non_current_assets', 'other_assets')
              OR (a.sub_type IS NULL AND (a.code LIKE '12%' OR a.code LIKE '13%'))
          )
        GROUP BY a.id, a.code, a.name, a.type, a.sub_type
        HAVING SUM(eff.amount) <> 0
        ORDER BY a.code ASC
    ),
    fin_flows_q AS (
        SELECT
            a.id AS account_id,
            a.code,
            a.name,
            a.type,
            a.sub_type,
            SUM(cl.credit - cl.debit) AS amount
        FROM counter_lines cl
        JOIN public.accounts a ON cl.account_id = a.id
        WHERE a.type = 'EQUITY'
           OR (
               a.type = 'LIABILITY'
               AND (
                   a.sub_type = 'non_current_liabilities'
                   OR (a.sub_type IS NULL AND (a.code LIKE '21%' OR a.code LIKE '22%'))
               )
           )
        GROUP BY a.id, a.code, a.name, a.type, a.sub_type
        HAVING SUM(cl.credit - cl.debit) <> 0
        ORDER BY a.code ASC
    )
    SELECT
        (SELECT COALESCE(json_agg(row_to_json(r)), '[]'::json) FROM ops_inflows_q r),
        (SELECT COALESCE(json_agg(row_to_json(r)), '[]'::json) FROM ops_expenses_q r),
        (SELECT COALESCE(json_agg(row_to_json(r)), '[]'::json) FROM ops_suppliers_q r),
        (SELECT COALESCE(json_agg(row_to_json(r)), '[]'::json) FROM ops_taxes_q r),
        (SELECT COALESCE(json_agg(row_to_json(r)), '[]'::json) FROM inv_outflows_q r),
        (SELECT COALESCE(json_agg(row_to_json(r)), '[]'::json) FROM fin_flows_q r)
    INTO
        v_ops_inflows,
        v_ops_outflows_expenses,
        v_ops_outflows_suppliers,
        v_ops_outflows_taxes,
        v_inv_outflows,
        v_fin_flows;

    RETURN json_build_object(
        'starting_cash', v_starting_cash,
        'ending_cash', v_ending_cash,
        'net_change', v_ending_cash - v_starting_cash,
        'ops_inflows', v_ops_inflows,
        'ops_outflows_suppliers', v_ops_outflows_suppliers,
        'ops_outflows_expenses', v_ops_outflows_expenses,
        'ops_outflows_taxes', v_ops_outflows_taxes,
        'inv_outflows', v_inv_outflows,
        'fin_flows', v_fin_flows
    );
END;
$$;

GRANT EXECUTE ON FUNCTION public.get_cash_flow_summary(uuid, timestamptz, timestamptz) TO authenticated, service_role;

-- 5. RPC: pay_purchases_batch_v1 (100% ACID, Canonical Lock Ordering, Idempotent, 1-1 Ledger per Bill)
CREATE OR REPLACE FUNCTION public.pay_purchases_batch_v1(payload jsonb)
RETURNS jsonb AS $$
DECLARE
  v_business_id UUID;
  v_supplier_id UUID;
  v_contact_id UUID;
  v_date DATE;
  v_payment_account_id UUID;
  v_is_credit BOOLEAN;
  v_reference TEXT;
  v_attachment TEXT;
  v_notes TEXT;
  v_idempotency_key TEXT;
  v_payment_number TEXT;
  v_existing_batch RECORD;
  v_batch_id UUID;
  v_total_amount NUMERIC := 0;
  v_total_write_off NUMERIC := 0;
  v_sorted_purchase_ids UUID[];
  v_alloc jsonb;
  v_p RECORD;
  v_alloc_purchase_id UUID;
  v_alloc_amount NUMERIC;
  v_alloc_write_off NUMERIC;
  v_alloc_wo_account_id UUID;
  v_total_cleared NUMERIC;
  v_new_amount_paid NUMERIC;
  v_effective_total NUMERIC;
  v_new_pay_status TEXT;
  v_tx_id UUID;
  v_pay_id UUID;
  v_cur_credit_bal NUMERIC := 0;
  v_new_credit_bal NUMERIC := 0;
  v_jl_debit NUMERIC;
  v_jl_credit NUMERIC;
  v_seq_num INT;
  v_month_prefix TEXT;
  v_payments_out jsonb := '[]'::jsonb;
  v_purchases_out jsonb := '[]'::jsonb;
BEGIN
  v_business_id := (payload->>'business_id')::UUID;
  v_supplier_id := NULLIF(payload->>'supplier_id', '')::UUID;
  v_contact_id := NULLIF(payload->>'contact_id', '')::UUID;
  v_date := COALESCE(NULLIF(payload->>'date', '')::DATE, current_date);
  v_payment_account_id := NULLIF(payload->>'payment_method_account_id', '')::UUID;
  v_is_credit := COALESCE((payload->>'use_supplier_credit')::BOOLEAN, false);
  v_reference := NULLIF(trim(COALESCE(payload->>'reference_number', '')), '');
  v_attachment := NULLIF(trim(COALESCE(payload->>'attachment_url', '')), '');
  v_notes := NULLIF(trim(COALESCE(payload->>'notes', '')), '');
  v_idempotency_key := NULLIF(trim(COALESCE(payload->>'idempotency_key', '')), '');
  v_payment_number := NULLIF(trim(COALESCE(payload->>'payment_number', '')), '');

  -- Multi-Tenant Guard
  IF auth.uid() IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.businesses WHERE id = v_business_id AND owner_id = auth.uid()
    UNION ALL
    SELECT 1 FROM public.business_staff WHERE business_id = v_business_id AND profile_id = auth.uid()
  ) THEN
    RAISE EXCEPTION 'Akses ditolak untuk unit bisnis ini';
  END IF;

  -- Idempotency short-circuit
  IF v_idempotency_key IS NOT NULL THEN
    SELECT * INTO v_existing_batch
    FROM public.purchase_payment_batches
    WHERE business_id = v_business_id AND idempotency_key = v_idempotency_key
    LIMIT 1;

    IF FOUND THEN
      RETURN jsonb_build_object(
        'success', true,
        'idempotent_replay', true,
        'batch_id', v_existing_batch.id,
        'payment_number', v_existing_batch.payment_number,
        'total_amount', v_existing_batch.total_amount,
        'status', v_existing_batch.status
      );
    END IF;
  END IF;

  -- Validate allocations array
  IF payload->'allocations' IS NULL OR jsonb_typeof(payload->'allocations') <> 'array'
     OR jsonb_array_length(payload->'allocations') = 0 THEN
    RAISE EXCEPTION 'Daftar alokasi faktur tidak boleh kosong';
  END IF;

  IF NOT v_is_credit AND v_payment_account_id IS NULL THEN
    RAISE EXCEPTION 'Akun Kas/Bank pembayaran wajib dipilih';
  END IF;

  -- Extract sorted distinct purchase_ids & compute totals
  SELECT
    array_agg(DISTINCT (x->>'purchase_id')::UUID ORDER BY (x->>'purchase_id')::UUID ASC),
    COALESCE(SUM(COALESCE((x->>'amount')::NUMERIC, 0)), 0),
    COALESCE(SUM(CASE WHEN v_is_credit THEN 0 ELSE COALESCE((x->>'write_off_amount')::NUMERIC, 0) END), 0)
  INTO v_sorted_purchase_ids, v_total_amount, v_total_write_off
  FROM jsonb_array_elements(payload->'allocations') AS x;

  IF array_length(v_sorted_purchase_ids, 1) IS NULL OR v_total_amount <= 0 THEN
    RAISE EXCEPTION 'Total nominal pembayaran harus lebih dari 0';
  END IF;

  IF array_length(v_sorted_purchase_ids, 1) <> jsonb_array_length(payload->'allocations') THEN
    RAISE EXCEPTION 'Terdapat duplikasi faktur di dalam satu batch pembayaran';
  END IF;

  -- Resolve contact_id from supplier_id if omitted
  IF v_contact_id IS NULL AND v_supplier_id IS NOT NULL THEN
    SELECT id INTO v_contact_id
    FROM public.contacts
    WHERE business_id = v_business_id AND legacy_supplier_id = v_supplier_id
    LIMIT 1;
  END IF;

  -- LOCK HIERARCHY STEP 1: Lock supplier_credits if using supplier credit
  IF v_is_credit THEN
    IF v_contact_id IS NULL THEN
      RAISE EXCEPTION 'Kontak pemasok tidak ditemukan untuk penebusan kredit';
    END IF;

    SELECT balance INTO v_cur_credit_bal
    FROM public.supplier_credits
    WHERE business_id = v_business_id AND contact_id = v_contact_id
    FOR UPDATE;

    IF COALESCE(v_cur_credit_bal, 0) < v_total_amount - 0.01 THEN
      RAISE EXCEPTION 'Saldo kredit pemasok tidak mencukupi (tersedia: %, diminta: %)',
        COALESCE(v_cur_credit_bal, 0), v_total_amount;
    END IF;
    v_new_credit_bal := v_cur_credit_bal;
  END IF;

  -- LOCK HIERARCHY STEP 2: Canonical Lock Ordering on purchases (ORDER BY id ASC)
  PERFORM 1
  FROM public.purchases
  WHERE business_id = v_business_id AND id = ANY(v_sorted_purchase_ids)
  ORDER BY id ASC
  FOR UPDATE;

  -- Auto-generate payment_number if not supplied
  IF v_payment_number IS NULL THEN
    v_month_prefix := 'PAY-' || to_char(v_date, 'YYYYMM') || '-';
    SELECT COALESCE(MAX(
      CASE
        WHEN payment_number ~ ('^' || v_month_prefix || '[0-9]+$')
        THEN substring(payment_number from length(v_month_prefix) + 1)::INT
        ELSE 0
      END
    ), 0) + 1
    INTO v_seq_num
    FROM public.purchase_payment_batches
    WHERE business_id = v_business_id
      AND payment_number LIKE (v_month_prefix || '%');

    v_payment_number := v_month_prefix || lpad(v_seq_num::TEXT, 4, '0');
  END IF;

  -- Insert Batch Header
  INSERT INTO public.purchase_payment_batches (
    business_id, payment_number, supplier_id, contact_id, date,
    payment_method_account_id, is_supplier_credit, total_amount, total_write_off,
    reference_number, attachment_url, notes, idempotency_key, status, created_by
  ) VALUES (
    v_business_id, v_payment_number, v_supplier_id, v_contact_id, v_date,
    v_payment_account_id, v_is_credit, v_total_amount, v_total_write_off,
    v_reference, v_attachment, v_notes, v_idempotency_key, 'posted', auth.uid()
  ) RETURNING id INTO v_batch_id;

  -- Process each allocation 1-by-1 with its own ledger transaction (1-1 AP parity)
  FOR v_alloc IN SELECT * FROM jsonb_array_elements(payload->'allocations') LOOP
    v_alloc_purchase_id := (v_alloc->>'purchase_id')::UUID;
    v_alloc_amount := COALESCE((v_alloc->>'amount')::NUMERIC, 0);
    v_alloc_write_off := CASE WHEN v_is_credit THEN 0 ELSE COALESCE((v_alloc->>'write_off_amount')::NUMERIC, 0) END;
    v_alloc_wo_account_id := NULLIF(v_alloc->>'write_off_account_id', '')::UUID;

    IF v_alloc_amount <= 0 THEN
      RAISE EXCEPTION 'Nominal alokasi per faktur harus lebih dari 0';
    END IF;

    SELECT * INTO v_p
    FROM public.purchases
    WHERE id = v_alloc_purchase_id AND business_id = v_business_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Faktur pembelian % tidak ditemukan', v_alloc_purchase_id;
    END IF;

    IF COALESCE(v_p.document_status, 'ordered') IN ('draft', 'void') THEN
      RAISE EXCEPTION 'Pembelian % berstatus % tidak dapat dibayar', v_p.purchase_number, v_p.document_status;
    END IF;

    IF v_supplier_id IS NOT NULL AND v_p.supplier_id IS NOT NULL AND v_p.supplier_id <> v_supplier_id THEN
      RAISE EXCEPTION 'Faktur % bukan milik pemasok yang dipilih', v_p.purchase_number;
    END IF;

    v_total_cleared := v_alloc_amount + v_alloc_write_off;
    v_new_amount_paid := COALESCE(v_p.amount_paid, 0) + v_total_cleared;
    v_effective_total := GREATEST(0, COALESCE(v_p.grand_total, 0) - COALESCE(v_p.returned_payable_amount, 0));

    IF v_new_amount_paid > (v_effective_total + 0.01) THEN
      RAISE EXCEPTION 'Pembayaran untuk % melebihi sisa tagihan (sisa: %, dibayar: %)',
        v_p.purchase_number,
        GREATEST(0, v_effective_total - COALESCE(v_p.amount_paid, 0)),
        v_total_cleared;
    END IF;

    -- Validate balanced journal_lines for this allocation
    SELECT COALESCE(SUM(COALESCE(x.debit, 0)), 0), COALESCE(SUM(COALESCE(x.credit, 0)), 0)
    INTO v_jl_debit, v_jl_credit
    FROM jsonb_to_recordset(v_alloc->'journal_lines') AS x(account_id UUID, debit NUMERIC, credit NUMERIC);

    IF ABS(v_jl_debit - v_jl_credit) > 0.01 OR v_jl_debit <= 0 THEN
      RAISE EXCEPTION 'Jurnal pembayaran untuk % tidak seimbang (Dr %, Cr %)',
        v_p.purchase_number, v_jl_debit, v_jl_credit;
    END IF;

    v_new_pay_status := CASE WHEN v_new_amount_paid >= (v_effective_total - 0.01) THEN 'paid' ELSE 'partial' END;

    -- Insert 1-1 ledger transaction for this purchase
    INSERT INTO public.transactions (business_id, date, description)
    VALUES (
      v_business_id,
      v_date,
      CASE WHEN v_is_credit
        THEN 'Pembayaran Pembelian (Kredit Pemasok) ' || v_payment_number || ': ' || v_p.purchase_number
        ELSE 'Pembayaran Pembelian ' || v_payment_number || ': ' || v_p.purchase_number
      END
    ) RETURNING id INTO v_tx_id;

    INSERT INTO public.journal_lines (transaction_id, account_id, debit, credit)
    SELECT v_tx_id, x.account_id, COALESCE(x.debit, 0), COALESCE(x.credit, 0)
    FROM jsonb_to_recordset(v_alloc->'journal_lines') AS x(account_id UUID, debit NUMERIC, credit NUMERIC);

    INSERT INTO public.purchase_payments (
      business_id, purchase_id, batch_id, payment_number, transaction_id, date,
      amount, payment_method_account_id, write_off_amount, write_off_account_id,
      reference_number, notes, attachment_url, is_advance, is_supplier_credit, status
    ) VALUES (
      v_business_id, v_alloc_purchase_id, v_batch_id, v_payment_number, v_tx_id, v_date,
      v_alloc_amount, v_payment_account_id, v_alloc_write_off, v_alloc_wo_account_id,
      v_reference, v_notes, v_attachment,
      (COALESCE(v_p.receipt_status, 'full') = 'none'),
      v_is_credit, 'posted'
    ) RETURNING id INTO v_pay_id;

    IF v_is_credit THEN
      v_new_credit_bal := v_new_credit_bal - v_alloc_amount;
      INSERT INTO public.supplier_credit_ledger (
        business_id, contact_id, supplier_id, entry_type, amount, balance_after,
        purchase_id, purchase_payment_id, description, created_by
      ) VALUES (
        v_business_id, v_contact_id, COALESCE(v_supplier_id, v_p.supplier_id),
        'redeemed', -v_alloc_amount, v_new_credit_bal,
        v_alloc_purchase_id, v_pay_id,
        'Pemakaian Kredit ' || v_payment_number || ' untuk ' || v_p.purchase_number,
        auth.uid()
      );
    END IF;

    UPDATE public.purchases
    SET amount_paid = v_new_amount_paid,
        payment_status = v_new_pay_status,
        updated_at = now()
    WHERE id = v_alloc_purchase_id AND business_id = v_business_id;

    v_payments_out := v_payments_out || jsonb_build_object(
      'id', v_pay_id,
      'purchase_id', v_alloc_purchase_id,
      'purchase_number', v_p.purchase_number,
      'transaction_id', v_tx_id,
      'amount', v_alloc_amount,
      'write_off_amount', v_alloc_write_off,
      'status', 'posted'
    );

    v_purchases_out := v_purchases_out || jsonb_build_object(
      'id', v_alloc_purchase_id,
      'purchase_number', v_p.purchase_number,
      'amount_paid', v_new_amount_paid,
      'payment_status', v_new_pay_status,
      'remaining', GREATEST(0, v_effective_total - v_new_amount_paid)
    );
  END LOOP;

  IF v_is_credit THEN
    UPDATE public.supplier_credits
    SET balance = v_new_credit_bal,
        lifetime_redeemed = lifetime_redeemed + v_total_amount,
        updated_at = now()
    WHERE business_id = v_business_id AND contact_id = v_contact_id;
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'idempotent_replay', false,
    'batch_id', v_batch_id,
    'payment_number', v_payment_number,
    'date', v_date,
    'total_amount', v_total_amount,
    'total_write_off', v_total_write_off,
    'is_supplier_credit', v_is_credit,
    'status', 'posted',
    'payments', v_payments_out,
    'updated_purchases', v_purchases_out,
    'supplier_credit_balance_after', CASE WHEN v_is_credit THEN v_new_credit_bal ELSE NULL END
  );
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

REVOKE ALL ON FUNCTION public.pay_purchases_batch_v1(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.pay_purchases_batch_v1(jsonb) TO authenticated, service_role;

-- 6. RPC: void_purchase_payment_v1 (Supports Single Allocation Void OR Full Batch Void,
--    Append-Only Reversal, Return Refund/Credit Guard, Auto-Restore Supplier Credit)
CREATE OR REPLACE FUNCTION public.void_purchase_payment_v1(payload jsonb)
RETURNS jsonb AS $$
DECLARE
  v_business_id UUID;
  v_payment_id UUID;
  v_batch_id UUID;
  v_reason TEXT;
  v_reversal_date DATE;
  v_target_payment_ids UUID[];
  v_target_purchase_ids UUID[];
  v_affected_batch_ids UUID[];
  v_has_credit BOOLEAN := false;
  v_pay RECORD;
  v_p RECORD;
  v_rev_tx_id UUID;
  v_new_amount_paid NUMERIC;
  v_effective_total NUMERIC;
  v_settled_returns NUMERIC;
  v_new_pay_status TEXT;
  v_contact_id UUID;
  v_cur_credit_bal NUMERIC;
  v_new_credit_bal NUMERIC;
  v_bid UUID;
  v_active_count INT;
  v_batch_status TEXT;
  v_voided_ids jsonb := '[]'::jsonb;
  v_purchases_out jsonb := '[]'::jsonb;
BEGIN
  v_business_id := (payload->>'business_id')::UUID;
  v_payment_id := NULLIF(payload->>'payment_id', '')::UUID;
  v_batch_id := NULLIF(payload->>'batch_id', '')::UUID;
  v_reason := COALESCE(NULLIF(trim(COALESCE(payload->>'reason', '')), ''), 'Dibatalkan pengguna');
  v_reversal_date := COALESCE(NULLIF(payload->>'reversal_date', '')::DATE, current_date);

  IF v_payment_id IS NULL AND v_batch_id IS NULL THEN
    RAISE EXCEPTION 'payment_id atau batch_id wajib diisi';
  END IF;

  IF auth.uid() IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.businesses WHERE id = v_business_id AND owner_id = auth.uid()
    UNION ALL
    SELECT 1 FROM public.business_staff WHERE business_id = v_business_id AND profile_id = auth.uid()
  ) THEN
    RAISE EXCEPTION 'Akses ditolak untuk unit bisnis ini';
  END IF;

  -- Resolve target active purchase_payments
  IF v_payment_id IS NOT NULL THEN
    SELECT
      array_agg(id ORDER BY id ASC),
      array_agg(DISTINCT purchase_id ORDER BY purchase_id ASC),
      array_agg(DISTINCT batch_id) FILTER (WHERE batch_id IS NOT NULL),
      bool_or(COALESCE(is_supplier_credit, false))
    INTO v_target_payment_ids, v_target_purchase_ids, v_affected_batch_ids, v_has_credit
    FROM public.purchase_payments
    WHERE id = v_payment_id
      AND business_id = v_business_id
      AND COALESCE(status, 'posted') = 'posted';
  ELSE
    SELECT
      array_agg(id ORDER BY id ASC),
      array_agg(DISTINCT purchase_id ORDER BY purchase_id ASC),
      ARRAY[v_batch_id],
      bool_or(COALESCE(is_supplier_credit, false))
    INTO v_target_payment_ids, v_target_purchase_ids, v_affected_batch_ids, v_has_credit
    FROM public.purchase_payments
    WHERE batch_id = v_batch_id
      AND business_id = v_business_id
      AND COALESCE(status, 'posted') = 'posted';
  END IF;

  IF v_target_payment_ids IS NULL OR array_length(v_target_payment_ids, 1) IS NULL THEN
    RAISE EXCEPTION 'Pembayaran tidak ditemukan atau sudah dibatalkan sebelumnya';
  END IF;

  -- Canonical Lock Ordering: batches -> purchases (ASC) -> purchase_payments (ASC)
  IF v_affected_batch_ids IS NOT NULL AND array_length(v_affected_batch_ids, 1) > 0 THEN
    PERFORM 1 FROM public.purchase_payment_batches
    WHERE business_id = v_business_id AND id = ANY(v_affected_batch_ids)
    ORDER BY id ASC
    FOR UPDATE;
  END IF;

  PERFORM 1 FROM public.purchases
  WHERE business_id = v_business_id AND id = ANY(v_target_purchase_ids)
  ORDER BY id ASC
  FOR UPDATE;

  PERFORM 1 FROM public.purchase_payments
  WHERE business_id = v_business_id AND id = ANY(v_target_payment_ids)
  ORDER BY id ASC
  FOR UPDATE;

  -- Process each payment row in deterministic order
  FOR v_pay IN
    SELECT * FROM public.purchase_payments
    WHERE business_id = v_business_id AND id = ANY(v_target_payment_ids)
    ORDER BY id ASC
  LOOP
    SELECT * INTO v_p
    FROM public.purchases
    WHERE id = v_pay.purchase_id AND business_id = v_business_id;

    IF NOT FOUND THEN
      RAISE EXCEPTION 'Faktur pembelian terkait tidak ditemukan';
    END IF;

    IF COALESCE(v_p.document_status, 'ordered') = 'void' THEN
      RAISE EXCEPTION 'Faktur % sudah berstatus void', v_p.purchase_number;
    END IF;

    v_new_amount_paid := GREATEST(0, COALESCE(v_p.amount_paid, 0) - (COALESCE(v_pay.amount, 0) + COALESCE(v_pay.write_off_amount, 0)));

    -- Guard against active cash_refund / supplier_credit purchase returns
    SELECT COALESCE(SUM(COALESCE(cash_refund_amount, 0) + COALESCE(supplier_credit_amount, 0)), 0)
    INTO v_settled_returns
    FROM public.purchase_returns
    WHERE business_id = v_business_id
      AND purchase_id = v_p.id
      AND status = 'posted';

    IF v_settled_returns > 0.01 AND v_new_amount_paid < (v_settled_returns - 0.01) THEN
      RAISE EXCEPTION 'Pembayaran untuk % tidak dapat dibatalkan karena faktur ini sudah memiliki retur refund/kredit aktif (Rp %). Batalkan (void) retur terkait terlebih dahulu.',
        v_p.purchase_number, round(v_settled_returns);
    END IF;

    -- Append-only compensating reversal journal entry
    v_rev_tx_id := NULL;
    IF v_pay.transaction_id IS NOT NULL THEN
      INSERT INTO public.transactions (business_id, date, description)
      VALUES (
        v_business_id,
        v_reversal_date,
        'VOID Pembayaran ' || COALESCE(v_pay.payment_number, v_p.purchase_number) || ' (' || v_reason || ')'
      ) RETURNING id INTO v_rev_tx_id;

      INSERT INTO public.journal_lines (transaction_id, account_id, debit, credit)
      SELECT v_rev_tx_id, account_id, credit, debit
      FROM public.journal_lines
      WHERE transaction_id = v_pay.transaction_id;
    END IF;

    -- Mark purchase_payments as void (Zero DELETE)
    UPDATE public.purchase_payments
    SET status = 'void',
        voided_at = now(),
        voided_by = auth.uid(),
        void_reason = v_reason,
        reversal_transaction_id = v_rev_tx_id,
        updated_at = now()
    WHERE id = v_pay.id AND business_id = v_business_id;

    -- Auto-restore supplier credit if this payment was a supplier credit redemption
    IF COALESCE(v_pay.is_supplier_credit, false) THEN
      SELECT contact_id INTO v_contact_id
      FROM public.supplier_credit_ledger
      WHERE business_id = v_business_id AND purchase_payment_id = v_pay.id
      LIMIT 1;

      IF v_contact_id IS NULL AND v_p.supplier_id IS NOT NULL THEN
        SELECT id INTO v_contact_id
        FROM public.contacts
        WHERE business_id = v_business_id AND legacy_supplier_id = v_p.supplier_id
        LIMIT 1;
      END IF;

      IF v_contact_id IS NOT NULL THEN
        INSERT INTO public.supplier_credits (business_id, contact_id, balance, lifetime_issued, lifetime_redeemed)
        VALUES (v_business_id, v_contact_id, 0, 0, 0)
        ON CONFLICT (business_id, contact_id) DO NOTHING;

        SELECT balance INTO v_cur_credit_bal
        FROM public.supplier_credits
        WHERE business_id = v_business_id AND contact_id = v_contact_id
        FOR UPDATE;

        v_new_credit_bal := COALESCE(v_cur_credit_bal, 0) + v_pay.amount;

        UPDATE public.supplier_credits
        SET balance = v_new_credit_bal,
            lifetime_redeemed = GREATEST(0, lifetime_redeemed - v_pay.amount),
            updated_at = now()
        WHERE business_id = v_business_id AND contact_id = v_contact_id;

        INSERT INTO public.supplier_credit_ledger (
          business_id, contact_id, supplier_id, entry_type, amount, balance_after,
          purchase_id, purchase_payment_id, description, created_by
        ) VALUES (
          v_business_id, v_contact_id, v_p.supplier_id, 'reversed', v_pay.amount, v_new_credit_bal,
          v_p.id, v_pay.id,
          'Pengembalian Kredit (Void Pembayaran ' || COALESCE(v_pay.payment_number, v_p.purchase_number) || ')',
          auth.uid()
        );
      END IF;
    END IF;

    -- Recalculate purchase payment_status deterministically
    v_effective_total := GREATEST(0, COALESCE(v_p.grand_total, 0) - COALESCE(v_p.returned_payable_amount, 0));
    IF v_new_amount_paid <= 0.01 THEN
      v_new_amount_paid := 0;
      v_new_pay_status := CASE WHEN v_effective_total <= 0.01 THEN 'paid' ELSE 'unpaid' END;
    ELSIF v_new_amount_paid >= (v_effective_total - 0.01) THEN
      v_new_pay_status := 'paid';
    ELSE
      v_new_pay_status := 'partial';
    END IF;

    UPDATE public.purchases
    SET amount_paid = v_new_amount_paid,
        payment_status = v_new_pay_status,
        updated_at = now()
    WHERE id = v_p.id AND business_id = v_business_id;

    v_voided_ids := v_voided_ids || to_jsonb(v_pay.id);
    v_purchases_out := v_purchases_out || jsonb_build_object(
      'id', v_p.id,
      'purchase_number', v_p.purchase_number,
      'amount_paid', v_new_amount_paid,
      'payment_status', v_new_pay_status,
      'remaining', GREATEST(0, v_effective_total - v_new_amount_paid)
    );
  END LOOP;

  -- Sync parent batch status (posted -> partial_void -> void)
  v_batch_status := NULL;
  IF v_affected_batch_ids IS NOT NULL THEN
    FOREACH v_bid IN ARRAY v_affected_batch_ids LOOP
      SELECT COUNT(*) INTO v_active_count
      FROM public.purchase_payments
      WHERE business_id = v_business_id
        AND batch_id = v_bid
        AND COALESCE(status, 'posted') = 'posted';

      v_batch_status := CASE WHEN v_active_count = 0 THEN 'void' ELSE 'partial_void' END;

      UPDATE public.purchase_payment_batches
      SET status = v_batch_status,
          voided_at = CASE WHEN v_active_count = 0 THEN now() ELSE voided_at END,
          voided_by = CASE WHEN v_active_count = 0 THEN auth.uid() ELSE voided_by END,
          void_reason = CASE WHEN v_active_count = 0 THEN v_reason ELSE void_reason END,
          updated_at = now()
      WHERE id = v_bid AND business_id = v_business_id;
    END LOOP;
  END IF;

  RETURN jsonb_build_object(
    'success', true,
    'voided_payment_ids', v_voided_ids,
    'batch_status', v_batch_status,
    'updated_purchases', v_purchases_out
  );
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

REVOKE ALL ON FUNCTION public.void_purchase_payment_v1(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.void_purchase_payment_v1(jsonb) TO authenticated, service_role;

-- 7. Harden void_purchase_v1 so voiding a PO also restores supplier_credits & syncs parent batch status
CREATE OR REPLACE FUNCTION public.void_purchase_v1(p_business_id UUID, p_purchase_id UUID, p_reason TEXT DEFAULT NULL)
RETURNS jsonb AS $$
DECLARE
  v_p RECORD;
  v_reason TEXT := COALESCE(NULLIF(trim(COALESCE(p_reason, '')), ''), 'Dibatalkan pengguna');
  v_main_rev_tx_id UUID;
  v_rec_rev_tx_id UUID;
  v_pay_rev_tx_id UUID;
  v_rec RECORD;
  v_pay RECORD;
  v_sm RECORD;
  v_contact_id UUID;
  v_cur_credit_bal NUMERIC;
  v_new_credit_bal NUMERIC;
  v_active_in_batch INT;
BEGIN
  IF auth.uid() IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.businesses WHERE id = p_business_id AND owner_id = auth.uid()
    UNION ALL
    SELECT 1 FROM public.business_staff WHERE business_id = p_business_id AND profile_id = auth.uid()
  ) THEN
    RAISE EXCEPTION 'Access denied for business %', p_business_id;
  END IF;

  SELECT * INTO v_p
  FROM public.purchases
  WHERE id = p_purchase_id AND business_id = p_business_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Pembelian tidak ditemukan';
  END IF;

  IF v_p.document_status = 'void' THEN
    RAISE EXCEPTION 'Pembelian sudah berstatus void';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.purchase_returns
    WHERE purchase_id = p_purchase_id AND business_id = p_business_id AND status = 'posted'
  ) THEN
    RAISE EXCEPTION 'Pembelian tidak dapat di-void karena masih memiliki retur aktif. Batalkan (void) retur terlebih dahulu.';
  END IF;

  IF v_p.document_status = 'draft' THEN
    DELETE FROM public.purchases WHERE id = p_purchase_id AND business_id = p_business_id;
    RETURN jsonb_build_object('success', true, 'action', 'deleted_draft');
  END IF;

  IF v_p.transaction_id IS NOT NULL THEN
    INSERT INTO public.transactions (business_id, date, description)
    VALUES (p_business_id, current_date, 'VOID Pembelian: ' || v_p.purchase_number || ' (' || v_reason || ')')
    RETURNING id INTO v_main_rev_tx_id;

    INSERT INTO public.journal_lines (transaction_id, account_id, debit, credit)
    SELECT v_main_rev_tx_id, account_id, credit, debit
    FROM public.journal_lines
    WHERE transaction_id = v_p.transaction_id;
  END IF;

  FOR v_rec IN
    SELECT * FROM public.purchase_receipts
    WHERE purchase_id = p_purchase_id AND business_id = p_business_id AND status = 'posted'
  LOOP
    IF v_rec.transaction_id IS NOT NULL THEN
      INSERT INTO public.transactions (business_id, date, description)
      VALUES (p_business_id, current_date, 'VOID Penerimaan ' || v_rec.receipt_number || ' (' || v_p.purchase_number || ')')
      RETURNING id INTO v_rec_rev_tx_id;

      INSERT INTO public.journal_lines (transaction_id, account_id, debit, credit)
      SELECT v_rec_rev_tx_id, account_id, credit, debit
      FROM public.journal_lines
      WHERE transaction_id = v_rec.transaction_id;

      UPDATE public.purchase_receipts
      SET status = 'void', voided_at = now(), voided_by = auth.uid(), void_reason = v_reason, reversal_transaction_id = v_rec_rev_tx_id
      WHERE id = v_rec.id;
    ELSE
      UPDATE public.purchase_receipts
      SET status = 'void', voided_at = now(), voided_by = auth.uid(), void_reason = v_reason
      WHERE id = v_rec.id;
    END IF;
  END LOOP;

  FOR v_pay IN
    SELECT * FROM public.purchase_payments
    WHERE purchase_id = p_purchase_id AND business_id = p_business_id AND status = 'posted'
    ORDER BY id ASC
  LOOP
    v_pay_rev_tx_id := NULL;
    IF v_pay.transaction_id IS NOT NULL THEN
      INSERT INTO public.transactions (business_id, date, description)
      VALUES (p_business_id, current_date, 'VOID Pembayaran ' || v_p.purchase_number)
      RETURNING id INTO v_pay_rev_tx_id;

      INSERT INTO public.journal_lines (transaction_id, account_id, debit, credit)
      SELECT v_pay_rev_tx_id, account_id, credit, debit
      FROM public.journal_lines
      WHERE transaction_id = v_pay.transaction_id;
    END IF;

    UPDATE public.purchase_payments
    SET status = 'void', voided_at = now(), voided_by = auth.uid(), void_reason = v_reason, reversal_transaction_id = v_pay_rev_tx_id
    WHERE id = v_pay.id;

    -- Restore supplier credit if payment came from 105200
    IF COALESCE(v_pay.is_supplier_credit, false) THEN
      SELECT contact_id INTO v_contact_id
      FROM public.supplier_credit_ledger
      WHERE business_id = p_business_id AND purchase_payment_id = v_pay.id
      LIMIT 1;

      IF v_contact_id IS NULL AND v_p.supplier_id IS NOT NULL THEN
        SELECT id INTO v_contact_id
        FROM public.contacts
        WHERE business_id = p_business_id AND legacy_supplier_id = v_p.supplier_id
        LIMIT 1;
      END IF;

      IF v_contact_id IS NOT NULL THEN
        INSERT INTO public.supplier_credits (business_id, contact_id, balance, lifetime_issued, lifetime_redeemed)
        VALUES (p_business_id, v_contact_id, 0, 0, 0)
        ON CONFLICT (business_id, contact_id) DO NOTHING;

        SELECT balance INTO v_cur_credit_bal
        FROM public.supplier_credits
        WHERE business_id = p_business_id AND contact_id = v_contact_id
        FOR UPDATE;

        v_new_credit_bal := COALESCE(v_cur_credit_bal, 0) + v_pay.amount;

        UPDATE public.supplier_credits
        SET balance = v_new_credit_bal,
            lifetime_redeemed = GREATEST(0, lifetime_redeemed - v_pay.amount),
            updated_at = now()
        WHERE business_id = p_business_id AND contact_id = v_contact_id;

        INSERT INTO public.supplier_credit_ledger (
          business_id, contact_id, supplier_id, entry_type, amount, balance_after,
          purchase_id, purchase_payment_id, description, created_by
        ) VALUES (
          p_business_id, v_contact_id, v_p.supplier_id, 'reversed', v_pay.amount, v_new_credit_bal,
          v_p.id, v_pay.id,
          'Pengembalian Kredit (Void Pembelian ' || v_p.purchase_number || ')',
          auth.uid()
        );
      END IF;
    END IF;

    -- Sync parent batch status if this payment belonged to a multi-bill batch
    IF v_pay.batch_id IS NOT NULL THEN
      SELECT COUNT(*) INTO v_active_in_batch
      FROM public.purchase_payments
      WHERE business_id = p_business_id AND batch_id = v_pay.batch_id AND COALESCE(status, 'posted') = 'posted';

      UPDATE public.purchase_payment_batches
      SET status = CASE WHEN v_active_in_batch = 0 THEN 'void' ELSE 'partial_void' END,
          voided_at = CASE WHEN v_active_in_batch = 0 THEN now() ELSE voided_at END,
          voided_by = CASE WHEN v_active_in_batch = 0 THEN auth.uid() ELSE voided_by END,
          void_reason = CASE WHEN v_active_in_batch = 0 THEN v_reason ELSE void_reason END,
          updated_at = now()
      WHERE id = v_pay.batch_id AND business_id = p_business_id;
    END IF;
  END LOOP;

  FOR v_sm IN
    SELECT product_id, SUM(qty) AS net_qty, MAX(unit_cost) AS unit_cost
    FROM public.stock_moves
    WHERE business_id = p_business_id AND source_type = 'purchase' AND source_id = p_purchase_id AND bucket = 'main' AND status = 'done'
    GROUP BY product_id
    HAVING SUM(qty) > 0
  LOOP
    INSERT INTO public.stock_moves (
      business_id, product_id, reference, qty, unit_cost, type, source_type, source_id, bucket, status, created_at
    ) VALUES (
      p_business_id, v_sm.product_id, 'VOID-' || v_p.purchase_number, -v_sm.net_qty, v_sm.unit_cost,
      'adjustment', 'purchase', p_purchase_id, 'main', 'done', now()
    );
  END LOOP;

  UPDATE public.purchases
  SET
    document_status = 'void',
    voided_at = now(),
    voided_by = auth.uid(),
    void_reason = v_reason,
    reversal_transaction_id = COALESCE(v_main_rev_tx_id, reversal_transaction_id),
    updated_at = now()
  WHERE id = p_purchase_id AND business_id = p_business_id;

  RETURN jsonb_build_object('success', true, 'action', 'voided');
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

NOTIFY pgrst, 'reload schema';
