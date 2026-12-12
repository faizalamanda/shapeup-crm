-- Migration: 20261212100000_purchase_returns_and_supplier_credits.sql
-- Description:
--   1. Create purchase_returns, purchase_return_items, supplier_credits, and supplier_credit_ledger
--      with multi-tenant union RLS policies (AGENTS.md Rule #15).
--   2. Add qty_returned to purchase_items, returned_payable_amount & returned_total_amount to purchases,
--      and is_supplier_credit to purchase_payments.
--   3. Idempotent backfill for COA 105200 (Kredit / Uang Muka Pemasok).
--   4. Update v_purchase_ledger_balances (security_invoker = true) to include purchase_returns journals.
--   5. Update get_ap_ar_summary so document AP remaining accounts for returned_payable_amount & excludes draft/void.
--   6. Add active return guard to void_purchase_v1.
--   7. Create ACID RPCs: create_purchase_return_v1, void_purchase_return_v1, redeem_supplier_credit_v1.

-- 1. Columns on existing tables
ALTER TABLE public.purchase_items
  ADD COLUMN IF NOT EXISTS qty_returned NUMERIC NOT NULL DEFAULT 0;

ALTER TABLE public.purchases
  ADD COLUMN IF NOT EXISTS returned_payable_amount NUMERIC NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS returned_total_amount NUMERIC NOT NULL DEFAULT 0;

ALTER TABLE public.purchase_payments
  ADD COLUMN IF NOT EXISTS is_supplier_credit BOOLEAN NOT NULL DEFAULT false;

-- 2. Table: public.purchase_returns
CREATE TABLE IF NOT EXISTS public.purchase_returns (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  purchase_id UUID NOT NULL REFERENCES public.purchases(id) ON DELETE CASCADE,
  supplier_id UUID REFERENCES public.suppliers(id) ON DELETE SET NULL,
  contact_id UUID REFERENCES public.contacts(id) ON DELETE SET NULL,
  return_number TEXT NOT NULL,
  tax_return_number TEXT,
  return_date DATE NOT NULL DEFAULT current_date,
  status TEXT NOT NULL DEFAULT 'posted' CHECK (status IN ('posted', 'void')),
  settlement_method TEXT NOT NULL CHECK (settlement_method IN ('reduce_payable', 'cash_refund', 'supplier_credit')),
  refund_account_id UUID REFERENCES public.accounts(id) ON DELETE SET NULL,
  include_tax BOOLEAN NOT NULL DEFAULT true,
  subtotal NUMERIC NOT NULL DEFAULT 0,
  tax_amount NUMERIC NOT NULL DEFAULT 0,
  total NUMERIC NOT NULL DEFAULT 0,
  payable_reduced_amount NUMERIC NOT NULL DEFAULT 0,
  cash_refund_amount NUMERIC NOT NULL DEFAULT 0,
  supplier_credit_amount NUMERIC NOT NULL DEFAULT 0,
  reason TEXT,
  notes TEXT,
  transaction_id UUID REFERENCES public.transactions(id) ON DELETE SET NULL,
  reversal_transaction_id UUID REFERENCES public.transactions(id) ON DELETE SET NULL,
  voided_at TIMESTAMPTZ,
  voided_by UUID,
  void_reason TEXT,
  created_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_purchase_returns_biz_number
  ON public.purchase_returns (business_id, return_number);
CREATE INDEX IF NOT EXISTS idx_purchase_returns_purchase
  ON public.purchase_returns (purchase_id);
CREATE INDEX IF NOT EXISTS idx_purchase_returns_biz_date
  ON public.purchase_returns (business_id, return_date DESC);

ALTER TABLE public.purchase_returns ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Tenant access purchase_returns" ON public.purchase_returns;
CREATE POLICY "Tenant access purchase_returns" ON public.purchase_returns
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

-- 3. Table: public.purchase_return_items
CREATE TABLE IF NOT EXISTS public.purchase_return_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  return_id UUID NOT NULL REFERENCES public.purchase_returns(id) ON DELETE CASCADE,
  purchase_item_id UUID NOT NULL REFERENCES public.purchase_items(id) ON DELETE CASCADE,
  product_id UUID REFERENCES public.products(id) ON DELETE SET NULL,
  variant_id UUID REFERENCES public.product_variants(id) ON DELETE SET NULL,
  description TEXT NOT NULL,
  is_physical BOOLEAN NOT NULL DEFAULT true,
  quantity NUMERIC NOT NULL CHECK (quantity > 0),
  unit_cost NUMERIC NOT NULL DEFAULT 0,
  tax_amount NUMERIC NOT NULL DEFAULT 0,
  line_total NUMERIC NOT NULL DEFAULT 0,
  wac_at_return NUMERIC NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_purchase_return_items_return
  ON public.purchase_return_items (return_id);
CREATE INDEX IF NOT EXISTS idx_purchase_return_items_purchase_item
  ON public.purchase_return_items (purchase_item_id);

ALTER TABLE public.purchase_return_items ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Tenant access purchase_return_items" ON public.purchase_return_items;
CREATE POLICY "Tenant access purchase_return_items" ON public.purchase_return_items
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

-- 4. Tables: public.supplier_credits & public.supplier_credit_ledger (Contact-First for Phase 3 readiness)
CREATE TABLE IF NOT EXISTS public.supplier_credits (
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  contact_id UUID NOT NULL REFERENCES public.contacts(id) ON DELETE CASCADE,
  balance NUMERIC NOT NULL DEFAULT 0 CHECK (balance >= 0),
  lifetime_issued NUMERIC NOT NULL DEFAULT 0,
  lifetime_redeemed NUMERIC NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (business_id, contact_id)
);

ALTER TABLE public.supplier_credits ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Tenant access supplier_credits" ON public.supplier_credits;
CREATE POLICY "Tenant access supplier_credits" ON public.supplier_credits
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

CREATE TABLE IF NOT EXISTS public.supplier_credit_ledger (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id UUID NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  contact_id UUID NOT NULL REFERENCES public.contacts(id) ON DELETE CASCADE,
  supplier_id UUID,
  entry_type TEXT NOT NULL CHECK (entry_type IN ('issued', 'redeemed', 'adjusted', 'reversed')),
  amount NUMERIC NOT NULL,
  balance_after NUMERIC NOT NULL,
  purchase_return_id UUID REFERENCES public.purchase_returns(id) ON DELETE SET NULL,
  purchase_id UUID REFERENCES public.purchases(id) ON DELETE SET NULL,
  purchase_payment_id UUID REFERENCES public.purchase_payments(id) ON DELETE SET NULL,
  description TEXT,
  created_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_supplier_credit_ledger_contact
  ON public.supplier_credit_ledger (business_id, contact_id, created_at DESC);

ALTER TABLE public.supplier_credit_ledger ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Tenant access supplier_credit_ledger" ON public.supplier_credit_ledger;
CREATE POLICY "Tenant access supplier_credit_ledger" ON public.supplier_credit_ledger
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

GRANT SELECT, INSERT, UPDATE, DELETE ON public.purchase_returns TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.purchase_return_items TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.supplier_credits TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.supplier_credit_ledger TO authenticated;
GRANT ALL ON public.purchase_returns TO service_role;
GRANT ALL ON public.purchase_return_items TO service_role;
GRANT ALL ON public.supplier_credits TO service_role;
GRANT ALL ON public.supplier_credit_ledger TO service_role;

-- 5. Idempotent COA backfill for 105200 (Kredit / Uang Muka Pemasok)
INSERT INTO public.accounts (code, name, type, sub_type, business_id)
SELECT '105200', 'Kredit / Uang Muka Pemasok', 'ASSET', 'current_assets', id
FROM public.businesses
ON CONFLICT (business_id, code) DO NOTHING;

-- 6. Update v_purchase_ledger_balances to include purchase_returns journals
DROP VIEW IF EXISTS public.v_purchase_ledger_balances CASCADE;

CREATE VIEW public.v_purchase_ledger_balances
WITH (security_invoker = true) AS
WITH purchase_txs AS (
  SELECT id AS purchase_id, business_id, transaction_id AS tx_id
  FROM public.purchases
  WHERE transaction_id IS NOT NULL
  UNION
  SELECT id AS purchase_id, business_id, reversal_transaction_id AS tx_id
  FROM public.purchases
  WHERE reversal_transaction_id IS NOT NULL
  UNION
  SELECT purchase_id, business_id, transaction_id AS tx_id
  FROM public.purchase_receipts
  WHERE transaction_id IS NOT NULL
  UNION
  SELECT purchase_id, business_id, reversal_transaction_id AS tx_id
  FROM public.purchase_receipts
  WHERE reversal_transaction_id IS NOT NULL
  UNION
  SELECT purchase_id, business_id, transaction_id AS tx_id
  FROM public.purchase_payments
  WHERE transaction_id IS NOT NULL
  UNION
  SELECT purchase_id, business_id, reversal_transaction_id AS tx_id
  FROM public.purchase_payments
  WHERE reversal_transaction_id IS NOT NULL
  UNION
  SELECT purchase_id, business_id, transaction_id AS tx_id
  FROM public.purchase_returns
  WHERE transaction_id IS NOT NULL
  UNION
  SELECT purchase_id, business_id, reversal_transaction_id AS tx_id
  FROM public.purchase_returns
  WHERE reversal_transaction_id IS NOT NULL
)
SELECT
  p.id AS purchase_id,
  p.business_id,
  COALESCE(SUM(CASE WHEN a.code = '201000' THEN jl.credit ELSE 0 END), 0)::NUMERIC AS gl_payable_credit,
  COALESCE(SUM(CASE WHEN a.code = '201000' THEN jl.debit ELSE 0 END), 0)::NUMERIC AS gl_payable_debit,
  GREATEST(
    0,
    COALESCE(SUM(CASE WHEN a.code = '201000' THEN jl.credit - jl.debit ELSE 0 END), 0)
  )::NUMERIC AS gl_payable_balance
FROM public.purchases p
LEFT JOIN purchase_txs pt ON pt.purchase_id = p.id
LEFT JOIN public.journal_lines jl ON jl.transaction_id = pt.tx_id
LEFT JOIN public.accounts a ON a.id = jl.account_id
GROUP BY p.id, p.business_id;

GRANT SELECT ON public.v_purchase_ledger_balances TO authenticated, anon, service_role;

-- 7. Update get_ap_ar_summary so AP document remaining subtracts returned_payable_amount & excludes draft/void
CREATE OR REPLACE FUNCTION public.get_ap_ar_summary(
    p_business_id uuid,
    p_timezone text DEFAULT 'Asia/Jakarta'
)
RETURNS json
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_today date;
    v_due_soon_end date;
    v_ar_account_ids uuid[];
    v_ap_account_ids uuid[];
    v_ap_salary_account_ids uuid[];
    v_ar_ledger_amount numeric := 0;
    v_ap_ledger_amount numeric := 0;
    v_ap_salary_ledger_amount numeric := 0;
    v_ar_doc_amount numeric := 0;
    v_ar_doc_count bigint := 0;
    v_ar_overdue_amount numeric := 0;
    v_ar_overdue_count bigint := 0;
    v_ar_due_soon_amount numeric := 0;
    v_ar_due_soon_count bigint := 0;
    v_ap_doc_amount numeric := 0;
    v_ap_doc_count bigint := 0;
    v_ap_overdue_amount numeric := 0;
    v_ap_overdue_count bigint := 0;
    v_ap_due_soon_amount numeric := 0;
    v_ap_due_soon_count bigint := 0;
    v_ap_purchases_amount numeric := 0;
    v_ap_purchases_count bigint := 0;
    v_ap_expenses_amount numeric := 0;
    v_ap_expenses_count bigint := 0;
BEGIN
    IF COALESCE(current_setting('request.jwt.claim.role', true), '') <> 'service_role'
       AND NOT EXISTS (
           SELECT 1 FROM public.businesses b
           WHERE b.id = p_business_id AND b.owner_id = auth.uid()
           UNION ALL
           SELECT 1 FROM public.business_staff bs
           WHERE bs.business_id = p_business_id AND bs.profile_id = auth.uid()
       ) THEN
        RAISE EXCEPTION 'Unauthorized access to business %', p_business_id
            USING ERRCODE = '42501';
    END IF;

    v_today := (NOW() AT TIME ZONE COALESCE(NULLIF(p_timezone, ''), 'Asia/Jakarta'))::date;
    v_due_soon_end := v_today + 7;

    SELECT ARRAY_AGG(id) INTO v_ar_account_ids
    FROM public.accounts
    WHERE business_id = p_business_id
      AND type = 'ASSET'
      AND (
          sub_type = 'receivable'
          OR code LIKE '103%'
          OR LOWER(name) LIKE '%piutang%'
      );

    SELECT ARRAY_AGG(id) INTO v_ap_account_ids
    FROM public.accounts
    WHERE business_id = p_business_id
      AND type = 'LIABILITY'
      AND (
          sub_type = 'payable'
          OR (
              (code LIKE '201%' OR LOWER(name) LIKE '%hutang%')
              AND code <> '201200'
              AND LOWER(name) NOT LIKE '%pajak%'
              AND LOWER(name) NOT LIKE '%diterima di muka%'
          )
      );

    SELECT ARRAY_AGG(id) INTO v_ap_salary_account_ids
    FROM public.accounts
    WHERE business_id = p_business_id
      AND type = 'LIABILITY'
      AND (code = '201100' OR LOWER(name) LIKE '%gaji%');

    IF v_ar_account_ids IS NOT NULL AND array_length(v_ar_account_ids, 1) > 0 THEN
        SELECT COALESCE(SUM(jl.debit - jl.credit), 0)
        INTO v_ar_ledger_amount
        FROM public.journal_lines jl
        JOIN public.transactions t ON jl.transaction_id = t.id
        WHERE t.business_id = p_business_id
          AND jl.account_id = ANY(v_ar_account_ids);
    END IF;

    IF v_ap_account_ids IS NOT NULL AND array_length(v_ap_account_ids, 1) > 0 THEN
        SELECT
            COALESCE(SUM(jl.credit - jl.debit), 0),
            COALESCE(SUM(CASE WHEN jl.account_id = ANY(COALESCE(v_ap_salary_account_ids, ARRAY[]::uuid[])) THEN jl.credit - jl.debit ELSE 0 END), 0)
        INTO v_ap_ledger_amount, v_ap_salary_ledger_amount
        FROM public.journal_lines jl
        JOIN public.transactions t ON jl.transaction_id = t.id
        WHERE t.business_id = p_business_id
          AND jl.account_id = ANY(v_ap_account_ids);
    END IF;

    WITH ar_orders AS (
        SELECT
            GREATEST(0, COALESCE(o.total_amount, 0) - COALESCE(o.paid_amount, 0)) AS remaining,
            COALESCE(o.due_date::date, (o.order_date AT TIME ZONE COALESCE(NULLIF(p_timezone, ''), 'Asia/Jakarta'))::date) AS effective_due_date
        FROM public.orders o
        WHERE o.business_id = p_business_id
          AND o.status NOT IN ('cancelled', 'draft')
          AND COALESCE(o.payment_status, 'unpaid') IN ('unpaid', 'partial')
          AND (COALESCE(o.total_amount, 0) - COALESCE(o.paid_amount, 0)) > 0.01
    )
    SELECT
        COALESCE(SUM(remaining), 0),
        COUNT(*),
        COALESCE(SUM(CASE WHEN effective_due_date < v_today THEN remaining ELSE 0 END), 0),
        COUNT(*) FILTER (WHERE effective_due_date < v_today),
        COALESCE(SUM(CASE WHEN effective_due_date >= v_today AND effective_due_date <= v_due_soon_end THEN remaining ELSE 0 END), 0),
        COUNT(*) FILTER (WHERE effective_due_date >= v_today AND effective_due_date <= v_due_soon_end)
    INTO
        v_ar_doc_amount,
        v_ar_doc_count,
        v_ar_overdue_amount,
        v_ar_overdue_count,
        v_ar_due_soon_amount,
        v_ar_due_soon_count
    FROM ar_orders;

    WITH ap_purchases AS (
        SELECT
            GREATEST(0, COALESCE(p.grand_total, 0) - COALESCE(p.amount_paid, 0) - COALESCE(p.returned_payable_amount, 0)) AS remaining,
            p.due_date
        FROM public.purchases p
        WHERE p.business_id = p_business_id
          AND COALESCE(p.document_status, 'ordered') = 'ordered'
          AND p.payment_status IN ('unpaid', 'partial')
          AND (COALESCE(p.grand_total, 0) - COALESCE(p.amount_paid, 0) - COALESCE(p.returned_payable_amount, 0)) > 0.01
    ),
    ap_expenses AS (
        SELECT
            GREATEST(
                0,
                COALESCE(e.outstanding_amount, COALESCE(e.amount, 0) - COALESCE(e.amount_paid, 0))
            ) AS remaining,
            e.due_date
        FROM public.expenses e
        WHERE e.business_id = p_business_id
          AND e.payment_status IN ('unpaid', 'partial')
          AND COALESCE(e.outstanding_amount, COALESCE(e.amount, 0) - COALESCE(e.amount_paid, 0)) > 0.01
    ),
    ap_all AS (
        SELECT remaining, due_date FROM ap_purchases
        UNION ALL
        SELECT remaining, due_date FROM ap_expenses
    )
    SELECT
        COALESCE((SELECT SUM(remaining) FROM ap_all), 0),
        COALESCE((SELECT COUNT(*) FROM ap_all), 0),
        COALESCE((SELECT SUM(remaining) FROM ap_all WHERE due_date IS NOT NULL AND due_date < v_today), 0),
        COALESCE((SELECT COUNT(*) FROM ap_all WHERE due_date IS NOT NULL AND due_date < v_today), 0),
        COALESCE((SELECT SUM(remaining) FROM ap_all WHERE due_date IS NOT NULL AND due_date >= v_today AND due_date <= v_due_soon_end), 0),
        COALESCE((SELECT COUNT(*) FROM ap_all WHERE due_date IS NOT NULL AND due_date >= v_today AND due_date <= v_due_soon_end), 0),
        COALESCE((SELECT SUM(remaining) FROM ap_purchases), 0),
        COALESCE((SELECT COUNT(*) FROM ap_purchases), 0),
        COALESCE((SELECT SUM(remaining) FROM ap_expenses), 0),
        COALESCE((SELECT COUNT(*) FROM ap_expenses), 0)
    INTO
        v_ap_doc_amount,
        v_ap_doc_count,
        v_ap_overdue_amount,
        v_ap_overdue_count,
        v_ap_due_soon_amount,
        v_ap_due_soon_count,
        v_ap_purchases_amount,
        v_ap_purchases_count,
        v_ap_expenses_amount,
        v_ap_expenses_count;

    RETURN json_build_object(
        'as_of_date', v_today,
        'receivables', json_build_object(
            'outstanding_amount', v_ar_ledger_amount,
            'doc_outstanding_amount', v_ar_doc_amount,
            'unreconciled_amount', v_ar_ledger_amount - v_ar_doc_amount,
            'outstanding_count', v_ar_doc_count,
            'overdue_amount', v_ar_overdue_amount,
            'overdue_count', v_ar_overdue_count,
            'due_soon_amount', v_ar_due_soon_amount,
            'due_soon_count', v_ar_due_soon_count
        ),
        'payables', json_build_object(
            'outstanding_amount', v_ap_ledger_amount,
            'trade_payable_amount', v_ap_ledger_amount - v_ap_salary_ledger_amount,
            'salary_payable_amount', v_ap_salary_ledger_amount,
            'doc_outstanding_amount', v_ap_doc_amount,
            'unreconciled_amount', (v_ap_ledger_amount - v_ap_salary_ledger_amount) - v_ap_doc_amount,
            'outstanding_count', v_ap_doc_count,
            'overdue_amount', v_ap_overdue_amount,
            'overdue_count', v_ap_overdue_count,
            'due_soon_amount', v_ap_due_soon_amount,
            'due_soon_count', v_ap_due_soon_count,
            'purchases_amount', v_ap_purchases_amount,
            'purchases_count', v_ap_purchases_count,
            'expenses_amount', v_ap_expenses_amount,
            'expenses_count', v_ap_expenses_count
        )
    );
END;
$$;

-- 8. Update void_purchase_v1 to block voiding when active purchase_returns exist
CREATE OR REPLACE FUNCTION public.void_purchase_v1(p_business_id UUID, p_purchase_id UUID, p_reason TEXT DEFAULT NULL)
RETURNS jsonb AS $$
DECLARE
  v_p RECORD;
  v_main_rev_tx_id UUID;
  v_rec_rev_tx_id UUID;
  v_pay_rev_tx_id UUID;
  v_rec RECORD;
  v_pay RECORD;
  v_sm RECORD;
  v_reason TEXT := COALESCE(NULLIF(p_reason, ''), 'Dibatalkan / Void oleh pengguna');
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
    RAISE EXCEPTION 'Purchase not found';
  END IF;
  IF v_p.document_status = 'void' THEN
    RAISE EXCEPTION 'Pembelian sudah berstatus Void';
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
  LOOP
    IF v_pay.transaction_id IS NOT NULL THEN
      INSERT INTO public.transactions (business_id, date, description)
      VALUES (p_business_id, current_date, 'VOID Pembayaran ' || v_p.purchase_number)
      RETURNING id INTO v_pay_rev_tx_id;

      INSERT INTO public.journal_lines (transaction_id, account_id, debit, credit)
      SELECT v_pay_rev_tx_id, account_id, credit, debit
      FROM public.journal_lines
      WHERE transaction_id = v_pay.transaction_id;

      UPDATE public.purchase_payments
      SET status = 'void', voided_at = now(), voided_by = auth.uid(), void_reason = v_reason, reversal_transaction_id = v_pay_rev_tx_id
      WHERE id = v_pay.id;
    END IF;
  END LOOP;

  -- Compensating negative stock_moves for main warehouse (append-only)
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

-- 9. RPC: create_purchase_return_v1 (Set-Based Batch SQL, 100% ACID)
CREATE OR REPLACE FUNCTION public.create_purchase_return_v1(payload jsonb)
RETURNS jsonb AS $$
DECLARE
  v_business_id UUID;
  v_purchase_id UUID;
  v_p RECORD;
  v_return_id UUID;
  v_return_number TEXT;
  v_tx_id UUID;
  v_contact_id UUID;
  v_credit_amount NUMERIC;
  v_new_balance NUMERIC;
  v_payable_reduced NUMERIC;
  v_total_return NUMERIC;
  v_new_pay_status TEXT;
  v_move_timestamp TIMESTAMPTZ;
  v_allow_negative BOOLEAN := COALESCE((payload->>'allow_negative_stock')::BOOLEAN, false);
  v_new_returned_payable NUMERIC;
  v_net_remaining NUMERIC;
  v_err_msg TEXT;
BEGIN
  v_business_id := (payload->>'business_id')::UUID;
  v_purchase_id := (payload->>'purchase_id')::UUID;

  IF auth.uid() IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.businesses WHERE id = v_business_id AND owner_id = auth.uid()
    UNION ALL
    SELECT 1 FROM public.business_staff WHERE business_id = v_business_id AND profile_id = auth.uid()
  ) THEN
    RAISE EXCEPTION 'Access denied for business %', v_business_id;
  END IF;

  SELECT * INTO v_p
  FROM public.purchases
  WHERE id = v_purchase_id AND business_id = v_business_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Pembelian tidak ditemukan';
  END IF;
  IF COALESCE(v_p.document_status, 'ordered') <> 'ordered' THEN
    RAISE EXCEPTION 'Hanya pembelian berstatus Pesanan (Ordered) yang dapat diretur';
  END IF;
  IF COALESCE(v_p.receipt_status, 'full') = 'none' THEN
    RAISE EXCEPTION 'Belum ada barang yang diterima pada pembelian ini';
  END IF;

  v_contact_id := NULLIF(payload->>'contact_id', '')::UUID;
  IF v_contact_id IS NULL AND v_p.supplier_id IS NOT NULL THEN
    SELECT id INTO v_contact_id
    FROM public.contacts
    WHERE business_id = v_business_id AND legacy_supplier_id = v_p.supplier_id
    LIMIT 1;
  END IF;

  v_credit_amount := COALESCE((payload->>'supplier_credit_amount')::NUMERIC, 0);
  IF v_credit_amount > 0 AND v_contact_id IS NULL THEN
    RAISE EXCEPTION 'Kontak pemasok tidak ditemukan di tabel contacts untuk menyimpan kredit pemasok';
  END IF;

  v_return_number := COALESCE(NULLIF(payload->>'return_number', ''), 'PR-' || to_char(now(), 'YYMMDDHH24MISS'));
  v_payable_reduced := COALESCE((payload->>'payable_reduced_amount')::NUMERIC, 0);
  v_total_return := COALESCE((payload->>'total')::NUMERIC, 0);

  -- 1. Batch Post GL Journal
  IF payload ? 'journal_lines' AND jsonb_array_length(payload->'journal_lines') > 0 THEN
    INSERT INTO public.transactions (business_id, date, description)
    VALUES (
      v_business_id,
      (payload->>'return_date')::DATE,
      'Retur Pembelian ' || v_return_number || ' (' || v_p.purchase_number || ')'
    )
    RETURNING id INTO v_tx_id;

    INSERT INTO public.journal_lines (transaction_id, account_id, debit, credit)
    SELECT v_tx_id, x.account_id, COALESCE(x.debit, 0), COALESCE(x.credit, 0)
    FROM jsonb_to_recordset(payload->'journal_lines') AS x(account_id UUID, debit NUMERIC, credit NUMERIC);
  END IF;

  -- 2. Insert purchase_returns header
  INSERT INTO public.purchase_returns (
    business_id, purchase_id, supplier_id, contact_id, return_number, tax_return_number,
    return_date, status, settlement_method, refund_account_id, include_tax,
    subtotal, tax_amount, total, payable_reduced_amount, cash_refund_amount, supplier_credit_amount,
    reason, notes, transaction_id, created_by
  ) VALUES (
    v_business_id,
    v_purchase_id,
    v_p.supplier_id,
    v_contact_id,
    v_return_number,
    NULLIF(payload->>'tax_return_number', ''),
    (payload->>'return_date')::DATE,
    'posted',
    payload->>'settlement_method',
    NULLIF(payload->>'refund_account_id', '')::UUID,
    COALESCE((payload->>'include_tax')::BOOLEAN, true),
    COALESCE((payload->>'subtotal')::NUMERIC, 0),
    COALESCE((payload->>'tax_amount')::NUMERIC, 0),
    v_total_return,
    v_payable_reduced,
    COALESCE((payload->>'cash_refund_amount')::NUMERIC, 0),
    v_credit_amount,
    NULLIF(payload->>'reason', ''),
    NULLIF(payload->>'notes', ''),
    v_tx_id,
    auth.uid()
  ) RETURNING id INTO v_return_id;

  -- 3. Batch lock & validate purchase_items, then batch update qty_returned + batch insert purchase_return_items
  PERFORM 1
  FROM public.purchase_items pi
  JOIN jsonb_to_recordset(COALESCE(payload->'items', '[]'::jsonb)) AS req(purchase_item_id UUID, quantity NUMERIC)
    ON pi.id = req.purchase_item_id
  WHERE pi.purchase_id = v_purchase_id AND pi.business_id = v_business_id AND req.quantity > 0
  ORDER BY pi.id
  FOR UPDATE OF pi;

  SELECT 'Jumlah retur melebihi sisa barang yang sudah diterima untuk ' || pi.description
  INTO v_err_msg
  FROM public.purchase_items pi
  JOIN jsonb_to_recordset(COALESCE(payload->'items', '[]'::jsonb)) AS req(purchase_item_id UUID, quantity NUMERIC)
    ON pi.id = req.purchase_item_id
  WHERE pi.purchase_id = v_purchase_id AND pi.business_id = v_business_id
    AND req.quantity > 0
    AND (COALESCE(pi.qty_received, 0) - COALESCE(pi.qty_returned, 0)) < req.quantity
  LIMIT 1;

  IF v_err_msg IS NOT NULL THEN
    RAISE EXCEPTION '%', v_err_msg;
  END IF;

  UPDATE public.purchase_items pi
  SET qty_returned = COALESCE(pi.qty_returned, 0) + req.quantity
  FROM (
    SELECT purchase_item_id, SUM(quantity) AS quantity
    FROM jsonb_to_recordset(COALESCE(payload->'items', '[]'::jsonb)) AS x(purchase_item_id UUID, quantity NUMERIC)
    WHERE x.quantity > 0
    GROUP BY purchase_item_id
  ) req
  WHERE pi.id = req.purchase_item_id AND pi.purchase_id = v_purchase_id AND pi.business_id = v_business_id;

  INSERT INTO public.purchase_return_items (
    business_id, return_id, purchase_item_id, product_id, variant_id,
    description, is_physical, quantity, unit_cost, tax_amount, line_total, wac_at_return
  )
  SELECT
    v_business_id,
    v_return_id,
    pi.id,
    pi.product_id,
    pi.variant_id,
    pi.description,
    COALESCE(pi.is_physical, true),
    req.quantity,
    COALESCE(req.unit_cost, 0),
    COALESCE(req.tax_amount, 0),
    COALESCE(req.line_total, 0),
    COALESCE(req.wac_at_return, pr.cost_price, 0)
  FROM jsonb_to_recordset(COALESCE(payload->'items', '[]'::jsonb)) AS req(
    purchase_item_id UUID, quantity NUMERIC, unit_cost NUMERIC, tax_amount NUMERIC, line_total NUMERIC, wac_at_return NUMERIC
  )
  JOIN public.purchase_items pi ON pi.id = req.purchase_item_id AND pi.purchase_id = v_purchase_id AND pi.business_id = v_business_id
  LEFT JOIN public.products pr ON pr.id = pi.product_id AND pr.business_id = v_business_id
  WHERE req.quantity > 0;

  -- 4. Batch lock products (deadlock-free ordered), validate stock, batch update WAC & batch insert stock_moves
  v_move_timestamp := COALESCE(NULLIF(payload->>'move_timestamp', '')::TIMESTAMPTZ, now());
  IF jsonb_array_length(COALESCE(payload->'physical_items_aggregated', '[]'::jsonb)) > 0 THEN
    PERFORM 1
    FROM public.products pr
    JOIN (
      SELECT DISTINCT product_id
      FROM jsonb_to_recordset(payload->'physical_items_aggregated') AS x(product_id UUID)
    ) req ON pr.id = req.product_id
    WHERE pr.business_id = v_business_id
    ORDER BY pr.id
    FOR UPDATE OF pr;

    IF NOT v_allow_negative THEN
      SELECT 'Stok gudang "' || pr.name || '" tidak mencukupi untuk retur (tersedia: ' || COALESCE(pr.stock_quantity, 0) || ', diminta: ' || req.total_qty || ')'
      INTO v_err_msg
      FROM public.products pr
      JOIN (
        SELECT product_id, SUM(qty) AS total_qty
        FROM jsonb_to_recordset(payload->'physical_items_aggregated') AS x(product_id UUID, qty NUMERIC)
        GROUP BY product_id
      ) req ON pr.id = req.product_id
      WHERE pr.business_id = v_business_id AND COALESCE(pr.stock_quantity, 0) < req.total_qty
      LIMIT 1;

      IF v_err_msg IS NOT NULL THEN
        RAISE EXCEPTION '%', v_err_msg;
      END IF;
    END IF;

    UPDATE public.products pr
    SET cost_price = CASE
      WHEN (COALESCE(pr.stock_quantity, 0) - agg.total_qty) > 0 THEN
        GREATEST(0, ((COALESCE(pr.stock_quantity, 0) * COALESCE(pr.cost_price, 0)) - agg.total_inv_credit) / (COALESCE(pr.stock_quantity, 0) - agg.total_qty))
      ELSE COALESCE(pr.cost_price, 0)
    END
    FROM (
      SELECT product_id, SUM(qty) AS total_qty, SUM(COALESCE(inventory_credit, 0)) AS total_inv_credit
      FROM jsonb_to_recordset(payload->'physical_items_aggregated') AS x(product_id UUID, qty NUMERIC, inventory_credit NUMERIC)
      GROUP BY product_id
    ) agg
    WHERE pr.id = agg.product_id AND pr.business_id = v_business_id;

    INSERT INTO public.stock_moves (
      business_id, product_id, variant_id, reference, qty, unit_cost, type, source_type, source_id, bucket, status, created_at
    )
    SELECT
      v_business_id,
      x.product_id,
      x.variant_id,
      v_return_number,
      x.qty,
      CASE WHEN x.qty > 0 THEN COALESCE(x.inventory_credit, 0) / x.qty ELSE 0 END,
      'delivery', 'purchase_return', v_return_id, 'main', 'done', v_move_timestamp
    FROM jsonb_to_recordset(payload->'physical_items_aggregated') AS x(
      product_id UUID, variant_id UUID, qty NUMERIC, inventory_credit NUMERIC
    )
    WHERE x.qty > 0;
  END IF;

  -- 5. Update Supplier Credit sub-ledger if applicable
  IF v_credit_amount > 0 THEN
    INSERT INTO public.supplier_credits (business_id, contact_id, balance, lifetime_issued)
    VALUES (v_business_id, v_contact_id, 0, 0)
    ON CONFLICT (business_id, contact_id) DO NOTHING;

    SELECT balance INTO v_new_balance
    FROM public.supplier_credits
    WHERE business_id = v_business_id AND contact_id = v_contact_id
    FOR UPDATE;

    v_new_balance := COALESCE(v_new_balance, 0) + v_credit_amount;

    UPDATE public.supplier_credits
    SET balance = v_new_balance,
        lifetime_issued = lifetime_issued + v_credit_amount,
        updated_at = now()
    WHERE business_id = v_business_id AND contact_id = v_contact_id;

    INSERT INTO public.supplier_credit_ledger (
      business_id, contact_id, supplier_id, entry_type, amount, balance_after,
      purchase_return_id, purchase_id, description, created_by
    ) VALUES (
      v_business_id, v_contact_id, v_p.supplier_id, 'issued', v_credit_amount, v_new_balance,
      v_return_id, v_purchase_id,
      'Kredit dari Retur Pembelian ' || v_return_number || ' (' || v_p.purchase_number || ')',
      auth.uid()
    );
  END IF;

  -- 6. Update purchase returned amounts & payment_status
  v_new_returned_payable := COALESCE(v_p.returned_payable_amount, 0) + v_payable_reduced;
  v_net_remaining := GREATEST(0, COALESCE(v_p.grand_total, 0) - COALESCE(v_p.amount_paid, 0) - v_new_returned_payable);

  IF v_net_remaining <= 0.01 THEN
    v_new_pay_status := 'paid';
  ELSIF COALESCE(v_p.amount_paid, 0) > 0 OR v_new_returned_payable > 0 THEN
    v_new_pay_status := 'partial';
  ELSE
    v_new_pay_status := 'unpaid';
  END IF;

  UPDATE public.purchases
  SET
    returned_payable_amount = v_new_returned_payable,
    returned_total_amount = COALESCE(returned_total_amount, 0) + v_total_return,
    payment_status = v_new_pay_status,
    updated_at = now()
  WHERE id = v_purchase_id AND business_id = v_business_id;

  RETURN jsonb_build_object(
    'success', true,
    'return_id', v_return_id,
    'return_number', v_return_number,
    'transaction_id', v_tx_id,
    'payment_status', v_new_pay_status
  );
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- 10. RPC: void_purchase_return_v1 (Set-Based Batch Append-only Void)
CREATE OR REPLACE FUNCTION public.void_purchase_return_v1(p_business_id UUID, p_return_id UUID, p_reason TEXT DEFAULT NULL)
RETURNS jsonb AS $$
DECLARE
  v_ret RECORD;
  v_p RECORD;
  v_rev_tx_id UUID;
  v_reason TEXT := COALESCE(NULLIF(p_reason, ''), 'Dibatalkan / Void oleh pengguna');
  v_cur_bal NUMERIC;
  v_new_bal NUMERIC;
  v_new_returned_payable NUMERIC;
  v_net_remaining NUMERIC;
  v_new_pay_status TEXT;
BEGIN
  IF auth.uid() IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.businesses WHERE id = p_business_id AND owner_id = auth.uid()
    UNION ALL
    SELECT 1 FROM public.business_staff WHERE business_id = p_business_id AND profile_id = auth.uid()
  ) THEN
    RAISE EXCEPTION 'Access denied for business %', p_business_id;
  END IF;

  SELECT * INTO v_ret
  FROM public.purchase_returns
  WHERE id = p_return_id AND business_id = p_business_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Retur pembelian tidak ditemukan';
  END IF;
  IF v_ret.status = 'void' THEN
    RAISE EXCEPTION 'Retur pembelian sudah berstatus Void';
  END IF;

  SELECT * INTO v_p
  FROM public.purchases
  WHERE id = v_ret.purchase_id AND business_id = p_business_id
  FOR UPDATE;

  IF COALESCE(v_ret.supplier_credit_amount, 0) > 0 THEN
    SELECT balance INTO v_cur_bal
    FROM public.supplier_credits
    WHERE business_id = p_business_id AND contact_id = v_ret.contact_id
    FOR UPDATE;

    IF COALESCE(v_cur_bal, 0) < v_ret.supplier_credit_amount THEN
      RAISE EXCEPTION 'Kredit pemasok dari retur ini sudah terpakai sebagian/seluruhnya (saldo tersisa: %, diperlukan: %)',
        COALESCE(v_cur_bal, 0), v_ret.supplier_credit_amount;
    END IF;

    v_new_bal := v_cur_bal - v_ret.supplier_credit_amount;
    UPDATE public.supplier_credits
    SET balance = v_new_bal,
        lifetime_issued = GREATEST(0, lifetime_issued - v_ret.supplier_credit_amount),
        updated_at = now()
    WHERE business_id = p_business_id AND contact_id = v_ret.contact_id;

    INSERT INTO public.supplier_credit_ledger (
      business_id, contact_id, supplier_id, entry_type, amount, balance_after,
      purchase_return_id, purchase_id, description, created_by
    ) VALUES (
      p_business_id, v_ret.contact_id, v_ret.supplier_id, 'reversed', -v_ret.supplier_credit_amount, v_new_bal,
      v_ret.id, v_ret.purchase_id,
      'Void Retur Pembelian ' || v_ret.return_number || ' (' || v_reason || ')',
      auth.uid()
    );
  END IF;

  -- Batch reversing GL journal
  IF v_ret.transaction_id IS NOT NULL THEN
    INSERT INTO public.transactions (business_id, date, description)
    VALUES (p_business_id, current_date, 'VOID Retur Pembelian ' || v_ret.return_number || ' (' || v_reason || ')')
    RETURNING id INTO v_rev_tx_id;

    INSERT INTO public.journal_lines (transaction_id, account_id, debit, credit)
    SELECT v_rev_tx_id, account_id, credit, debit
    FROM public.journal_lines
    WHERE transaction_id = v_ret.transaction_id;
  END IF;

  -- Batch revert qty_returned on purchase_items
  UPDATE public.purchase_items pi
  SET qty_returned = GREATEST(0, COALESCE(pi.qty_returned, 0) - pri.total_qty)
  FROM (
    SELECT purchase_item_id, SUM(quantity) AS total_qty
    FROM public.purchase_return_items
    WHERE return_id = p_return_id AND business_id = p_business_id
    GROUP BY purchase_item_id
  ) pri
  WHERE pi.id = pri.purchase_item_id AND pi.business_id = p_business_id;

  -- Batch lock products, restore WAC, and insert compensating positive stock_moves
  PERFORM 1
  FROM public.products pr
  WHERE pr.business_id = p_business_id
    AND pr.id IN (
      SELECT DISTINCT product_id FROM public.stock_moves
      WHERE business_id = p_business_id AND source_type = 'purchase_return' AND source_id = p_return_id AND bucket = 'main' AND status = 'done' AND type = 'delivery'
    )
  ORDER BY pr.id
  FOR UPDATE OF pr;

  UPDATE public.products pr
  SET cost_price = CASE
    WHEN (COALESCE(pr.stock_quantity, 0) + sm.total_qty) > 0 THEN
      ((COALESCE(pr.stock_quantity, 0) * COALESCE(pr.cost_price, 0)) + sm.total_val) / (COALESCE(pr.stock_quantity, 0) + sm.total_qty)
    ELSE sm.avg_cost
  END
  FROM (
    SELECT product_id, SUM(qty) AS total_qty, SUM(qty * unit_cost) AS total_val, MAX(unit_cost) AS avg_cost
    FROM public.stock_moves
    WHERE business_id = p_business_id AND source_type = 'purchase_return' AND source_id = p_return_id AND bucket = 'main' AND status = 'done' AND type = 'delivery'
    GROUP BY product_id
  ) sm
  WHERE pr.id = sm.product_id AND pr.business_id = p_business_id;

  INSERT INTO public.stock_moves (
    business_id, product_id, variant_id, reference, qty, unit_cost, type, source_type, source_id, bucket, status, created_at
  )
  SELECT
    p_business_id, product_id, variant_id, 'VOID-' || v_ret.return_number,
    qty, unit_cost, 'receipt', 'purchase_return', p_return_id, 'main', 'done', now()
  FROM public.stock_moves
  WHERE business_id = p_business_id AND source_type = 'purchase_return' AND source_id = p_return_id AND bucket = 'main' AND status = 'done' AND type = 'delivery';

  UPDATE public.purchase_returns
  SET status = 'void',
      voided_at = now(),
      voided_by = auth.uid(),
      void_reason = v_reason,
      reversal_transaction_id = v_rev_tx_id
  WHERE id = p_return_id AND business_id = p_business_id;

  v_new_returned_payable := GREATEST(0, COALESCE(v_p.returned_payable_amount, 0) - COALESCE(v_ret.payable_reduced_amount, 0));
  v_net_remaining := GREATEST(0, COALESCE(v_p.grand_total, 0) - COALESCE(v_p.amount_paid, 0) - v_new_returned_payable);

  IF v_net_remaining <= 0.01 THEN
    v_new_pay_status := 'paid';
  ELSIF COALESCE(v_p.amount_paid, 0) > 0 OR v_new_returned_payable > 0 THEN
    v_new_pay_status := 'partial';
  ELSE
    v_new_pay_status := 'unpaid';
  END IF;

  UPDATE public.purchases
  SET
    returned_payable_amount = v_new_returned_payable,
    returned_total_amount = GREATEST(0, COALESCE(returned_total_amount, 0) - COALESCE(v_ret.total, 0)),
    payment_status = v_new_pay_status,
    updated_at = now()
  WHERE id = v_ret.purchase_id AND business_id = p_business_id;

  RETURN jsonb_build_object('success', true, 'return_id', p_return_id, 'reversal_transaction_id', v_rev_tx_id);
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- 11. RPC: redeem_supplier_credit_v1 (Set-Based Batch & Row-Locked)
CREATE OR REPLACE FUNCTION public.redeem_supplier_credit_v1(payload jsonb)
RETURNS jsonb AS $$
DECLARE
  v_business_id UUID := (payload->>'business_id')::UUID;
  v_purchase_id UUID := (payload->>'purchase_id')::UUID;
  v_contact_id UUID := (payload->>'contact_id')::UUID;
  v_amount NUMERIC := COALESCE((payload->>'amount')::NUMERIC, 0);
  v_date DATE := COALESCE(NULLIF(payload->>'date', '')::DATE, current_date);
  v_notes TEXT := COALESCE(NULLIF(payload->>'notes', ''), 'Penebusan Kredit Pemasok');
  v_p RECORD;
  v_cur_bal NUMERIC;
  v_new_bal NUMERIC;
  v_tx_id UUID;
  v_pay_id UUID;
  v_new_paid NUMERIC;
  v_net_remaining NUMERIC;
  v_new_pay_status TEXT;
BEGIN
  IF auth.uid() IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.businesses WHERE id = v_business_id AND owner_id = auth.uid()
    UNION ALL
    SELECT 1 FROM public.business_staff WHERE business_id = v_business_id AND profile_id = auth.uid()
  ) THEN
    RAISE EXCEPTION 'Access denied for business %', v_business_id;
  END IF;

  IF v_amount <= 0 THEN
    RAISE EXCEPTION 'Nominal kredit harus lebih dari 0';
  END IF;

  SELECT * INTO v_p
  FROM public.purchases
  WHERE id = v_purchase_id AND business_id = v_business_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Pembelian tidak ditemukan';
  END IF;
  IF COALESCE(v_p.document_status, 'ordered') <> 'ordered' THEN
    RAISE EXCEPTION 'Pembelian berstatus Draft/Void tidak dapat dibayar';
  END IF;

  IF v_contact_id IS NULL AND v_p.supplier_id IS NOT NULL THEN
    SELECT id INTO v_contact_id
    FROM public.contacts
    WHERE business_id = v_business_id AND legacy_supplier_id = v_p.supplier_id
    LIMIT 1;
  END IF;
  IF v_contact_id IS NULL THEN
    RAISE EXCEPTION 'Kontak pemasok tidak ditemukan';
  END IF;

  SELECT balance INTO v_cur_bal
  FROM public.supplier_credits
  WHERE business_id = v_business_id AND contact_id = v_contact_id
  FOR UPDATE;

  IF COALESCE(v_cur_bal, 0) < v_amount THEN
    RAISE EXCEPTION 'Saldo kredit pemasok tidak mencukupi (tersedia: %, diminta: %)', COALESCE(v_cur_bal, 0), v_amount;
  END IF;

  v_new_bal := v_cur_bal - v_amount;
  UPDATE public.supplier_credits
  SET balance = v_new_bal,
      lifetime_redeemed = lifetime_redeemed + v_amount,
      updated_at = now()
  WHERE business_id = v_business_id AND contact_id = v_contact_id;

  INSERT INTO public.transactions (business_id, date, description)
  VALUES (v_business_id, v_date, 'Pembayaran Pembelian (Kredit Pemasok): ' || v_p.purchase_number)
  RETURNING id INTO v_tx_id;

  INSERT INTO public.journal_lines (transaction_id, account_id, debit, credit)
  SELECT v_tx_id, x.account_id, COALESCE(x.debit, 0), COALESCE(x.credit, 0)
  FROM jsonb_to_recordset(payload->'journal_lines') AS x(account_id UUID, debit NUMERIC, credit NUMERIC);

  INSERT INTO public.purchase_payments (
    business_id, purchase_id, transaction_id, date, amount,
    payment_method_account_id, notes, is_advance, is_supplier_credit, status
  ) VALUES (
    v_business_id, v_purchase_id, v_tx_id, v_date, v_amount,
    NULLIF(payload->>'credit_account_id', '')::UUID, v_notes,
    (COALESCE(v_p.receipt_status, 'full') = 'none'), true, 'posted'
  ) RETURNING id INTO v_pay_id;

  INSERT INTO public.supplier_credit_ledger (
    business_id, contact_id, supplier_id, entry_type, amount, balance_after,
    purchase_id, purchase_payment_id, description, created_by
  ) VALUES (
    v_business_id, v_contact_id, v_p.supplier_id, 'redeemed', -v_amount, v_new_bal,
    v_purchase_id, v_pay_id,
    'Pemakaian Kredit untuk Pembelian ' || v_p.purchase_number,
    auth.uid()
  );

  v_new_paid := COALESCE(v_p.amount_paid, 0) + v_amount;
  v_net_remaining := GREATEST(0, COALESCE(v_p.grand_total, 0) - v_new_paid - COALESCE(v_p.returned_payable_amount, 0));
  IF v_net_remaining <= 0.01 THEN
    v_new_pay_status := 'paid';
  ELSE
    v_new_pay_status := 'partial';
  END IF;

  UPDATE public.purchases
  SET amount_paid = v_new_paid,
      payment_status = v_new_pay_status,
      updated_at = now()
  WHERE id = v_purchase_id AND business_id = v_business_id;

  RETURN jsonb_build_object(
    'success', true,
    'payment_id', v_pay_id,
    'transaction_id', v_tx_id,
    'balance_after', v_new_bal,
    'payment_status', v_new_pay_status
  );
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

-- 12. Update pay_purchase_v1 to account for returned_payable_amount & batch insert journal_lines
CREATE OR REPLACE FUNCTION public.pay_purchase_v1(payload jsonb)
RETURNS jsonb AS $$
DECLARE
  v_business_id UUID;
  v_purchase_id UUID;
  v_p RECORD;
  v_num_amount NUMERIC;
  v_num_write_off NUMERIC;
  v_total_cleared NUMERIC;
  v_new_amount_paid NUMERIC;
  v_effective_total NUMERIC;
  v_new_payment_status TEXT;
  v_pay_tx_id UUID;
  v_payment_id UUID;
BEGIN
  v_business_id := (payload->>'business_id')::UUID;
  v_purchase_id := (payload->>'purchase_id')::UUID;
  v_num_amount := (payload->>'amount')::NUMERIC;
  v_num_write_off := COALESCE((payload->>'write_off_amount')::NUMERIC, 0);

  IF auth.uid() IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.businesses WHERE id = v_business_id AND owner_id = auth.uid()
    UNION ALL
    SELECT 1 FROM public.business_staff WHERE business_id = v_business_id AND profile_id = auth.uid()
  ) THEN
    RAISE EXCEPTION 'Access denied for business %', v_business_id;
  END IF;

  SELECT * INTO v_p
  FROM public.purchases
  WHERE id = v_purchase_id AND business_id = v_business_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Purchase not found';
  END IF;
  IF COALESCE(v_p.document_status, 'ordered') IN ('draft', 'void') THEN
    RAISE EXCEPTION 'Pembelian berstatus % tidak dapat dibayar', v_p.document_status;
  END IF;

  v_total_cleared := v_num_amount + v_num_write_off;
  v_new_amount_paid := COALESCE(v_p.amount_paid, 0) + v_total_cleared;
  v_effective_total := GREATEST(0, COALESCE(v_p.grand_total, 0) - COALESCE(v_p.returned_payable_amount, 0));

  IF v_new_amount_paid > (v_effective_total + 0.01) THEN
    RAISE EXCEPTION 'Pembayaran melebihi sisa tagihan';
  END IF;

  v_new_payment_status := CASE WHEN v_new_amount_paid >= (v_effective_total - 0.01) THEN 'paid' ELSE 'partial' END;

  INSERT INTO public.transactions (business_id, date, description)
  VALUES (v_business_id, (payload->>'date')::DATE, 'Pembayaran Pembelian: ' || v_p.purchase_number)
  RETURNING id INTO v_pay_tx_id;

  INSERT INTO public.journal_lines (transaction_id, account_id, debit, credit)
  SELECT v_pay_tx_id, x.account_id, COALESCE(x.debit, 0), COALESCE(x.credit, 0)
  FROM jsonb_to_recordset(payload->'journal_lines') AS x(account_id UUID, debit NUMERIC, credit NUMERIC);

  INSERT INTO public.purchase_payments (
    business_id, purchase_id, transaction_id, date, amount,
    payment_method_account_id, write_off_amount, write_off_account_id,
    notes, attachment_url, is_advance, status
  ) VALUES (
    v_business_id, v_purchase_id, v_pay_tx_id, (payload->>'date')::DATE,
    v_num_amount,
    (payload->>'payment_method_account_id')::UUID,
    v_num_write_off,
    NULLIF(payload->>'write_off_account_id', '')::UUID,
    NULLIF(payload->>'notes', ''),
    NULLIF(payload->>'attachment_url', ''),
    (COALESCE(v_p.receipt_status, 'full') = 'none'),
    'posted'
  ) RETURNING id INTO v_payment_id;

  UPDATE public.purchases
  SET amount_paid = v_new_amount_paid, payment_status = v_new_payment_status, updated_at = now()
  WHERE id = v_purchase_id AND business_id = v_business_id;

  RETURN jsonb_build_object(
    'success', true,
    'id', v_payment_id,
    'transaction_id', v_pay_tx_id,
    'amount_paid', v_new_amount_paid,
    'payment_status', v_new_payment_status
  );
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

REVOKE ALL ON FUNCTION public.create_purchase_return_v1(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_purchase_return_v1(jsonb) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.void_purchase_return_v1(uuid, uuid, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.void_purchase_return_v1(uuid, uuid, text) TO authenticated, service_role;

REVOKE ALL ON FUNCTION public.redeem_supplier_credit_v1(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.redeem_supplier_credit_v1(jsonb) TO authenticated, service_role;
