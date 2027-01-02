-- ============================================================================
-- ShapeUp CRM — Standalone Sales Return Phase 2 + Phase 3 Migration
-- Date: 2027-01-02
--
-- Scope:
--   1. Optional PKP Sales Tax (PPN) snapshot columns on public.rma_requests
--      (tax_total, tax_mode, tax_lines) — 100% backward-compatible.
--   2. Audit RPC: public.fn_audit_store_credit_parity(p_business_id uuid)
--      Compares Sub-Ledger SUM(customer_store_credits.balance) vs
--      General Ledger COA 202000 (Saldo Kredit Pelanggan) balance.
-- ============================================================================

-- 1. PKP Tax Snapshot Columns on rma_requests (Metadata-Only ALTER)
ALTER TABLE public.rma_requests
  ADD COLUMN IF NOT EXISTS tax_total numeric NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS tax_mode text NOT NULL DEFAULT 'exclusive',
  ADD COLUMN IF NOT EXISTS tax_lines jsonb NOT NULL DEFAULT '[]'::jsonb;

ALTER TABLE public.rma_requests
  DROP CONSTRAINT IF EXISTS chk_rma_requests_tax_mode;
ALTER TABLE public.rma_requests
  ADD CONSTRAINT chk_rma_requests_tax_mode
  CHECK (tax_mode IN ('exclusive', 'inclusive'));

-- 2. Store Credit Parity Audit RPC (Sub-Ledger vs GL COA 202000)
CREATE OR REPLACE FUNCTION public.fn_audit_store_credit_parity(p_business_id uuid)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller uuid := auth.uid();
  v_subledger_total numeric := 0;
  v_subledger_customers int := 0;
  v_gl_balance numeric := 0;
  v_account_id uuid := NULL;
  v_delta numeric := 0;
BEGIN
  -- Strict Multi-Tenant Guard (AGENTS.md Rule 14 — allow service_role when auth.uid() IS NULL)
  IF v_caller IS NOT NULL AND NOT (
    EXISTS (SELECT 1 FROM public.businesses b WHERE b.id = p_business_id AND b.owner_id = v_caller)
    OR EXISTS (SELECT 1 FROM public.business_staff s WHERE s.business_id = p_business_id AND s.profile_id = v_caller)
  ) THEN
    RAISE EXCEPTION 'FORBIDDEN: Akses ke unit bisnis ditolak' USING ERRCODE = '42501';
  END IF;

  -- Sub-Ledger Total: SUM(customer_store_credits.balance)
  SELECT
    COALESCE(SUM(GREATEST(0, COALESCE(balance, 0))), 0),
    COUNT(*) FILTER (WHERE COALESCE(balance, 0) > 0.01)
  INTO v_subledger_total, v_subledger_customers
  FROM public.customer_store_credits
  WHERE business_id = p_business_id;

  -- General Ledger Total: COA 202000 (Liability: Credit - Debit)
  SELECT id INTO v_account_id
  FROM public.accounts
  WHERE business_id = p_business_id AND code = '202000'
  LIMIT 1;

  IF v_account_id IS NOT NULL THEN
    SELECT COALESCE(SUM(COALESCE(jl.credit, 0) - COALESCE(jl.debit, 0)), 0)
    INTO v_gl_balance
    FROM public.journal_lines jl
    JOIN public.transactions t ON t.id = jl.transaction_id
    WHERE t.business_id = p_business_id
      AND jl.account_id = v_account_id;
  END IF;

  v_delta := ROUND(v_subledger_total - v_gl_balance);

  RETURN jsonb_build_object(
    'subledger_total', ROUND(v_subledger_total),
    'active_customers', v_subledger_customers,
    'gl_balance_202000', ROUND(v_gl_balance),
    'delta', v_delta,
    'is_synced', ABS(v_delta) <= 1
  );
END;
$$;

GRANT EXECUTE ON FUNCTION public.fn_audit_store_credit_parity(uuid) TO authenticated, service_role;
