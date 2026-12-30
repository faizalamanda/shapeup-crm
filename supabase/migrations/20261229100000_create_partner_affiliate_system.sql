-- ============================================================================
-- ShapeUp CRM — Tahap 2: Partner / Affiliate System & Append-Only Wallet Ledger
-- ============================================================================
-- Features:
-- 1. Platform-level Partner Portal (100% decoupled from tenant accounting).
-- 2. Custom Commission Schemes (percentage / fixed / tiered) with Grandfathering
--    (ON DELETE RESTRICT) & Lifetime Recurring default (10% selamanya).
-- 3. Global Attribution Settings (Last-Touch / First-Touch, 90d cookie, Paid Ads toggle).
-- 4. Append-Only Partner Wallet Ledger (`partner_wallet_ledger`) with running balance
--    and Atomic ACID PostgreSQL RPCs (`FOR UPDATE`) preventing double-spend payouts.
-- 5. PostgreSQL Audit View (`v_partner_wallet_audit`) WITH (security_invoker = true).
-- 6. 100% Idempotent (safe to re-run in Supabase SQL Editor).
-- ============================================================================

-- 1. Global Partner & Attribution Settings (Single-Row Platform Config)
CREATE TABLE IF NOT EXISTS public.partner_settings (
  id INTEGER PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  attribution_model TEXT NOT NULL DEFAULT 'last_touch' CHECK (attribution_model IN ('last_touch', 'first_touch')),
  paid_ads_override BOOLEAN NOT NULL DEFAULT false,
  cookie_window_days INTEGER NOT NULL DEFAULT 90 CHECK (cookie_window_days >= 1 AND cookie_window_days <= 365),
  default_min_payout_amount BIGINT NOT NULL DEFAULT 100000 CHECK (default_min_payout_amount >= 0),
  updated_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 2. Custom Commission Schemes (Master Catalog with Grandfathering)
CREATE TABLE IF NOT EXISTS public.partner_commission_schemes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  description TEXT,
  commission_type TEXT NOT NULL DEFAULT 'percentage' CHECK (commission_type IN ('percentage', 'fixed', 'tiered')),
  commission_value NUMERIC(12, 2) NOT NULL DEFAULT 10 CHECK (commission_value >= 0),
  first_payment_type TEXT CHECK (first_payment_type IS NULL OR first_payment_type IN ('percentage', 'fixed')),
  first_payment_value NUMERIC(12, 2) CHECK (first_payment_value IS NULL OR first_payment_value >= 0),
  tiers_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  recurring_duration_months INTEGER CHECK (recurring_duration_months IS NULL OR recurring_duration_months > 0),
  holding_days INTEGER NOT NULL DEFAULT 0 CHECK (holding_days >= 0),
  min_payout_amount BIGINT NOT NULL DEFAULT 100000 CHECK (min_payout_amount >= 0),
  is_active BOOLEAN NOT NULL DEFAULT true,
  is_default BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_partner_schemes_single_default
  ON public.partner_commission_schemes (is_default)
  WHERE is_default = true;

-- 3. Partners (1-to-1 per Profile — Owners & Pure Partners, Strictly No Pure Staff)
CREATE TABLE IF NOT EXISTS public.partners (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  profile_id UUID NOT NULL UNIQUE REFERENCES public.profiles(id) ON DELETE CASCADE,
  referral_code TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  scheme_id UUID REFERENCES public.partner_commission_schemes(id) ON DELETE RESTRICT,
  custom_commission_type TEXT CHECK (custom_commission_type IS NULL OR custom_commission_type IN ('percentage', 'fixed')),
  custom_commission_value NUMERIC(12, 2) CHECK (custom_commission_value IS NULL OR custom_commission_value >= 0),
  custom_min_payout_amount BIGINT CHECK (custom_min_payout_amount IS NULL OR custom_min_payout_amount >= 0),
  wallet_balance BIGINT NOT NULL DEFAULT 0,
  bank_name TEXT,
  bank_account_number TEXT,
  bank_account_holder TEXT,
  phone TEXT,
  notes TEXT,
  activated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT chk_partners_referral_code_format CHECK (referral_code ~ '^[A-Z0-9_-]{4,20}$')
);

CREATE INDEX IF NOT EXISTS idx_partners_status ON public.partners (status);
CREATE INDEX IF NOT EXISTS idx_partners_scheme_id ON public.partners (scheme_id);

-- 4. Partner Referrals (Permanently Locked at Registration: 1 User = Max 1 Partner)
CREATE TABLE IF NOT EXISTS public.partner_referrals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  partner_id UUID NOT NULL REFERENCES public.partners(id) ON DELETE RESTRICT,
  referred_user_id UUID NOT NULL UNIQUE REFERENCES public.profiles(id) ON DELETE CASCADE,
  referral_code_used TEXT NOT NULL,
  attribution_model_used TEXT NOT NULL DEFAULT 'last_touch',
  attribution_channel TEXT NOT NULL DEFAULT 'affiliate_direct'
    CHECK (attribution_channel IN ('affiliate_direct', 'affiliate_assisted_by_ad', 'manual_admin')),
  utm_source TEXT,
  utm_medium TEXT,
  utm_campaign TEXT,
  landing_path TEXT,
  first_paid_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_partner_referrals_partner_id ON public.partner_referrals (partner_id, created_at DESC);

-- 5. Partner Commissions (1-to-1 per Paid Subscription Payment — Immutable Rate Snapshots)
CREATE TABLE IF NOT EXISTS public.partner_commissions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  partner_id UUID NOT NULL REFERENCES public.partners(id) ON DELETE RESTRICT,
  referral_id UUID REFERENCES public.partner_referrals(id) ON DELETE SET NULL,
  referred_user_id UUID NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  subscription_payment_id UUID NOT NULL UNIQUE REFERENCES public.subscription_payments(id) ON DELETE RESTRICT,
  payment_amount BIGINT NOT NULL CHECK (payment_amount >= 0),
  commission_amount BIGINT NOT NULL CHECK (commission_amount >= 0),
  scheme_id UUID REFERENCES public.partner_commission_schemes(id) ON DELETE RESTRICT,
  scheme_name_snapshot TEXT NOT NULL,
  rate_type_snapshot TEXT NOT NULL,
  rate_value_snapshot NUMERIC(12, 2) NOT NULL,
  holding_days INTEGER NOT NULL DEFAULT 0 CHECK (holding_days >= 0),
  available_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'credited', 'voided')),
  credited_at TIMESTAMPTZ,
  voided_at TIMESTAMPTZ,
  void_reason TEXT,
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_partner_commissions_partner_status
  ON public.partner_commissions (partner_id, status, available_at);
CREATE INDEX IF NOT EXISTS idx_partner_commissions_created
  ON public.partner_commissions (created_at DESC, id ASC);

-- 6. Partner Payout Requests (Supports Full or Partial Wallet Withdrawal)
CREATE TABLE IF NOT EXISTS public.partner_payouts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  partner_id UUID NOT NULL REFERENCES public.partners(id) ON DELETE RESTRICT,
  amount BIGINT NOT NULL CHECK (amount > 0),
  status TEXT NOT NULL DEFAULT 'requested' CHECK (status IN ('requested', 'paid', 'rejected')),
  bank_name_snapshot TEXT NOT NULL,
  bank_account_number_snapshot TEXT NOT NULL,
  bank_account_holder_snapshot TEXT NOT NULL,
  partner_notes TEXT,
  admin_notes TEXT,
  transfer_reference TEXT,
  requested_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  processed_at TIMESTAMPTZ,
  processed_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_partner_payouts_partner_id
  ON public.partner_payouts (partner_id, requested_at DESC);
CREATE INDEX IF NOT EXISTS idx_partner_payouts_status
  ON public.partner_payouts (status, requested_at DESC);

-- 7. Append-Only Partner Wallet Ledger (Zero DELETE, Running Balance Audit Trail)
CREATE TABLE IF NOT EXISTS public.partner_wallet_ledger (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  partner_id UUID NOT NULL REFERENCES public.partners(id) ON DELETE RESTRICT,
  entry_type TEXT NOT NULL CHECK (
    entry_type IN ('commission_earned', 'payout_hold', 'payout_release', 'clawback', 'bonus', 'adjustment')
  ),
  amount BIGINT NOT NULL CHECK (amount <> 0),
  balance_after BIGINT NOT NULL,
  reference_type TEXT NOT NULL CHECK (reference_type IN ('commission', 'payout', 'manual')),
  reference_id UUID,
  description TEXT NOT NULL,
  created_by UUID REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_partner_wallet_ledger_partner_created
  ON public.partner_wallet_ledger (partner_id, created_at DESC, id ASC);

-- Strict idempotency: same commission or payout event can NEVER be posted twice to the wallet
CREATE UNIQUE INDEX IF NOT EXISTS idx_partner_wallet_ledger_idempotent
  ON public.partner_wallet_ledger (entry_type, reference_id)
  WHERE reference_id IS NOT NULL;

-- ============================================================================
-- 8. Audit Parity View (WITH security_invoker = true — Rule #11)
-- ============================================================================
CREATE OR REPLACE VIEW public.v_partner_wallet_audit
WITH (security_invoker = true) AS
SELECT
  p.id AS partner_id,
  p.profile_id,
  p.referral_code,
  p.wallet_balance AS cached_balance,
  COALESCE(SUM(l.amount), 0)::BIGINT AS ledger_balance,
  (p.wallet_balance - COALESCE(SUM(l.amount), 0))::BIGINT AS discrepancy
FROM public.partners p
LEFT JOIN public.partner_wallet_ledger l ON l.partner_id = p.id
GROUP BY p.id, p.profile_id, p.referral_code, p.wallet_balance;

-- ============================================================================
-- 9. Row Level Security (RLS) Policies
-- ============================================================================
ALTER TABLE public.partner_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.partner_commission_schemes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.partners ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.partner_referrals ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.partner_commissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.partner_payouts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.partner_wallet_ledger ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Authenticated can view partner settings" ON public.partner_settings;
CREATE POLICY "Authenticated can view partner settings" ON public.partner_settings
  FOR SELECT TO authenticated
  USING (true);

DROP POLICY IF EXISTS "Authenticated can view commission schemes" ON public.partner_commission_schemes;
CREATE POLICY "Authenticated can view commission schemes" ON public.partner_commission_schemes
  FOR SELECT TO authenticated
  USING (true);

DROP POLICY IF EXISTS "Partners can view own partner profile" ON public.partners;
CREATE POLICY "Partners can view own partner profile" ON public.partners
  FOR SELECT TO authenticated
  USING (profile_id = auth.uid());

DROP POLICY IF EXISTS "Partners can view own referrals" ON public.partner_referrals;
CREATE POLICY "Partners can view own referrals" ON public.partner_referrals
  FOR SELECT TO authenticated
  USING (
    partner_id IN (SELECT id FROM public.partners WHERE profile_id = auth.uid())
  );

DROP POLICY IF EXISTS "Partners can view own commissions" ON public.partner_commissions;
CREATE POLICY "Partners can view own commissions" ON public.partner_commissions
  FOR SELECT TO authenticated
  USING (
    partner_id IN (SELECT id FROM public.partners WHERE profile_id = auth.uid())
  );

DROP POLICY IF EXISTS "Partners can view own payouts" ON public.partner_payouts;
CREATE POLICY "Partners can view own payouts" ON public.partner_payouts
  FOR SELECT TO authenticated
  USING (
    partner_id IN (SELECT id FROM public.partners WHERE profile_id = auth.uid())
  );

DROP POLICY IF EXISTS "Partners can view own wallet ledger" ON public.partner_wallet_ledger;
CREATE POLICY "Partners can view own wallet ledger" ON public.partner_wallet_ledger
  FOR SELECT TO authenticated
  USING (
    partner_id IN (SELECT id FROM public.partners WHERE profile_id = auth.uid())
  );

-- ============================================================================
-- 10. Atomic ACID Wallet RPCs (Pessimistic Locking via FOR UPDATE)
-- ============================================================================

-- 10A. Post single atomic entry to Partner Wallet Ledger (service_role / verified admin)
CREATE OR REPLACE FUNCTION public.post_partner_wallet_entry_v1(
  p_partner_id UUID,
  p_entry_type TEXT,
  p_amount BIGINT,
  p_reference_type TEXT,
  p_reference_id UUID,
  p_description TEXT,
  p_actor_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_partner public.partners%ROWTYPE;
  v_existing public.partner_wallet_ledger%ROWTYPE;
  v_new_balance BIGINT;
  v_entry_id UUID;
BEGIN
  -- Security Guard (Rule #14): only service_role/postgres may post arbitrary wallet entries
  IF current_user NOT IN ('service_role', 'postgres') THEN
    RAISE EXCEPTION 'Akses ditolak: mutasi ledger dompet hanya dapat dieksekusi oleh server terverifikasi.';
  END IF;

  IF p_amount IS NULL OR p_amount = 0 THEN
    RAISE EXCEPTION 'Nominal mutasi dompet tidak boleh nol.';
  END IF;

  -- Lock partner row to serialize all wallet mutations for this partner
  SELECT * INTO v_partner
  FROM public.partners
  WHERE id = p_partner_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Akun partner tidak ditemukan.';
  END IF;

  -- Idempotency check for reference-bound entries
  IF p_reference_id IS NOT NULL THEN
    SELECT * INTO v_existing
    FROM public.partner_wallet_ledger
    WHERE entry_type = p_entry_type
      AND reference_id = p_reference_id
    LIMIT 1;

    IF FOUND THEN
      RETURN jsonb_build_object(
        'idempotent', true,
        'entry_id', v_existing.id,
        'balance_after', v_partner.wallet_balance
      );
    END IF;
  END IF;

  v_new_balance := COALESCE(v_partner.wallet_balance, 0) + p_amount;

  INSERT INTO public.partner_wallet_ledger (
    partner_id,
    entry_type,
    amount,
    balance_after,
    reference_type,
    reference_id,
    description,
    created_by
  ) VALUES (
    p_partner_id,
    p_entry_type,
    p_amount,
    v_new_balance,
    p_reference_type,
    p_reference_id,
    COALESCE(NULLIF(trim(p_description), ''), 'Mutasi dompet partner'),
    p_actor_id
  )
  RETURNING id INTO v_entry_id;

  UPDATE public.partners
  SET wallet_balance = v_new_balance,
      updated_at = now()
  WHERE id = p_partner_id;

  RETURN jsonb_build_object(
    'idempotent', false,
    'entry_id', v_entry_id,
    'balance_after', v_new_balance
  );
END;
$$;

-- 10B. Atomically mature all due pending commissions into partner wallet
CREATE OR REPLACE FUNCTION public.mature_partner_commissions_v1(
  p_partner_id UUID
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_partner public.partners%ROWTYPE;
  v_comm RECORD;
  v_balance BIGINT;
  v_matured_count INTEGER := 0;
  v_matured_amount BIGINT := 0;
BEGIN
  SELECT * INTO v_partner
  FROM public.partners
  WHERE id = p_partner_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Akun partner tidak ditemukan.';
  END IF;

  -- Security Guard (Rule #14)
  IF current_user NOT IN ('service_role', 'postgres')
     AND (auth.uid() IS NULL OR auth.uid() <> v_partner.profile_id) THEN
    RAISE EXCEPTION 'Akses ditolak: Anda tidak memiliki akses ke dompet partner ini.';
  END IF;

  v_balance := COALESCE(v_partner.wallet_balance, 0);

  FOR v_comm IN
    SELECT id, commission_amount, scheme_name_snapshot
    FROM public.partner_commissions
    WHERE partner_id = p_partner_id
      AND status = 'pending'
      AND available_at <= now()
    ORDER BY available_at ASC, created_at ASC, id ASC
    FOR UPDATE
  LOOP
    IF v_comm.commission_amount > 0 THEN
      -- Check idempotency before crediting wallet
      IF NOT EXISTS (
        SELECT 1 FROM public.partner_wallet_ledger
        WHERE entry_type = 'commission_earned'
          AND reference_id = v_comm.id
      ) THEN
        v_balance := v_balance + v_comm.commission_amount;

        INSERT INTO public.partner_wallet_ledger (
          partner_id,
          entry_type,
          amount,
          balance_after,
          reference_type,
          reference_id,
          description
        ) VALUES (
          p_partner_id,
          'commission_earned',
          v_comm.commission_amount,
          v_balance,
          'commission',
          v_comm.id,
          'Komisi matang (' || COALESCE(v_comm.scheme_name_snapshot, 'Partner') || ')'
        );

        v_matured_amount := v_matured_amount + v_comm.commission_amount;
      END IF;
    END IF;

    UPDATE public.partner_commissions
    SET status = 'credited',
        credited_at = now()
    WHERE id = v_comm.id;

    v_matured_count := v_matured_count + 1;
  END LOOP;

  IF v_matured_amount > 0 THEN
    UPDATE public.partners
    SET wallet_balance = v_balance,
        updated_at = now()
    WHERE id = p_partner_id;
  END IF;

  RETURN jsonb_build_object(
    'matured_count', v_matured_count,
    'matured_amount', v_matured_amount,
    'wallet_balance', v_balance
  );
END;
$$;

-- 10C. Atomic Payout Request (Full or Partial Withdrawal — 100% Anti Double-Spend)
CREATE OR REPLACE FUNCTION public.request_partner_payout_v1(
  p_partner_id UUID,
  p_amount BIGINT,
  p_partner_notes TEXT DEFAULT NULL,
  p_actor_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_partner public.partners%ROWTYPE;
  v_scheme_min BIGINT;
  v_global_min BIGINT;
  v_min_payout BIGINT;
  v_comm RECORD;
  v_balance BIGINT;
  v_new_balance BIGINT;
  v_payout_id UUID;
BEGIN
  -- 1. Lock partner row exclusively to prevent concurrent double-spend
  SELECT * INTO v_partner
  FROM public.partners
  WHERE id = p_partner_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Akun partner tidak ditemukan.';
  END IF;

  -- Security Guard (Rule #14)
  IF current_user NOT IN ('service_role', 'postgres')
     AND (auth.uid() IS NULL OR auth.uid() <> v_partner.profile_id) THEN
    RAISE EXCEPTION 'Akses ditolak: Anda tidak berhak mengajukan penarikan untuk akun partner ini.';
  END IF;

  IF v_partner.status <> 'active' THEN
    RAISE EXCEPTION 'Akun partner sedang ditangguhkan sehingga penarikan tidak dapat diproses.';
  END IF;

  IF COALESCE(trim(v_partner.bank_name), '') = ''
     OR COALESCE(trim(v_partner.bank_account_number), '') = ''
     OR COALESCE(trim(v_partner.bank_account_holder), '') = '' THEN
    RAISE EXCEPTION 'Lengkapi informasi rekening bank terlebih dahulu di Pengaturan Rekening.';
  END IF;

  -- 2. Mature any due pending commissions first inside the same lock
  v_balance := COALESCE(v_partner.wallet_balance, 0);
  FOR v_comm IN
    SELECT id, commission_amount, scheme_name_snapshot
    FROM public.partner_commissions
    WHERE partner_id = p_partner_id
      AND status = 'pending'
      AND available_at <= now()
    ORDER BY available_at ASC, created_at ASC, id ASC
    FOR UPDATE
  LOOP
    IF v_comm.commission_amount > 0 AND NOT EXISTS (
      SELECT 1 FROM public.partner_wallet_ledger
      WHERE entry_type = 'commission_earned'
        AND reference_id = v_comm.id
    ) THEN
      v_balance := v_balance + v_comm.commission_amount;
      INSERT INTO public.partner_wallet_ledger (
        partner_id, entry_type, amount, balance_after, reference_type, reference_id, description
      ) VALUES (
        p_partner_id, 'commission_earned', v_comm.commission_amount, v_balance, 'commission', v_comm.id,
        'Komisi matang (' || COALESCE(v_comm.scheme_name_snapshot, 'Partner') || ')'
      );
    END IF;
    UPDATE public.partner_commissions
    SET status = 'credited', credited_at = now()
    WHERE id = v_comm.id;
  END LOOP;

  -- 3. Resolve effective minimum payout
  SELECT min_payout_amount INTO v_scheme_min
  FROM public.partner_commission_schemes
  WHERE id = v_partner.scheme_id;

  SELECT default_min_payout_amount INTO v_global_min
  FROM public.partner_settings
  WHERE id = 1;

  v_min_payout := COALESCE(v_partner.custom_min_payout_amount, v_scheme_min, v_global_min, 100000);

  IF p_amount IS NULL OR p_amount <= 0 THEN
    RAISE EXCEPTION 'Nominal penarikan harus lebih besar dari Rp 0.';
  END IF;

  IF p_amount < v_min_payout THEN
    RAISE EXCEPTION 'Nominal penarikan minimal adalah Rp %.', v_min_payout;
  END IF;

  IF p_amount > v_balance THEN
    RAISE EXCEPTION 'Saldo dompet tidak mencukupi (saldo siap tarik: Rp %).', v_balance;
  END IF;

  -- 4. Create immutable payout request
  INSERT INTO public.partner_payouts (
    partner_id,
    amount,
    status,
    bank_name_snapshot,
    bank_account_number_snapshot,
    bank_account_holder_snapshot,
    partner_notes
  ) VALUES (
    p_partner_id,
    p_amount,
    'requested',
    trim(v_partner.bank_name),
    trim(v_partner.bank_account_number),
    trim(v_partner.bank_account_holder),
    NULLIF(trim(COALESCE(p_partner_notes, '')), '')
  )
  RETURNING id INTO v_payout_id;

  -- 5. Debit wallet via append-only payout_hold entry
  v_new_balance := v_balance - p_amount;

  INSERT INTO public.partner_wallet_ledger (
    partner_id,
    entry_type,
    amount,
    balance_after,
    reference_type,
    reference_id,
    description,
    created_by
  ) VALUES (
    p_partner_id,
    'payout_hold',
    -p_amount,
    v_new_balance,
    'payout',
    v_payout_id,
    'Pengajuan penarikan saldo ke ' || trim(v_partner.bank_name) || ' (' || trim(v_partner.bank_account_number) || ')',
    COALESCE(p_actor_id, v_partner.profile_id)
  );

  UPDATE public.partners
  SET wallet_balance = v_new_balance,
      updated_at = now()
  WHERE id = p_partner_id;

  RETURN jsonb_build_object(
    'payout_id', v_payout_id,
    'amount', p_amount,
    'wallet_balance', v_new_balance
  );
END;
$$;

-- 10D. Atomic Payout Resolution by Superadmin ('paid' or 'rejected' with auto-refund to wallet)
CREATE OR REPLACE FUNCTION public.resolve_partner_payout_v1(
  p_payout_id UUID,
  p_action TEXT,
  p_transfer_reference TEXT DEFAULT NULL,
  p_admin_notes TEXT DEFAULT NULL,
  p_actor_id UUID DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_payout public.partner_payouts%ROWTYPE;
  v_partner public.partners%ROWTYPE;
  v_new_balance BIGINT;
BEGIN
  IF current_user NOT IN ('service_role', 'postgres') THEN
    RAISE EXCEPTION 'Akses ditolak: pemrosesan payout hanya dapat dilakukan melalui server Superadmin.';
  END IF;

  IF p_action NOT IN ('paid', 'rejected') THEN
    RAISE EXCEPTION 'Aksi payout tidak valid (harus paid atau rejected).';
  END IF;

  -- Lock payout row to prevent double processing
  SELECT * INTO v_payout
  FROM public.partner_payouts
  WHERE id = p_payout_id
  FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Permintaan penarikan tidak ditemukan.';
  END IF;

  IF v_payout.status <> 'requested' THEN
    RAISE EXCEPTION 'Permintaan penarikan ini sudah diproses sebelumnya (status: %).', v_payout.status;
  END IF;

  IF p_action = 'paid' THEN
    UPDATE public.partner_payouts
    SET status = 'paid',
        transfer_reference = NULLIF(trim(COALESCE(p_transfer_reference, '')), ''),
        admin_notes = NULLIF(trim(COALESCE(p_admin_notes, '')), ''),
        processed_at = now(),
        processed_by = p_actor_id
    WHERE id = p_payout_id;

    SELECT wallet_balance INTO v_new_balance
    FROM public.partners
    WHERE id = v_payout.partner_id;

    RETURN jsonb_build_object(
      'payout_id', p_payout_id,
      'status', 'paid',
      'wallet_balance', COALESCE(v_new_balance, 0)
    );
  ELSE
    -- Rejected: lock partner row & release held funds back to wallet_balance atomically
    SELECT * INTO v_partner
    FROM public.partners
    WHERE id = v_payout.partner_id
    FOR UPDATE;

    v_new_balance := COALESCE(v_partner.wallet_balance, 0) + v_payout.amount;

    UPDATE public.partner_payouts
    SET status = 'rejected',
        admin_notes = NULLIF(trim(COALESCE(p_admin_notes, '')), ''),
        processed_at = now(),
        processed_by = p_actor_id
    WHERE id = p_payout_id;

    INSERT INTO public.partner_wallet_ledger (
      partner_id,
      entry_type,
      amount,
      balance_after,
      reference_type,
      reference_id,
      description,
      created_by
    ) VALUES (
      v_payout.partner_id,
      'payout_release',
      v_payout.amount,
      v_new_balance,
      'payout',
      p_payout_id,
      'Pengembalian saldo — penarikan ditolak' || CASE WHEN NULLIF(trim(COALESCE(p_admin_notes, '')), '') IS NOT NULL THEN ': ' || trim(p_admin_notes) ELSE '' END,
      p_actor_id
    );

    UPDATE public.partners
    SET wallet_balance = v_new_balance,
        updated_at = now()
    WHERE id = v_payout.partner_id;

    RETURN jsonb_build_object(
      'payout_id', p_payout_id,
      'status', 'rejected',
      'wallet_balance', v_new_balance
    );
  END IF;
END;
$$;

-- Restrict RPC execution privileges strictly
REVOKE EXECUTE ON FUNCTION public.post_partner_wallet_entry_v1(UUID, TEXT, BIGINT, TEXT, UUID, TEXT, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.post_partner_wallet_entry_v1(UUID, TEXT, BIGINT, TEXT, UUID, TEXT, UUID) TO service_role;

REVOKE EXECUTE ON FUNCTION public.mature_partner_commissions_v1(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.mature_partner_commissions_v1(UUID) TO authenticated, service_role;

REVOKE EXECUTE ON FUNCTION public.request_partner_payout_v1(UUID, BIGINT, TEXT, UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.request_partner_payout_v1(UUID, BIGINT, TEXT, UUID) TO authenticated, service_role;

REVOKE EXECUTE ON FUNCTION public.resolve_partner_payout_v1(UUID, TEXT, TEXT, TEXT, UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_partner_payout_v1(UUID, TEXT, TEXT, TEXT, UUID) TO service_role;

-- ============================================================================
-- 11. Idempotent Initial Seed (Default: 10% Selamanya, Last-Touch 90 Hari)
-- ============================================================================
INSERT INTO public.partner_settings (
  id, attribution_model, paid_ads_override, cookie_window_days, default_min_payout_amount
) VALUES (
  1, 'last_touch', false, 90, 100000
)
ON CONFLICT (id) DO NOTHING;

INSERT INTO public.partner_commission_schemes (
  code,
  name,
  description,
  commission_type,
  commission_value,
  recurring_duration_months,
  holding_days,
  min_payout_amount,
  is_active,
  is_default
) VALUES (
  'default-10-lifetime',
  'Standar — 10% Selamanya',
  'Skema bawaan ShapeUp Partner: komisi berulang 10% selamanya dari setiap pembayaran langganan klien referral.',
  'percentage',
  10,
  NULL,
  0,
  100000,
  true,
  true
)
ON CONFLICT DO NOTHING;
