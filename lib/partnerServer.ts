import type { SupabaseClient } from '@supabase/supabase-js'
import {
  calculatePartnerCommission,
  canActivateNewPartnerAccount,
  decodeCookiePayload,
  DEFAULT_PARTNER_SETTINGS,
  generateReferralCodeCandidate,
  isMissingPartnerTablesError,
  isSelfReferral,
  resolveSignupAttribution,
  type PartnerCommissionScheme,
  type PartnerRow,
  type PartnerSettings,
  type RefCookiePayload,
  type UtmCookiePayload,
} from './partnerHelper'
import { isUuid } from './subscriptionHelper'

export async function getPartnerSettingsServer(supabaseAdmin: SupabaseClient): Promise<PartnerSettings> {
  try {
    const { data, error } = await supabaseAdmin
      .from('partner_settings')
      .select('attribution_model, paid_ads_override, cookie_window_days, default_min_payout_amount')
      .eq('id', 1)
      .maybeSingle()

    if (error || !data) return { ...DEFAULT_PARTNER_SETTINGS }
    return {
      attribution_model: data.attribution_model === 'first_touch' ? 'first_touch' : 'last_touch',
      paid_ads_override: Boolean(data.paid_ads_override),
      cookie_window_days: Number(data.cookie_window_days) || DEFAULT_PARTNER_SETTINGS.cookie_window_days,
      default_min_payout_amount: Number(data.default_min_payout_amount) || DEFAULT_PARTNER_SETTINGS.default_min_payout_amount,
    }
  } catch {
    return { ...DEFAULT_PARTNER_SETTINGS }
  }
}

export async function checkUserPartnerEligibilityServer(
  userId: string,
  supabaseAdmin: SupabaseClient
): Promise<{
  isOwner: boolean
  hasStaffAssignment: boolean
  existingPartner: PartnerRow | null
  migrationPending: boolean
}> {
  if (!isUuid(userId)) {
    return { isOwner: false, hasStaffAssignment: false, existingPartner: null, migrationPending: false }
  }

  const [ownedRes, staffRes, partnerRes] = await Promise.all([
    supabaseAdmin.from('businesses').select('id').eq('owner_id', userId).limit(1),
    supabaseAdmin.from('business_staff').select('id').eq('profile_id', userId).limit(1),
    supabaseAdmin
      .from('partners')
      .select('*, partner_commission_schemes (*)')
      .eq('profile_id', userId)
      .maybeSingle(),
  ])

  const isOwner = Boolean(ownedRes.data && ownedRes.data.length > 0)
  const hasStaffAssignment = Boolean(staffRes.data && staffRes.data.length > 0)

  if (partnerRes.error && isMissingPartnerTablesError(partnerRes.error)) {
    return { isOwner, hasStaffAssignment, existingPartner: null, migrationPending: true }
  }

  return {
    isOwner,
    hasStaffAssignment,
    existingPartner: (partnerRes.data as PartnerRow) || null,
    migrationPending: false,
  }
}

/**
 * Auto-approves & activates a Partner account for an eligible user (Owner or Pure Partner).
 * Strictly rejects Pure Staff (`!isOwner && hasStaffAssignment`) with `forbidden: true`.
 */
export async function activatePartnerAccountServer(params: {
  userId: string
  fullName?: string | null
  email?: string | null
  supabaseAdmin: SupabaseClient
}): Promise<{
  partner: PartnerRow | null
  created: boolean
  forbidden?: boolean
  migrationPending?: boolean
  error?: string
}> {
  const { userId, fullName, email, supabaseAdmin } = params
  if (!isUuid(userId)) return { partner: null, created: false, error: 'User ID tidak valid.' }

  const eligibility = await checkUserPartnerEligibilityServer(userId, supabaseAdmin)
  if (eligibility.migrationPending) {
    return { partner: null, created: false, migrationPending: true }
  }

  if (eligibility.existingPartner) {
    return { partner: eligibility.existingPartner, created: false }
  }

  if (
    !canActivateNewPartnerAccount({
      isOwner: eligibility.isOwner,
      hasStaffAssignment: eligibility.hasStaffAssignment,
    })
  ) {
    return {
      partner: null,
      created: false,
      forbidden: true,
      error: 'Akun staf tidak dapat mendaftar atau mengaktifkan Program Partner/Affiliate. Fitur ini khusus untuk Pemilik Bisnis atau Partner Mandiri.',
    }
  }

  // Resolve default active commission scheme
  let { data: defaultScheme } = await supabaseAdmin
    .from('partner_commission_schemes')
    .select('id')
    .eq('is_default', true)
    .eq('is_active', true)
    .maybeSingle()

  if (!defaultScheme) {
    const { data: firstActive } = await supabaseAdmin
      .from('partner_commission_schemes')
      .select('id')
      .eq('is_active', true)
      .order('created_at', { ascending: true })
      .limit(1)
      .maybeSingle()
    defaultScheme = firstActive
  }

  // Collision-resistant referral code generation (up to 5 attempts)
  for (let attempt = 0; attempt < 5; attempt++) {
    const candidate = generateReferralCodeCandidate(fullName, email, attempt)
    const { data: inserted, error: insertErr } = await supabaseAdmin
      .from('partners')
      .insert({
        profile_id: userId,
        referral_code: candidate,
        status: 'active',
        scheme_id: isUuid(defaultScheme?.id) ? defaultScheme.id : null,
        wallet_balance: 0,
      })
      .select('*, partner_commission_schemes (*)')
      .single()

    if (!insertErr && inserted) {
      return { partner: inserted as PartnerRow, created: true }
    }

    // If profile_id already exists (concurrent click race), re-read cleanly
    if (insertErr?.code === '23505') {
      const { data: existing } = await supabaseAdmin
        .from('partners')
        .select('*, partner_commission_schemes (*)')
        .eq('profile_id', userId)
        .maybeSingle()
      if (existing) {
        return { partner: existing as PartnerRow, created: false }
      }
      // Otherwise collision was on referral_code — retry with new suffix
      continue
    }

    if (isMissingPartnerTablesError(insertErr)) {
      return { partner: null, created: false, migrationPending: true }
    }

    return { partner: null, created: false, error: insertErr?.message || 'Gagal mengaktifkan akun partner.' }
  }

  return { partner: null, created: false, error: 'Gagal menghasilkan kode referral unik. Silakan coba lagi.' }
}

/**
 * Permanently locks a referred signup into `partner_referrals` (1 user = max 1 partner).
 * Non-throwing & safe if Tahap 2 tables are not yet migrated.
 */
export async function lockSignupReferralAttributionServer(params: {
  referredUserId: string
  referredEmail?: string | null
  explicitRefCode?: string | null
  firstRefCookieRaw?: string | null
  lastRefCookieRaw?: string | null
  utmCookieRaw?: string | null
  supabaseAdmin: SupabaseClient
}): Promise<{ locked: boolean; partnerId?: string; reason?: string }> {
  try {
    const { referredUserId, referredEmail, explicitRefCode, firstRefCookieRaw, lastRefCookieRaw, utmCookieRaw, supabaseAdmin } = params
    if (!isUuid(referredUserId)) return { locked: false, reason: 'invalid_user_id' }

    const settings = await getPartnerSettingsServer(supabaseAdmin)
    const firstRef = decodeCookiePayload<RefCookiePayload>(firstRefCookieRaw)
    const lastRef = decodeCookiePayload<RefCookiePayload>(lastRefCookieRaw)
    const utm = decodeCookiePayload<UtmCookiePayload>(utmCookieRaw)

    const resolved = resolveSignupAttribution({
      explicitRefCode,
      firstRef,
      lastRef,
      utm,
      settings,
    })

    if (!resolved.referralCode) {
      return { locked: false, reason: resolved.overriddenByPaidAd ? 'overridden_by_paid_ad' : 'no_ref' }
    }

    const { data: partner, error: partnerErr } = await supabaseAdmin
      .from('partners')
      .select('id, profile_id, referral_code, status')
      .eq('referral_code', resolved.referralCode)
      .maybeSingle()

    if (partnerErr) {
      if (isMissingPartnerTablesError(partnerErr)) return { locked: false, reason: 'migration_pending' }
      return { locked: false, reason: 'partner_lookup_error' }
    }

    if (!partner || partner.status !== 'active') {
      return { locked: false, reason: 'partner_not_found_or_inactive' }
    }

    // Fetch partner email for double self-referral check
    const { data: partnerProfile } = await supabaseAdmin
      .from('profiles')
      .select('email')
      .eq('id', partner.profile_id)
      .maybeSingle()

    if (
      isSelfReferral({
        partnerProfileId: partner.profile_id,
        referredUserId,
        partnerEmail: partnerProfile?.email,
        referredEmail,
      })
    ) {
      return { locked: false, reason: 'self_referral_blocked' }
    }

    const { error: insertErr } = await supabaseAdmin
      .from('partner_referrals')
      .upsert(
        {
          partner_id: partner.id,
          referred_user_id: referredUserId,
          referral_code_used: partner.referral_code,
          attribution_model_used: resolved.attributionModelUsed,
          attribution_channel: resolved.attributionChannel,
          utm_source: resolved.utmSource,
          utm_medium: resolved.utmMedium,
          utm_campaign: resolved.utmCampaign,
          landing_path: resolved.landingPath,
        },
        { onConflict: 'referred_user_id', ignoreDuplicates: true }
      )

    if (insertErr) {
      if (isMissingPartnerTablesError(insertErr)) return { locked: false, reason: 'migration_pending' }
      console.warn('[partnerServer] lockSignupReferralAttribution warning:', insertErr.message)
      return { locked: false, reason: 'insert_error' }
    }

    return { locked: true, partnerId: partner.id }
  } catch (err) {
    console.warn('[partnerServer] lockSignupReferralAttribution unexpected error:', err)
    return { locked: false, reason: 'unexpected_error' }
  }
}

/**
 * Stage 1 -> Stage 2 Hook (POST /api/platform/subscription-payments):
 * Automatically calculates & creates an idempotent partner commission on a paid
 * subscription payment, and immediately credits `partner_wallet_ledger` when `holding_days === 0`.
 * 100% non-fatal if Tahap 2 tables are not yet deployed.
 */
export async function recordPartnerCommissionForPaymentServer(params: {
  paymentId: string
  paidUserId: string
  paymentAmount: number
  paidAt: Date
  supabaseAdmin: SupabaseClient
}): Promise<{
  created: boolean
  commissionId?: string
  commissionAmount?: number
  walletCredited?: boolean
  reason?: string
}> {
  try {
    const { paymentId, paidUserId, paymentAmount, paidAt, supabaseAdmin } = params
    if (!isUuid(paymentId) || !isUuid(paidUserId)) {
      return { created: false, reason: 'invalid_ids' }
    }

    // 1. Check if paying user is attributed to a Partner
    const { data: referral, error: refErr } = await supabaseAdmin
      .from('partner_referrals')
      .select('id, partner_id, referred_user_id, first_paid_at')
      .eq('referred_user_id', paidUserId)
      .maybeSingle()

    if (refErr) {
      if (isMissingPartnerTablesError(refErr)) return { created: false, reason: 'migration_pending' }
      console.warn('[partnerServer] referral lookup error:', refErr.message)
      return { created: false, reason: 'referral_lookup_error' }
    }

    if (!referral) {
      return { created: false, reason: 'no_referral' }
    }

    // 2. Load partner + scheme + emails + tiered referral count + prior payment count in parallel
    const [partnerRes, paidProfileRes, priorCommRes, paidReferralsRes] = await Promise.all([
      supabaseAdmin
        .from('partners')
        .select('*, partner_commission_schemes (*)')
        .eq('id', referral.partner_id)
        .maybeSingle(),
      supabaseAdmin
        .from('profiles')
        .select('email')
        .eq('id', paidUserId)
        .maybeSingle(),
      supabaseAdmin
        .from('partner_commissions')
        .select('id, created_at')
        .eq('partner_id', referral.partner_id)
        .eq('referred_user_id', paidUserId)
        .neq('status', 'voided')
        .order('created_at', { ascending: true }),
      supabaseAdmin
        .from('partner_referrals')
        .select('id', { count: 'exact', head: true })
        .eq('partner_id', referral.partner_id)
        .not('first_paid_at', 'is', null),
    ])

    const partner = partnerRes.data as PartnerRow | null
    if (!partner) return { created: false, reason: 'partner_not_found' }

    const { data: partnerProfile } = await supabaseAdmin
      .from('profiles')
      .select('email')
      .eq('id', partner.profile_id)
      .maybeSingle()

    if (
      isSelfReferral({
        partnerProfileId: partner.profile_id,
        referredUserId: paidUserId,
        partnerEmail: partnerProfile?.email,
        referredEmail: paidProfileRes.data?.email,
      })
    ) {
      return { created: false, reason: 'self_referral_blocked' }
    }

    const priorComms = priorCommRes.data || []
    const isFirstPaymentForReferredUser = priorComms.length === 0 && !referral.first_paid_at
    const currentPaidReferralsCount = Number(paidReferralsRes.count) || 0
    const effectiveActiveReferrals = isFirstPaymentForReferredUser
      ? currentPaidReferralsCount + 1
      : currentPaidReferralsCount

    const scheme = (partner.partner_commission_schemes || null) as PartnerCommissionScheme | null
    const calc = calculatePartnerCommission({
      paymentAmount,
      partner,
      scheme,
      isFirstPaymentForReferredUser,
      activePaidReferralsCount: effectiveActiveReferrals,
      firstPaidAtIso: referral.first_paid_at || priorComms[0]?.created_at || null,
      paidAt,
    })

    if (!calc.eligible || calc.commissionAmount <= 0) {
      return { created: false, reason: calc.reason || 'not_eligible' }
    }

    // 3. Idempotent insert into `partner_commissions` (UNIQUE subscription_payment_id)
    const { data: insertedComm, error: commErr } = await supabaseAdmin
      .from('partner_commissions')
      .insert({
        partner_id: partner.id,
        referral_id: referral.id,
        referred_user_id: paidUserId,
        subscription_payment_id: paymentId,
        payment_amount: Math.max(0, Math.round(paymentAmount)),
        commission_amount: calc.commissionAmount,
        scheme_id: isUuid(calc.schemeId) ? calc.schemeId : null,
        scheme_name_snapshot: calc.schemeNameSnapshot,
        rate_type_snapshot: calc.rateTypeSnapshot,
        rate_value_snapshot: calc.rateValueSnapshot,
        holding_days: calc.holdingDays,
        available_at: calc.availableAtIso,
        status: 'pending',
      })
      .select('id, status, commission_amount')
      .single()

    if (commErr) {
      if (commErr.code === '23505') {
        return { created: false, reason: 'idempotent_duplicate' }
      }
      if (isMissingPartnerTablesError(commErr)) {
        return { created: false, reason: 'migration_pending' }
      }
      console.warn('[partnerServer] partner_commissions insert error:', commErr.message)
      return { created: false, reason: 'insert_error' }
    }

    // 4. Stamp `first_paid_at` on referral if this is their first conversion
    if (!referral.first_paid_at) {
      await supabaseAdmin
        .from('partner_referrals')
        .update({ first_paid_at: paidAt.toISOString() })
        .eq('id', referral.id)
        .is('first_paid_at', null)
    }

    // 5. If holding_days === 0 (or available_at <= now), immediately mature & credit Wallet Ledger via ACID RPC!
    let walletCredited = false
    if (calc.holdingDays === 0 || new Date(calc.availableAtIso).getTime() <= Date.now()) {
      const { error: matureErr } = await supabaseAdmin.rpc('mature_partner_commissions_v1', {
        p_partner_id: partner.id,
      })
      if (!matureErr) {
        walletCredited = true
      } else {
        console.warn('[partnerServer] immediate mature_partner_commissions_v1 warning:', matureErr.message)
      }
    }

    return {
      created: true,
      commissionId: insertedComm.id,
      commissionAmount: calc.commissionAmount,
      walletCredited,
    }
  } catch (err) {
    console.warn('[partnerServer] recordPartnerCommissionForPayment unexpected error:', err)
    return { created: false, reason: 'unexpected_error' }
  }
}

/**
 * Stage 1 -> Stage 2 Hook (PATCH /api/platform/subscription-payments):
 * Append-only clawback when a subscription payment is voided or refunded.
 * - If commission is still `pending` (in holding): marks `voided` (never entered wallet).
 * - If commission is already `credited` in wallet: marks `voided` AND posts an atomic
 *   negative `clawback` entry to `partner_wallet_ledger` (supporting carry-forward deduction!).
 */
export async function handleSubscriptionPaymentClawbackServer(params: {
  paymentId: string
  nextPaymentStatus: 'voided' | 'refunded'
  reason?: string | null
  actorId?: string | null
  supabaseAdmin: SupabaseClient
}): Promise<{
  clawedBack: boolean
  walletDebited: boolean
  commissionAmount?: number
  newWalletBalance?: number | null
}> {
  try {
    const { paymentId, nextPaymentStatus, reason, actorId, supabaseAdmin } = params
    if (!isUuid(paymentId)) return { clawedBack: false, walletDebited: false }

    const { data: comm, error: findErr } = await supabaseAdmin
      .from('partner_commissions')
      .select('id, partner_id, commission_amount, status, scheme_name_snapshot')
      .eq('subscription_payment_id', paymentId)
      .maybeSingle()

    if (findErr) {
      if (isMissingPartnerTablesError(findErr)) return { clawedBack: false, walletDebited: false }
      return { clawedBack: false, walletDebited: false }
    }

    if (!comm || comm.status === 'voided') {
      return { clawedBack: false, walletDebited: false }
    }

    const voidReason =
      reason ||
      (nextPaymentStatus === 'refunded'
        ? 'Pembayaran langganan di-refund (otomatis clawback)'
        : 'Pembayaran langganan dibatalkan / void (otomatis clawback)')

    const wasCredited = comm.status === 'credited'

    const { error: updErr } = await supabaseAdmin
      .from('partner_commissions')
      .update({
        status: 'voided',
        voided_at: new Date().toISOString(),
        void_reason: voidReason,
      })
      .eq('id', comm.id)

    if (updErr) {
      console.warn('[partnerServer] clawback commission update warning:', updErr.message)
      return { clawedBack: false, walletDebited: false }
    }

    const commAmount = Math.max(0, Math.round(Number(comm.commission_amount) || 0))
    if (wasCredited && commAmount > 0) {
      const { data: rpcRes, error: rpcErr } = await supabaseAdmin.rpc('post_partner_wallet_entry_v1', {
        p_partner_id: comm.partner_id,
        p_entry_type: 'clawback',
        p_amount: -commAmount,
        p_reference_type: 'commission',
        p_reference_id: comm.id,
        p_description: `Clawback komisi (${comm.scheme_name_snapshot || 'Partner'}) — ${voidReason}`,
        p_actor_id: isUuid(actorId) ? actorId : null,
      })

      if (rpcErr) {
        console.warn('[partnerServer] clawback wallet RPC warning:', rpcErr.message)
        return { clawedBack: true, walletDebited: false, commissionAmount: commAmount }
      }

      const bal = rpcRes && typeof rpcRes === 'object' && 'balance_after' in rpcRes
        ? Number((rpcRes as { balance_after?: unknown }).balance_after)
        : null

      return {
        clawedBack: true,
        walletDebited: true,
        commissionAmount: commAmount,
        newWalletBalance: Number.isFinite(bal) ? bal : null,
      }
    }

    return { clawedBack: true, walletDebited: false, commissionAmount: commAmount }
  } catch (err) {
    console.warn('[partnerServer] handleSubscriptionPaymentClawback unexpected error:', err)
    return { clawedBack: false, walletDebited: false }
  }
}
