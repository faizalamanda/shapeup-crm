-- ============================================================================
-- ShapeUp CRM — User-Bound Custom Subscription Plans & Payment Ledger (Stage 1)
--
-- Architecture:
-- 1. `subscription_plans`: Dynamic custom plan catalog (editable name/price).
--    Deactivating a plan (`is_active = false`) closes new signups ONLY;
--    existing subscribers stay active on their legacy plan (Grandfathering).
--    `ON DELETE RESTRICT` prevents deleting plans that have subscribers/payments.
-- 2. `user_subscriptions`: 1-to-1 per Owner user (`profiles.id`).
--    Default new owner starts on 30-day `trial` + 7-day `grace_period`.
--    Staff inherit subscription status from their active business's `owner_id`.
-- 3. `subscription_payments`: Append-only payment log (manual-first, webhook-ready
--    for Stage 2 Affiliate commission triggers & Stage 3 Payment Gateways).
-- ============================================================================

-- 1. Master Subscription Plans (Custom Plan Names & Pricing)
CREATE TABLE IF NOT EXISTS public.subscription_plans (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code text NOT NULL UNIQUE,
  name text NOT NULL,
  description text,
  price_monthly bigint NOT NULL DEFAULT 0 CHECK (price_monthly >= 0),
  default_trial_days integer NOT NULL DEFAULT 30 CHECK (default_trial_days >= 0),
  grace_period_days integer NOT NULL DEFAULT 7 CHECK (grace_period_days >= 0),
  badge_color text NOT NULL DEFAULT '#2563EB',
  sort_order integer NOT NULL DEFAULT 0,
  is_active boolean NOT NULL DEFAULT true,
  is_default_for_new_user boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Ensure at most one default plan exists for new owner users
CREATE UNIQUE INDEX IF NOT EXISTS idx_subscription_plans_single_default
  ON public.subscription_plans (is_default_for_new_user)
  WHERE is_default_for_new_user = true;

-- 2. User Subscriptions (1-to-1 per Owner Profile)
CREATE TABLE IF NOT EXISTS public.user_subscriptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL UNIQUE REFERENCES public.profiles(id) ON DELETE CASCADE,
  plan_id uuid REFERENCES public.subscription_plans(id) ON DELETE RESTRICT,
  plan_name_snapshot text NOT NULL DEFAULT 'Starter',
  status text NOT NULL DEFAULT 'trial'
    CHECK (status IN ('free', 'trial', 'active', 'expired', 'suspended')),
  trial_days integer NOT NULL DEFAULT 30 CHECK (trial_days >= 0),
  grace_period_days integer NOT NULL DEFAULT 7 CHECK (grace_period_days >= 0),
  starts_at timestamptz NOT NULL DEFAULT now(),
  ends_at timestamptz,
  grace_ends_at timestamptz,
  notes text,
  updated_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_user_subscriptions_status
  ON public.user_subscriptions (status);

CREATE INDEX IF NOT EXISTS idx_user_subscriptions_plan_id
  ON public.user_subscriptions (plan_id);

CREATE INDEX IF NOT EXISTS idx_user_subscriptions_ends_at
  ON public.user_subscriptions (ends_at);

-- 3. Subscription Payments (Append-Only, Webhook-Ready Ledger)
CREATE TABLE IF NOT EXISTS public.subscription_payments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  subscription_id uuid REFERENCES public.user_subscriptions(id) ON DELETE SET NULL,
  plan_id uuid REFERENCES public.subscription_plans(id) ON DELETE RESTRICT,
  plan_name_snapshot text NOT NULL,
  amount bigint NOT NULL DEFAULT 0 CHECK (amount >= 0),
  duration_days integer NOT NULL DEFAULT 30 CHECK (duration_days > 0),
  payment_source text NOT NULL DEFAULT 'manual'
    CHECK (payment_source IN ('manual', 'xendit', 'midtrans', 'mayar')),
  payment_method text,
  external_ref text UNIQUE,
  status text NOT NULL DEFAULT 'paid'
    CHECK (status IN ('paid', 'voided', 'refunded')),
  period_start timestamptz,
  period_end timestamptz,
  notes text,
  recorded_by uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  paid_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_subscription_payments_user_id
  ON public.subscription_payments (user_id, paid_at DESC);

CREATE INDEX IF NOT EXISTS idx_subscription_payments_status_paid_at
  ON public.subscription_payments (status, paid_at DESC);

-- 4. Enable Row Level Security (RLS)
ALTER TABLE public.subscription_plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.user_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.subscription_payments ENABLE ROW LEVEL SECURITY;

-- Plans: authenticated users can read catalog (active + their legacy plan metadata)
DROP POLICY IF EXISTS "Authenticated users can view subscription plans" ON public.subscription_plans;
CREATE POLICY "Authenticated users can view subscription plans"
  ON public.subscription_plans
  FOR SELECT TO authenticated
  USING (true);

-- User Subscriptions: owners can view their own; staff can view their assigned business owner's subscription
DROP POLICY IF EXISTS "Users and assigned staff can view relevant subscriptions" ON public.user_subscriptions;
CREATE POLICY "Users and assigned staff can view relevant subscriptions"
  ON public.user_subscriptions
  FOR SELECT TO authenticated
  USING (
    user_id = auth.uid()
    OR EXISTS (
      SELECT 1
      FROM public.businesses b
      JOIN public.business_staff bs ON bs.business_id = b.id
      WHERE b.owner_id = user_subscriptions.user_id
        AND bs.profile_id = auth.uid()
    )
  );

-- Subscription Payments: owners can view only their own payment history
DROP POLICY IF EXISTS "Users can view own subscription payments" ON public.subscription_payments;
CREATE POLICY "Users can view own subscription payments"
  ON public.subscription_payments
  FOR SELECT TO authenticated
  USING (user_id = auth.uid());

-- 5. Seed Initial Editable Custom Plans (can be freely renamed/edited/archived in /platform-admin)
INSERT INTO public.subscription_plans (
  code, name, description, price_monthly, default_trial_days, grace_period_days, badge_color, sort_order, is_active, is_default_for_new_user
)
VALUES
  ('starter', 'Starter', 'Paket awal untuk bisnis yang baru bertumbuh', 149000, 30, 7, '#2563EB', 1, true, true),
  ('pro', 'Pro', 'Paket lengkap untuk operasional bisnis & tim aktif', 399000, 30, 7, '#7C3AED', 2, true, false),
  ('enterprise', 'Enterprise', 'Paket skala besar dengan kebutuhan multi-cabang penuh', 899000, 30, 7, '#D97706', 3, true, false)
ON CONFLICT DO NOTHING;

-- 6. Safe Backfill: Give every existing business owner a fresh 30-day trial + 7-day grace period
--    starting from migration time (never retroactively locks out existing accounts on deploy)
INSERT INTO public.user_subscriptions (
  user_id,
  plan_id,
  plan_name_snapshot,
  status,
  trial_days,
  grace_period_days,
  starts_at,
  ends_at,
  grace_ends_at
)
SELECT DISTINCT
  b.owner_id,
  dp.id,
  COALESCE(dp.name, 'Starter'),
  'trial',
  COALESCE(dp.default_trial_days, 30),
  COALESCE(dp.grace_period_days, 7),
  now(),
  now() + make_interval(days => COALESCE(dp.default_trial_days, 30)),
  now() + make_interval(days => COALESCE(dp.default_trial_days, 30) + COALESCE(dp.grace_period_days, 7))
FROM public.businesses b
JOIN public.profiles p ON p.id = b.owner_id
LEFT JOIN LATERAL (
  SELECT id, name, default_trial_days, grace_period_days
  FROM public.subscription_plans
  WHERE is_default_for_new_user = true AND is_active = true
  ORDER BY sort_order ASC
  LIMIT 1
) dp ON true
WHERE b.owner_id IS NOT NULL
ON CONFLICT (user_id) DO NOTHING;
