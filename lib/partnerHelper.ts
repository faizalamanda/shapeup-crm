/**
 * ShapeUp CRM — Pure Partner / Affiliate Engine & MC/DC Guards
 *
 * Single Source of Truth for:
 * - Attribution resolution (Last-Touch / First-Touch, 90d server-verified window,
 *   Internal Paid Ads policy, explicit `?ref=direct` clear).
 * - 3-Layer Custom Commission calculation (per-partner override -> duration cap ->
 *   first-payment special -> tiered inclusive boundary -> base percentage/fixed).
 * - Strict 3-layer Staff isolation & Pure Partner routing predicates.
 * - OWASP input & redirect sanitization + email masking for tenant privacy.
 */

export const DEFAULT_COOKIE_WINDOW_DAYS = 90
export const DEFAULT_MIN_PAYOUT_AMOUNT = 100000
export const PARTNER_COOKIE_FIRST = 'su_ref_first'
export const PARTNER_COOKIE_LAST = 'su_ref_last'
export const PARTNER_COOKIE_UTM = 'su_ref_utm'

const MS_PER_DAY = 24 * 60 * 60 * 1000
const REFERRAL_CODE_REGEX = /^[A-Z0-9_-]{4,20}$/

export const RESERVED_REFERRAL_CODES = new Set([
  'DIRECT',
  'NONE',
  'NULL',
  'UNDEFINED',
  'ADMIN',
  'SUPERADMIN',
  'API',
  'AUTH',
  'LOGIN',
  'REGISTER',
  'PARTNER',
  'AFFILIATE',
  'BILLING',
  'SHAPEUP',
  'OFFICIAL',
  'SYSTEM',
  'PLATFORM',
  'SUPPORT',
  'ONBOARDING',
  'DASHBOARD',
])

export const PAID_AD_MEDIUMS = new Set([
  'cpc',
  'ppc',
  'paid',
  'paid_social',
  'paidsocial',
  'paid-social',
  'paid_search',
  'paid-search',
  'cpm',
  'ads',
  'display',
  'retargeting',
])

export type AttributionModel = 'last_touch' | 'first_touch'
export type AttributionChannel = 'affiliate_direct' | 'affiliate_assisted_by_ad' | 'manual_admin'
export type CommissionType = 'percentage' | 'fixed' | 'tiered'
export type OverrideCommissionType = 'percentage' | 'fixed'
export type PartnerStatus = 'active' | 'suspended'
export type CommissionStatus = 'pending' | 'credited' | 'voided'
export type PayoutStatus = 'requested' | 'paid' | 'rejected'
export type WalletEntryType =
  | 'commission_earned'
  | 'payout_hold'
  | 'payout_release'
  | 'clawback'
  | 'bonus'
  | 'adjustment'

export interface PartnerSettings {
  attribution_model: AttributionModel
  paid_ads_override: boolean
  cookie_window_days: number
  default_min_payout_amount: number
}

export const DEFAULT_PARTNER_SETTINGS: PartnerSettings = {
  attribution_model: 'last_touch',
  paid_ads_override: false,
  cookie_window_days: DEFAULT_COOKIE_WINDOW_DAYS,
  default_min_payout_amount: DEFAULT_MIN_PAYOUT_AMOUNT,
}

export interface CommissionTier {
  min_active_referrals: number
  rate: number
  label?: string
}

export interface PartnerCommissionScheme {
  id: string
  code: string
  name: string
  description?: string | null
  commission_type: CommissionType
  commission_value: number
  first_payment_type?: OverrideCommissionType | null
  first_payment_value?: number | null
  tiers_json?: CommissionTier[] | null
  recurring_duration_months?: number | null
  holding_days: number
  min_payout_amount: number
  is_active: boolean
  is_default: boolean
}

export interface PartnerRow {
  id: string
  profile_id: string
  referral_code: string
  status: PartnerStatus
  scheme_id: string | null
  custom_commission_type: OverrideCommissionType | null
  custom_commission_value: number | null
  custom_min_payout_amount: number | null
  wallet_balance: number
  bank_name: string | null
  bank_account_number: string | null
  bank_account_holder: string | null
  phone: string | null
  notes?: string | null
  activated_at: string
  created_at?: string
  updated_at?: string
  partner_commission_schemes?: PartnerCommissionScheme | null
}

export interface RefCookiePayload {
  code: string
  ts: number
  landingPath?: string | null
}

export interface UtmCookiePayload {
  source?: string | null
  medium?: string | null
  campaign?: string | null
  isPaidAd?: boolean
  paidTs?: number | null
  ts?: number
}

export function parseNonNegativeInt(val: unknown, fallback: number): number {
  if (val === null || val === undefined || val === '') return fallback
  const n = Number(val)
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback
}

export function parseNonNegativeNumber(val: unknown, fallback: number): number {
  if (val === null || val === undefined || val === '') return fallback
  const n = Number(val)
  return Number.isFinite(n) && n >= 0 ? n : fallback
}

export function isExplicitClearRef(raw: unknown): boolean {
  if (typeof raw !== 'string') return false
  const cleaned = raw.trim().toUpperCase()
  return cleaned === 'DIRECT' || cleaned === 'NONE'
}

export function normalizeReferralCode(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const cleaned = raw.trim().toUpperCase()
  if (!REFERRAL_CODE_REGEX.test(cleaned)) return null
  if (RESERVED_REFERRAL_CODES.has(cleaned)) return null
  return cleaned
}

export function validateCustomReferralCode(raw: unknown): {
  valid: boolean
  code?: string
  error?: string
} {
  if (typeof raw !== 'string' || !raw.trim()) {
    return { valid: false, error: 'Kode referral tidak boleh kosong.' }
  }
  const cleaned = raw.trim().toUpperCase()
  if (cleaned.length < 4 || cleaned.length > 20) {
    return { valid: false, error: 'Kode referral harus terdiri dari 4 hingga 20 karakter.' }
  }
  if (!REFERRAL_CODE_REGEX.test(cleaned)) {
    return { valid: false, error: 'Kode referral hanya boleh menggunakan huruf, angka, tanda hubung (-), atau garis bawah (_).' }
  }
  if (RESERVED_REFERRAL_CODES.has(cleaned)) {
    return { valid: false, error: `Kode "${cleaned}" dicadangkan oleh sistem. Silakan pilih kode lain.` }
  }
  return { valid: true, code: cleaned }
}

export function generateReferralCodeCandidate(fullName?: string | null, email?: string | null, attempt = 0): string {
  const source = (fullName || email?.split('@')[0] || 'PARTNER')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
  const prefix = (source.slice(0, 6) || 'PTR').padEnd(3, 'X')
  const randLen = attempt === 0 ? 4 : 5
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  let suffix = ''
  for (let i = 0; i < randLen; i++) {
    suffix += chars.charAt(Math.floor(Math.random() * chars.length))
  }
  const candidate = `${prefix}${suffix}`.slice(0, 20)
  return normalizeReferralCode(candidate) || `PTR${Date.now().toString(36).toUpperCase().slice(-6)}`
}

export function slugifySchemeCode(input: string): string {
  return input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
}

export function safeInternalRedirectPath(next: unknown, fallback = '/onboarding'): string {
  if (typeof next !== 'string') return fallback
  const trimmed = next.trim()
  if (!trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.startsWith('/\\')) {
    return fallback
  }
  return trimmed
}

/**
 * Masks referred customer email for Partner Portal privacy (e.g., `bu***@gmail.com`).
 */
export function maskEmailForPartner(email: string | null | undefined): string {
  if (!email || typeof email !== 'string') return '-'
  const trimmed = email.trim()
  const atIdx = trimmed.indexOf('@')
  if (atIdx <= 0) return '***'
  const local = trimmed.slice(0, atIdx)
  const domain = trimmed.slice(atIdx + 1)
  const visible = local.length <= 2 ? local.charAt(0) : local.slice(0, 2)
  return `${visible}***@${domain}`
}

export function isPaidAdTraffic(params: {
  utmMedium?: string | null
  utmSource?: string | null
  gclid?: string | null
  fbclid?: string | null
  ttclid?: string | null
}): boolean {
  if (params.gclid || params.fbclid || params.ttclid) return true
  const medium = (params.utmMedium || '').trim().toLowerCase()
  if (medium && PAID_AD_MEDIUMS.has(medium)) return true
  const source = (params.utmSource || '').trim().toLowerCase()
  if (source && (source.endsWith('_ads') || source.includes('paid'))) return true
  return false
}

export function encodeCookiePayload(obj: object): string {
  return encodeURIComponent(JSON.stringify(obj))
}

export function decodeCookiePayload<T>(raw: string | null | undefined): T | null {
  if (!raw) return null
  try {
    return JSON.parse(decodeURIComponent(raw)) as T
  } catch {
    try {
      return JSON.parse(raw) as T
    } catch {
      return null
    }
  }
}

export interface ResolveAttributionInput {
  explicitRefCode?: string | null
  firstRef?: RefCookiePayload | null
  lastRef?: RefCookiePayload | null
  utm?: UtmCookiePayload | null
  settings?: Partial<PartnerSettings> | null
  nowMs?: number
}

export interface ResolvedAttributionResult {
  referralCode: string | null
  attributionModelUsed: AttributionModel
  attributionChannel: AttributionChannel
  overriddenByPaidAd: boolean
  utmSource: string | null
  utmMedium: string | null
  utmCampaign: string | null
  landingPath: string | null
}

/**
 * Pure MC/DC Attribution Resolver executed server-side once at registration.
 * Guarantees 0ms middleware (no DB call on landing pages) while honoring live
 * Superadmin toggles (Last-Touch vs First-Touch, Paid Ads Override, Cookie Window).
 */
export function resolveSignupAttribution(input: ResolveAttributionInput): ResolvedAttributionResult {
  const settings: PartnerSettings = {
    attribution_model: input.settings?.attribution_model === 'first_touch' ? 'first_touch' : 'last_touch',
    paid_ads_override: Boolean(input.settings?.paid_ads_override),
    cookie_window_days: Math.max(
      1,
      Math.min(365, parseNonNegativeInt(input.settings?.cookie_window_days, DEFAULT_COOKIE_WINDOW_DAYS))
    ),
    default_min_payout_amount: parseNonNegativeInt(
      input.settings?.default_min_payout_amount,
      DEFAULT_MIN_PAYOUT_AMOUNT
    ),
  }

  const nowMs = typeof input.nowMs === 'number' && Number.isFinite(input.nowMs) ? input.nowMs : Date.now()
  const windowMs = settings.cookie_window_days * MS_PER_DAY
  const utm = input.utm || null
  const utmSource = utm?.source ? String(utm.source).slice(0, 100) : null
  const utmMedium = utm?.medium ? String(utm.medium).slice(0, 100) : null
  const utmCampaign = utm?.campaign ? String(utm.campaign).slice(0, 150) : null

  const isWithinWindow = (ts: number | null | undefined): boolean => {
    if (typeof ts !== 'number' || !Number.isFinite(ts)) return false
    return ts <= nowMs + 60_000 && nowMs - ts <= windowMs
  }

  // 1. Explicit `?ref=direct` or `?ref=none` on register page clears attribution
  if (isExplicitClearRef(input.explicitRefCode)) {
    return {
      referralCode: null,
      attributionModelUsed: settings.attribution_model,
      attributionChannel: 'affiliate_direct',
      overriddenByPaidAd: false,
      utmSource,
      utmMedium,
      utmCampaign,
      landingPath: null,
    }
  }

  // 2. Explicit valid `?ref=CODE` directly on the signup URL always counts as freshest touch
  const explicitValid = normalizeReferralCode(input.explicitRefCode)
  const validFirst =
    input.firstRef && isWithinWindow(input.firstRef.ts)
      ? { ...input.firstRef, code: normalizeReferralCode(input.firstRef.code) }
      : null
  const validLast =
    input.lastRef && isWithinWindow(input.lastRef.ts)
      ? { ...input.lastRef, code: normalizeReferralCode(input.lastRef.code) }
      : null

  const effectiveFirst = validFirst?.code ? validFirst : explicitValid ? { code: explicitValid, ts: nowMs, landingPath: '/register' } : null
  const effectiveLast = explicitValid
    ? { code: explicitValid, ts: nowMs, landingPath: '/register' }
    : validLast?.code
      ? validLast
      : effectiveFirst

  const chosen = settings.attribution_model === 'first_touch' ? effectiveFirst : effectiveLast

  if (!chosen || !chosen.code) {
    return {
      referralCode: null,
      attributionModelUsed: settings.attribution_model,
      attributionChannel: 'affiliate_direct',
      overriddenByPaidAd: false,
      utmSource,
      utmMedium,
      utmCampaign,
      landingPath: null,
    }
  }

  const paidTouchValid = Boolean(utm?.isPaidAd && isWithinWindow(utm.paidTs ?? utm.ts))
  const latestAffiliateTs = effectiveLast?.ts ?? chosen.ts
  const paidCameAfterAffiliate = Boolean(
    paidTouchValid &&
    typeof (utm?.paidTs ?? utm?.ts) === 'number' &&
    (utm?.paidTs ?? utm?.ts ?? 0) > latestAffiliateTs
  )

  // 3. Paid Ads Override Policy (Superadmin Toggle)
  if (settings.paid_ads_override && paidCameAfterAffiliate) {
    return {
      referralCode: null,
      attributionModelUsed: settings.attribution_model,
      attributionChannel: 'affiliate_assisted_by_ad',
      overriddenByPaidAd: true,
      utmSource,
      utmMedium,
      utmCampaign,
      landingPath: chosen.landingPath || null,
    }
  }

  return {
    referralCode: chosen.code,
    attributionModelUsed: settings.attribution_model,
    attributionChannel: paidTouchValid ? 'affiliate_assisted_by_ad' : 'affiliate_direct',
    overriddenByPaidAd: false,
    utmSource,
    utmMedium,
    utmCampaign,
    landingPath: chosen.landingPath || null,
  }
}

/**
 * Pure MC/DC Gate: Can a user activate/register a NEW Partner account?
 * Strictly blocks Pure Staff (`!isOwner && hasStaffAssignment`) even if Staff has role='admin'.
 * Allows: Business Owners (`isOwner === true`), Dual-Role Owners, and Pure Partners / New Signups (`!hasStaffAssignment`).
 */
export function canActivateNewPartnerAccount(input: {
  isOwner: boolean
  hasStaffAssignment: boolean
}): boolean {
  if (input.isOwner) return true
  if (input.hasStaffAssignment) return false
  return true
}

/**
 * Pure MC/DC Gate: Can a user access the `/partner` portal?
 * Covers all 8 account archetypes including the Temporal Edge Case where a Pure Partner
 * is later invited as Staff (they retain access to their existing Partner profile & wallet).
 */
export function canAccessPartnerPortal(input: {
  isOwner: boolean
  hasStaffAssignment: boolean
  hasExistingPartnerProfile?: boolean
}): boolean {
  if (input.hasExistingPartnerProfile) return true
  return canActivateNewPartnerAccount({
    isOwner: input.isOwner,
    hasStaffAssignment: input.hasStaffAssignment,
  })
}

/**
 * Pure MC/DC Gate: Should a Pure Partner (0 businesses + active partner profile)
 * be redirected cleanly from CRM onboarding routes to `/partner` without flashing `<BusinessOnboarding />`?
 */
export function shouldRedirectPurePartnerToPortal(input: {
  businessLoadStatus: string
  businessesCount: number
  hasPartnerProfile: boolean
  isOffline: boolean
  isLoggingOut: boolean
  pathname: string
  allowCreateBusiness?: boolean
}): boolean {
  if (input.allowCreateBusiness) return false
  if (input.pathname === '/partner' || input.pathname.startsWith('/partner/')) return false
  if (input.pathname.startsWith('/platform-admin') || input.pathname.startsWith('/billing')) return false
  return (
    input.businessLoadStatus === 'confirmed_empty' &&
    input.businessesCount === 0 &&
    input.hasPartnerProfile &&
    !input.isOffline &&
    !input.isLoggingOut
  )
}

export function isSelfReferral(input: {
  partnerProfileId?: string | null
  referredUserId?: string | null
  partnerEmail?: string | null
  referredEmail?: string | null
}): boolean {
  if (input.partnerProfileId && input.referredUserId && input.partnerProfileId === input.referredUserId) {
    return true
  }
  const pEmail = (input.partnerEmail || '').trim().toLowerCase()
  const rEmail = (input.referredEmail || '').trim().toLowerCase()
  if (pEmail && rEmail && pEmail === rEmail) {
    return true
  }
  return false
}

export interface CommissionCalculationInput {
  paymentAmount: number
  partner: Pick<
    PartnerRow,
    'status' | 'custom_commission_type' | 'custom_commission_value'
  >
  scheme: PartnerCommissionScheme | null
  isFirstPaymentForReferredUser: boolean
  activePaidReferralsCount: number
  firstPaidAtIso?: string | null
  paidAt: Date
}

export interface CommissionCalculationResult {
  eligible: boolean
  reason?: string
  commissionAmount: number
  schemeId: string | null
  schemeNameSnapshot: string
  rateTypeSnapshot: string
  rateValueSnapshot: number
  holdingDays: number
  availableAtIso: string
}

/**
 * Pure 3-Layer Custom Commission Engine (IDR Integer, Zero Decimals):
 * Layer 1: Per-partner custom override (`custom_commission_type` & `custom_commission_value`)
 * Layer 2: Scheme duration cap (NULL = Lifetime / Selamanya), First-Payment special rate,
 *          or Tiered progression (inclusive `>=` boundary on active paid referrals)
 * Layer 3: Scheme base rate (`percentage` or `fixed`) + immutable snapshot metadata
 */
export function calculatePartnerCommission(input: CommissionCalculationInput): CommissionCalculationResult {
  const safePaymentAmount = Math.max(0, Math.round(Number(input.paymentAmount) || 0))
  const paidAtMs = input.paidAt.getTime()
  const scheme = input.scheme
  const holdingDays = parseNonNegativeInt(scheme?.holding_days, 0)
  const availableAtIso = new Date(paidAtMs + holdingDays * MS_PER_DAY).toISOString()

  if (input.partner.status !== 'active') {
    return {
      eligible: false,
      reason: 'partner_suspended',
      commissionAmount: 0,
      schemeId: scheme?.id || null,
      schemeNameSnapshot: scheme?.name || 'Custom',
      rateTypeSnapshot: 'percentage',
      rateValueSnapshot: 0,
      holdingDays,
      availableAtIso,
    }
  }

  // BVA Invariant: Rp 0 payments (free/comp invoices) NEVER generate commissions (even for fixed schemes)
  if (safePaymentAmount <= 0) {
    return {
      eligible: false,
      reason: 'zero_payment_amount',
      commissionAmount: 0,
      schemeId: scheme?.id || null,
      schemeNameSnapshot: scheme?.name || 'Custom',
      rateTypeSnapshot: scheme?.commission_type || 'percentage',
      rateValueSnapshot: 0,
      holdingDays,
      availableAtIso,
    }
  }

  // Check optional recurring duration cap (NULL = Selamanya / Lifetime!)
  if (
    scheme &&
    scheme.recurring_duration_months !== null &&
    scheme.recurring_duration_months !== undefined &&
    !input.isFirstPaymentForReferredUser &&
    input.firstPaidAtIso
  ) {
    const firstMs = new Date(input.firstPaidAtIso).getTime()
    if (Number.isFinite(firstMs)) {
      const capMs = scheme.recurring_duration_months * 30 * MS_PER_DAY
      if (paidAtMs - firstMs >= capMs) {
        return {
          eligible: false,
          reason: 'recurring_duration_exceeded',
          commissionAmount: 0,
          schemeId: scheme.id,
          schemeNameSnapshot: scheme.name,
          rateTypeSnapshot: scheme.commission_type,
          rateValueSnapshot: 0,
          holdingDays,
          availableAtIso,
        }
      }
    }
  }

  // Layer 1: Per-Partner Custom Override
  if (
    input.partner.custom_commission_type &&
    input.partner.custom_commission_value !== null &&
    input.partner.custom_commission_value !== undefined
  ) {
    const val = parseNonNegativeNumber(input.partner.custom_commission_value, 0)
    const rateType = input.partner.custom_commission_type
    const commissionAmount =
      rateType === 'fixed'
        ? Math.max(0, Math.round(val))
        : Math.max(0, Math.round((safePaymentAmount * Math.min(100, val)) / 100))

    return {
      eligible: commissionAmount > 0,
      reason: commissionAmount > 0 ? undefined : 'zero_calculated_commission',
      commissionAmount,
      schemeId: scheme?.id || null,
      schemeNameSnapshot: scheme ? `${scheme.name} (Override Khusus)` : 'Override Khusus Partner',
      rateTypeSnapshot: rateType,
      rateValueSnapshot: rateType === 'percentage' ? Math.min(100, val) : Math.round(val),
      holdingDays,
      availableAtIso,
    }
  }

  if (!scheme) {
    // Fallback safety: default 10%
    const commissionAmount = Math.round((safePaymentAmount * 10) / 100)
    return {
      eligible: commissionAmount > 0,
      commissionAmount,
      schemeId: null,
      schemeNameSnapshot: 'Standar — 10% Selamanya',
      rateTypeSnapshot: 'percentage',
      rateValueSnapshot: 10,
      holdingDays: 0,
      availableAtIso,
    }
  }

  // Layer 2A: First-Payment Special Rate (optional)
  if (
    input.isFirstPaymentForReferredUser &&
    scheme.first_payment_value !== null &&
    scheme.first_payment_value !== undefined
  ) {
    const firstType: OverrideCommissionType =
      scheme.first_payment_type === 'fixed'
        ? 'fixed'
        : scheme.first_payment_type === 'percentage'
          ? 'percentage'
          : scheme.commission_type === 'fixed'
            ? 'fixed'
            : 'percentage'
    const val = parseNonNegativeNumber(scheme.first_payment_value, 0)
    const commissionAmount =
      firstType === 'fixed'
        ? Math.max(0, Math.round(val))
        : Math.max(0, Math.round((safePaymentAmount * Math.min(100, val)) / 100))

    return {
      eligible: commissionAmount > 0,
      reason: commissionAmount > 0 ? undefined : 'zero_calculated_commission',
      commissionAmount,
      schemeId: scheme.id,
      schemeNameSnapshot: `${scheme.name} (Pembayaran Pertama)`,
      rateTypeSnapshot: firstType,
      rateValueSnapshot: firstType === 'percentage' ? Math.min(100, val) : Math.round(val),
      holdingDays,
      availableAtIso,
    }
  }

  // Layer 2B: Tiered Progression (inclusive `>=` boundary)
  if (scheme.commission_type === 'tiered') {
    const rawTiers = Array.isArray(scheme.tiers_json) ? scheme.tiers_json : []
    const validTiers = rawTiers
      .filter(
        (t): t is CommissionTier =>
          Boolean(t) &&
          Number.isFinite(Number(t.min_active_referrals)) &&
          Number.isFinite(Number(t.rate)) &&
          Number(t.rate) >= 0
      )
      .sort((a, b) => Number(a.min_active_referrals) - Number(b.min_active_referrals))

    let matchedTier: CommissionTier | null = null
    const count = Math.max(0, Math.floor(input.activePaidReferralsCount || 0))
    for (const tier of validTiers) {
      if (count >= Number(tier.min_active_referrals)) {
        matchedTier = tier
      }
    }

    const effectiveRate = matchedTier
      ? Math.min(100, parseNonNegativeNumber(matchedTier.rate, 0))
      : Math.min(100, parseNonNegativeNumber(scheme.commission_value, 10))
    const commissionAmount = Math.max(0, Math.round((safePaymentAmount * effectiveRate) / 100))

    return {
      eligible: commissionAmount > 0,
      reason: commissionAmount > 0 ? undefined : 'zero_calculated_commission',
      commissionAmount,
      schemeId: scheme.id,
      schemeNameSnapshot: matchedTier?.label ? `${scheme.name} (${matchedTier.label})` : scheme.name,
      rateTypeSnapshot: 'tiered_percentage',
      rateValueSnapshot: effectiveRate,
      holdingDays,
      availableAtIso,
    }
  }

  // Layer 3: Base Scheme Rate (`percentage` or `fixed`)
  const baseVal = parseNonNegativeNumber(scheme.commission_value, 0)
  if (scheme.commission_type === 'fixed') {
    const fixedAmt = Math.max(0, Math.round(baseVal))
    return {
      eligible: fixedAmt > 0,
      reason: fixedAmt > 0 ? undefined : 'zero_calculated_commission',
      commissionAmount: fixedAmt,
      schemeId: scheme.id,
      schemeNameSnapshot: scheme.name,
      rateTypeSnapshot: 'fixed',
      rateValueSnapshot: fixedAmt,
      holdingDays,
      availableAtIso,
    }
  }

  const pct = Math.min(100, baseVal)
  const commissionAmount = Math.max(0, Math.round((safePaymentAmount * pct) / 100))
  return {
    eligible: commissionAmount > 0,
    reason: commissionAmount > 0 ? undefined : 'zero_calculated_commission',
    commissionAmount,
    schemeId: scheme.id,
    schemeNameSnapshot: scheme.name,
    rateTypeSnapshot: 'percentage',
    rateValueSnapshot: pct,
    holdingDays,
    availableAtIso,
  }
}

export function isMissingPartnerTablesError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const rec = err as { code?: unknown; message?: unknown }
  const code = String(rec.code || '')
  const msg = String(rec.message || '').toLowerCase()
  return (
    code === '42P01' ||
    code === 'PGRST205' ||
    code === '42883' ||
    msg.includes('does not exist') ||
    msg.includes('could not find the table') ||
    msg.includes('could not find the function')
  )
}
