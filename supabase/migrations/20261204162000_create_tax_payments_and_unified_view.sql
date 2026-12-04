-- Migration: 20261204162000_create_tax_payments_and_unified_view.sql
-- Description:
--   1. Create append-only public.tax_payments table for recording tax remittances
--      (PPN/PB1 sales tax settlement + netting, PPh UMKM/Badan accrual & cash payment)
--      with multi-tenant RLS (owner UNION staff OR active_business_id) and explicit GRANT.
--   2. Rebuild public.v_all_payments (WITH security_invoker = true) to include Branch 5
--      for active cash tax payments ('Tax' channel), preserving Branches 1-4 identically.

-- 1. Create public.tax_payments
CREATE TABLE IF NOT EXISTS public.tax_payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  business_id uuid NOT NULL REFERENCES public.businesses(id) ON DELETE CASCADE,
  document_number text NOT NULL,
  tax_category text NOT NULL CHECK (tax_category IN ('sales_tax', 'income_tax')),
  tax_name text NOT NULL,
  period_month text NOT NULL,
  payment_date date NOT NULL DEFAULT current_date,
  settlement_mode text NOT NULL DEFAULT 'cash_payment' CHECK (settlement_mode IN ('cash_payment', 'accrual_only')),
  gross_tax_amount numeric(15,2) NOT NULL DEFAULT 0 CHECK (gross_tax_amount >= 0),
  credit_offset_amount numeric(15,2) NOT NULL DEFAULT 0 CHECK (credit_offset_amount >= 0),
  amount numeric(15,2) NOT NULL DEFAULT 0 CHECK (amount >= 0),
  payment_method text NULL,
  payment_method_account_id uuid NULL REFERENCES public.accounts(id) ON DELETE SET NULL,
  tax_account_id uuid NULL REFERENCES public.accounts(id) ON DELETE SET NULL,
  offset_account_id uuid NULL REFERENCES public.accounts(id) ON DELETE SET NULL,
  ntpn_reference text NULL,
  notes text NULL,
  transaction_id uuid NULL REFERENCES public.transactions(id) ON DELETE SET NULL,
  reversal_transaction_id uuid NULL REFERENCES public.transactions(id) ON DELETE SET NULL,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'voided')),
  void_reason text NULL,
  voided_at timestamptz NULL,
  voided_by uuid NULL,
  created_by uuid NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_tax_payments_biz_date
  ON public.tax_payments (business_id, payment_date DESC, created_at DESC);

ALTER TABLE public.tax_payments ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Business owners and staff can manage tax_payments" ON public.tax_payments;
CREATE POLICY "Business owners and staff can manage tax_payments"
  ON public.tax_payments
  FOR ALL
  TO authenticated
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

GRANT SELECT, INSERT, UPDATE, DELETE ON public.tax_payments TO authenticated, service_role;

-- 2. Rebuild v_all_payments Unified View to include active Tax Remittance Payments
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

-- Branch 2: Outbound Payments (Purchase Bills)
SELECT
    pp.id, pp.business_id, pp.date,
    'outbound'::text, 'Purchases'::text, 'purchase'::text,
    pp.purchase_id, COALESCE(p.purchase_number, '')::text,
    COALESCE(s.name, 'Supplier')::text, 'bank_transfer'::text,
    pp.amount::numeric, pp.payment_method_account_id, pp.transaction_id,
    NULL::uuid, 0::numeric, 0::numeric, NULL::text, pp.notes::text, pp.created_at
FROM public.purchase_payments pp
JOIN public.purchases p ON pp.purchase_id = p.id
LEFT JOIN public.suppliers s ON p.supplier_id = s.id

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
WHERE COALESCE(tp.status, 'active') = 'active'
  AND COALESCE(tp.amount, 0) > 0;

GRANT SELECT ON public.v_all_payments TO authenticated, service_role;

