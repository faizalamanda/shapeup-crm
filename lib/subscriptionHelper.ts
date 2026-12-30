import type { SupabaseClient } from '@supabase/supabase-js'

export const DEFAULT_TRIAL_DAYS = 30
export const DEFAULT_GRACE_PERIOD_DAYS = 7

export type RawSubscriptionStatus = 'free' | 'trial' | 'active' | 'expired' | 'suspended'
export type EffectiveSubscriptionStatus = 'free' | 'trial' | 'active' | 'grace_period' | 'expired' | 'suspended'

export interface SubscriptionPlanRow {
  id: string
  code: string
  name: string
  description?: string | null
  price_monthly: number
  default_trial_days: number
  grace_period_days: number
  badge_color: string
  sort_order: number
  is_active: boolean
  is_default_for_new_user: boolean
  created_at?: string
  updated_at?: string
}

export interface UserSubscriptionRow {
  id: string
  user_id: string
  plan_id: string | null
  plan_name_snapshot: string
  status: RawSubscriptionStatus
  trial_days: number
  grace_period_days: number
  starts_at: string | null
  ends_at: string | null
  grace_ends_at: string | null
  notes?: string | null
  updated_by?: string | null
  created_at?: string
  updated_at?: string
  subscription_plans?: SubscriptionPlanRow | null
}

export interface EvaluatedSubscription {
  hasRecord: boolean
  subscriptionId: string | null
  ownerUserId: string | null
  planId: string | null
  planCode: string | null
  planName: string
  badgeColor: string
  priceMonthly: number
  isLegacyPlan: boolean
  rawStatus: RawSubscriptionStatus
  effectiveStatus: EffectiveSubscriptionStatus
  startsAt: string | null
  endsAt: string | null
  graceEndsAt: string | null
  gracePeriodDays: number
  daysRemaining: number | null
  graceDaysRemaining: number | null
  isInGracePeriod: boolean
  shouldRedirectToPayment: boolean
  notes: string | null
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function isUuid(val: unknown): val is string {
  return typeof val === 'string' && UUID_REGEX.test(val.trim())
}

export function slugifyPlanCode(input: string): string {
  return input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
}

export function parseNonNegativeInt(val: unknown, fallback: number): number {
  if (val === null || val === undefined || val === '') return fallback
  const n = Number(val)
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback
}

export function computeGraceEndsAt(endsAtIso: string | null, graceDays = DEFAULT_GRACE_PERIOD_DAYS): string | null {
  if (!endsAtIso) return null
  const endsMs = new Date(endsAtIso).getTime()
  if (!Number.isFinite(endsMs)) return null
  const safeGraceDays = Math.max(0, Number.isFinite(graceDays) ? Math.floor(graceDays) : DEFAULT_GRACE_PERIOD_DAYS)
  return new Date(endsMs + safeGraceDays * 24 * 60 * 60 * 1000).toISOString()
}

const MS_PER_DAY = 24 * 60 * 60 * 1000

/**
 * Deterministic evaluator for user-bound subscription lifecycle:
 * - `free`: never expires, full access.
 * - `suspended`: immediately redirects to payment / billing notice.
 * - `trial` or `active`:
 *    - now <= ends_at              -> `trial` / `active`
 *    - ends_at < now <= grace_ends -> `grace_period` (show 7-day notification banner, access remains open)
 *    - now > grace_ends            -> `expired` (redirect to /billing payment page)
 * - `expired`: redirects to /billing payment page.
 */
export function evaluateSubscriptionState(
  sub: UserSubscriptionRow | null | undefined,
  nowDate: Date = new Date()
): EvaluatedSubscription {
  if (!sub) {
    return {
      hasRecord: false,
      subscriptionId: null,
      ownerUserId: null,
      planId: null,
      planCode: null,
      planName: 'Trial',
      badgeColor: '#2563EB',
      priceMonthly: 0,
      isLegacyPlan: false,
      rawStatus: 'trial',
      effectiveStatus: 'trial',
      startsAt: null,
      endsAt: null,
      graceEndsAt: null,
      gracePeriodDays: DEFAULT_GRACE_PERIOD_DAYS,
      daysRemaining: null,
      graceDaysRemaining: null,
      isInGracePeriod: false,
      shouldRedirectToPayment: false,
      notes: null,
    }
  }

  const plan = sub.subscription_plans || null
  const planName = (plan?.name || sub.plan_name_snapshot || 'Trial').trim()
  const badgeColor = plan?.badge_color || '#2563EB'
  const priceMonthly = Number(plan?.price_monthly) || 0
  const isLegacyPlan = Boolean(plan && plan.is_active === false)
  const graceDays = Number.isFinite(Number(sub.grace_period_days))
    ? Math.max(0, Number(sub.grace_period_days))
    : DEFAULT_GRACE_PERIOD_DAYS

  const rawStatus: RawSubscriptionStatus = sub.status || 'trial'
  const nowMs = nowDate.getTime()
  const endsAtIso = sub.ends_at || null
  const endsMs = endsAtIso ? new Date(endsAtIso).getTime() : NaN
  const graceEndsIso =
    sub.grace_ends_at || (endsAtIso ? computeGraceEndsAt(endsAtIso, graceDays) : null)
  const graceEndsMs = graceEndsIso ? new Date(graceEndsIso).getTime() : NaN

  let effectiveStatus: EffectiveSubscriptionStatus = rawStatus
  let daysRemaining: number | null = null
  let graceDaysRemaining: number | null = null

  if (rawStatus === 'free') {
    effectiveStatus = 'free'
  } else if (rawStatus === 'suspended') {
    effectiveStatus = 'suspended'
  } else if (rawStatus === 'expired') {
    effectiveStatus = 'expired'
    daysRemaining = 0
    graceDaysRemaining = 0
  } else if (rawStatus === 'trial' || rawStatus === 'active') {
    if (Number.isFinite(endsMs)) {
      if (nowMs <= endsMs) {
        effectiveStatus = rawStatus
        daysRemaining = Math.max(1, Math.ceil((endsMs - nowMs) / MS_PER_DAY))
      } else if (Number.isFinite(graceEndsMs) && nowMs <= graceEndsMs) {
        effectiveStatus = 'grace_period'
        daysRemaining = 0
        graceDaysRemaining = Math.max(1, Math.ceil((graceEndsMs - nowMs) / MS_PER_DAY))
      } else {
        effectiveStatus = 'expired'
        daysRemaining = 0
        graceDaysRemaining = 0
      }
    } else {
      effectiveStatus = rawStatus
    }
  }

  const isInGracePeriod = effectiveStatus === 'grace_period'
  const shouldRedirectToPayment = effectiveStatus === 'expired' || effectiveStatus === 'suspended'

  return {
    hasRecord: true,
    subscriptionId: sub.id,
    ownerUserId: sub.user_id,
    planId: sub.plan_id,
    planCode: plan?.code || null,
    planName,
    badgeColor,
    priceMonthly,
    isLegacyPlan,
    rawStatus,
    effectiveStatus,
    startsAt: sub.starts_at || null,
    endsAt: endsAtIso,
    graceEndsAt: graceEndsIso,
    gracePeriodDays: graceDays,
    daysRemaining,
    graceDaysRemaining,
    isInGracePeriod,
    shouldRedirectToPayment,
    notes: sub.notes || null,
  }
}

/**
 * Ensures an Owner account has a default 30-day trial (+ 7-day grace period) subscription row.
 * Idempotent & non-throwing if migration tables are not yet deployed.
 */
export async function ensureOwnerTrialSubscription(
  userId: string,
  supabaseAdmin: SupabaseClient
): Promise<UserSubscriptionRow | null> {
  if (!isUuid(userId)) return null

  try {
    const { data: existing, error: existingErr } = await supabaseAdmin
      .from('user_subscriptions')
      .select('*, subscription_plans (*)')
      .eq('user_id', userId)
      .maybeSingle()

    if (existingErr) {
      // Gracefully skip if table does not exist yet
      if (existingErr.code === '42P01' || existingErr.message?.includes('does not exist')) {
        return null
      }
      console.warn('[subscriptionHelper] Error reading user_subscriptions:', existingErr.message)
      return null
    }

    if (existing) {
      return existing as UserSubscriptionRow
    }

    // Find default plan for new user (fallback to first active plan)
    let { data: defaultPlan } = await supabaseAdmin
      .from('subscription_plans')
      .select('*')
      .eq('is_default_for_new_user', true)
      .eq('is_active', true)
      .maybeSingle()

    if (!defaultPlan) {
      const { data: firstActive } = await supabaseAdmin
        .from('subscription_plans')
        .select('*')
        .eq('is_active', true)
        .order('sort_order', { ascending: true })
        .limit(1)
        .maybeSingle()
      defaultPlan = firstActive
    }

    const trialDays = parseNonNegativeInt(defaultPlan?.default_trial_days, DEFAULT_TRIAL_DAYS)
    const graceDays = parseNonNegativeInt(defaultPlan?.grace_period_days, DEFAULT_GRACE_PERIOD_DAYS)
    const now = new Date()
    const endsAt = new Date(now.getTime() + trialDays * MS_PER_DAY)
    const graceEndsAt = new Date(endsAt.getTime() + graceDays * MS_PER_DAY)

    const { data: inserted, error: insertErr } = await supabaseAdmin
      .from('user_subscriptions')
      .upsert(
        {
          user_id: userId,
          plan_id: isUuid(defaultPlan?.id) ? defaultPlan.id : null,
          plan_name_snapshot: defaultPlan?.name || 'Starter',
          status: 'trial',
          trial_days: trialDays,
          grace_period_days: graceDays,
          starts_at: now.toISOString(),
          ends_at: endsAt.toISOString(),
          grace_ends_at: graceEndsAt.toISOString(),
        },
        { onConflict: 'user_id', ignoreDuplicates: true }
      )
      .select('*, subscription_plans (*)')
      .maybeSingle()

    if (insertErr) {
      console.warn('[subscriptionHelper] Failed to create default trial subscription:', insertErr.message)
      return null
    }

    if (inserted) return inserted as UserSubscriptionRow

    // Concurrent insert race: re-read
    const { data: refetched } = await supabaseAdmin
      .from('user_subscriptions')
      .select('*, subscription_plans (*)')
      .eq('user_id', userId)
      .maybeSingle()

    return (refetched as UserSubscriptionRow) || null
  } catch (err) {
    console.warn('[subscriptionHelper] Unexpected error ensuring trial subscription:', err)
    return null
  }
}

export function isMissingSubscriptionTablesError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const rec = err as { code?: unknown; message?: unknown }
  const code = String(rec.code || '')
  const msg = String(rec.message || '').toLowerCase()
  return (
    code === '42P01' ||
    code === 'PGRST205' ||
    msg.includes('does not exist') ||
    msg.includes('could not find the table')
  )
}

export function isBillingExemptPath(pathname: string): boolean {
  return (
    pathname === '/' ||
    pathname.startsWith('/login') ||
    pathname.startsWith('/register') ||
    pathname.startsWith('/forgot-password') ||
    pathname.startsWith('/reset-password') ||
    pathname.startsWith('/offline') ||
    pathname.startsWith('/billing') ||
    pathname.startsWith('/partner') ||
    pathname.startsWith('/platform-admin')
  )
}

export interface BillingRedirectGateInput {
  pathname: string
  isOffline: boolean
  isLoggingOut: boolean
  bizLoading: boolean
  subscriptionVerified: boolean
  hasUserProfile: boolean
  isSuperadmin: boolean
  subscription: Pick<EvaluatedSubscription, 'hasRecord' | 'shouldRedirectToPayment'> | null
}

/**
 * Pure MC/DC predicate: Redirects to /billing ONLY when online, authenticated,
 * non-superadmin, on a non-exempt route, AND server affirmatively verified an
 * expired/suspended subscription record (never from stale localStorage cache).
 */
export function shouldRedirectToBillingPayment(input: BillingRedirectGateInput): boolean {
  return (
    !isBillingExemptPath(input.pathname) &&
    !input.isOffline &&
    !input.isLoggingOut &&
    !input.bizLoading &&
    input.subscriptionVerified &&
    input.hasUserProfile &&
    !input.isSuperadmin &&
    Boolean(input.subscription?.hasRecord && input.subscription?.shouldRedirectToPayment)
  )
}

export interface GraceBannerGateInput {
  isSuperadmin: boolean
  subscriptionVerified: boolean
  subscription: Pick<EvaluatedSubscription, 'hasRecord' | 'isInGracePeriod' | 'shouldRedirectToPayment'> | null
}

/**
 * Pure MC/DC predicate: Shows the 7-day grace period warning banner ONLY when
 * server verified a subscription record in active grace period (zero stale-cache flash,
 * zero SSR hydration mismatch, mutually exclusive with redirect).
 */
export function shouldShowGracePeriodBanner(input: GraceBannerGateInput): boolean {
  return (
    !input.isSuperadmin &&
    input.subscriptionVerified &&
    Boolean(
      input.subscription?.hasRecord &&
      input.subscription?.isInGracePeriod &&
      !input.subscription?.shouldRedirectToPayment
    )
  )
}

/**
 * Pure helper for calculating renewal period_start & period_end:
 * - If already `active` with future `ends_at`, chains cleanly from existing `ends_at` (zero lost days).
 * - Otherwise (trial / grace_period / expired / new), starts fresh from `paidAt`.
 */
export function computePaymentRenewalWindow(params: {
  existingStatus?: RawSubscriptionStatus | null
  existingEndsAt?: string | null
  paidAt: Date
  durationDays: number
  graceDays?: number
}): { periodStart: Date; periodEnd: Date; graceEndsAt: string | null } {
  const safeDuration = Math.max(1, Math.min(3650, Math.floor(params.durationDays || 30)))
  const safeGrace = Math.max(0, Math.floor(params.graceDays ?? DEFAULT_GRACE_PERIOD_DAYS))
  const existingEndsMs = params.existingEndsAt ? new Date(params.existingEndsAt).getTime() : NaN
  const shouldChain =
    params.existingStatus === 'active' &&
    Number.isFinite(existingEndsMs) &&
    existingEndsMs > params.paidAt.getTime()

  const periodStart = shouldChain ? new Date(existingEndsMs) : params.paidAt
  const periodEnd = new Date(periodStart.getTime() + safeDuration * MS_PER_DAY)
  const graceEndsAt = computeGraceEndsAt(periodEnd.toISOString(), safeGrace)
  return { periodStart, periodEnd, graceEndsAt }
}

