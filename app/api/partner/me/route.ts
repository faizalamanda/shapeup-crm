import { NextResponse } from 'next/server'
import { getApiContext } from '@/lib/apiContext'
import {
  canAccessPartnerPortal,
  DEFAULT_MIN_PAYOUT_AMOUNT,
  maskEmailForPartner,
  validateCustomReferralCode,
  type PartnerCommissionScheme,
  type PartnerRow,
} from '@/lib/partnerHelper'
import {
  activatePartnerAccountServer,
  checkUserPartnerEligibilityServer,
  getPartnerSettingsServer,
} from '@/lib/partnerServer'
import { evaluateSubscriptionState, type UserSubscriptionRow } from '@/lib/subscriptionHelper'

export const preferredRegion = 'sin1'

interface ReferralRow {
  id: string
  partner_id: string
  referred_user_id: string
  referral_code_used: string
  attribution_model_used: string
  attribution_channel: string
  first_paid_at: string | null
  created_at: string
}

interface CommissionRow {
  id: string
  partner_id: string
  referred_user_id: string
  subscription_payment_id: string
  payment_amount: number | string
  commission_amount: number | string
  scheme_name_snapshot: string
  rate_type_snapshot: string
  rate_value_snapshot: number | string
  holding_days: number
  available_at: string
  status: 'pending' | 'credited' | 'voided'
  credited_at: string | null
  voided_at: string | null
  void_reason: string | null
  created_at: string
}

interface PayoutRow {
  id: string
  partner_id: string
  amount: number | string
  status: 'requested' | 'paid' | 'rejected'
  bank_name_snapshot: string
  bank_account_number_snapshot: string
  bank_account_holder_snapshot: string
  partner_notes: string | null
  admin_notes: string | null
  transfer_reference: string | null
  requested_at: string
  processed_at: string | null
}

interface WalletEntryRow {
  id: string
  partner_id: string
  entry_type: string
  amount: number | string
  balance_after: number | string
  reference_type: string
  reference_id: string | null
  description: string
  created_at: string
}

interface ProfileLite {
  id: string
  full_name?: string | null
  email?: string | null
}

export async function GET(req: Request) {
  try {
    const ctx = await getApiContext({ requireBusiness: false, req })
    if (ctx.error) return ctx.error

    const { user, supabaseAdmin } = ctx
    const eligibility = await checkUserPartnerEligibilityServer(user.id, supabaseAdmin)

    if (eligibility.migrationPending) {
      return NextResponse.json({
        migrationPending: true,
        activated: false,
        isOwner: eligibility.isOwner,
        hasStaffAssignment: eligibility.hasStaffAssignment,
      })
    }

    const allowed = canAccessPartnerPortal({
      isOwner: eligibility.isOwner,
      hasStaffAssignment: eligibility.hasStaffAssignment,
      hasExistingPartnerProfile: Boolean(eligibility.existingPartner),
    })

    if (!allowed) {
      return NextResponse.json(
        {
          error: 'Akses ditolak: Akun staf tidak dapat mengakses Program Partner/Affiliate. Program ini khusus untuk Pemilik Bisnis atau Partner Mandiri.',
          code: 'STAFF_FORBIDDEN',
        },
        { status: 403 }
      )
    }

    const settings = await getPartnerSettingsServer(supabaseAdmin)

    // Not activated yet -> show 1-click instant activation screen on /partner
    if (!eligibility.existingPartner) {
      const { data: defaultScheme } = await supabaseAdmin
        .from('partner_commission_schemes')
        .select('*')
        .eq('is_default', true)
        .eq('is_active', true)
        .maybeSingle()

      return NextResponse.json({
        activated: false,
        canActivate: true,
        isOwner: eligibility.isOwner,
        hasStaffAssignment: eligibility.hasStaffAssignment,
        settings,
        defaultScheme: defaultScheme || null,
      })
    }

    const partnerId = eligibility.existingPartner.id

    // Mature any due holding commissions atomically before reading wallet balance
    try {
      await supabaseAdmin.rpc('mature_partner_commissions_v1', { p_partner_id: partnerId })
    } catch {
      // Non-blocking fallback
    }

    const [partnerRes, referralsRes, commissionsRes, payoutsRes, ledgerRes] = await Promise.all([
      supabaseAdmin
        .from('partners')
        .select('*, partner_commission_schemes (*)')
        .eq('id', partnerId)
        .single(),
      supabaseAdmin
        .from('partner_referrals')
        .select('id, partner_id, referred_user_id, referral_code_used, attribution_model_used, attribution_channel, first_paid_at, created_at')
        .eq('partner_id', partnerId)
        .order('created_at', { ascending: false })
        .limit(500),
      supabaseAdmin
        .from('partner_commissions')
        .select('id, partner_id, referred_user_id, subscription_payment_id, payment_amount, commission_amount, scheme_name_snapshot, rate_type_snapshot, rate_value_snapshot, holding_days, available_at, status, credited_at, voided_at, void_reason, created_at')
        .eq('partner_id', partnerId)
        .order('created_at', { ascending: false })
        .limit(500),
      supabaseAdmin
        .from('partner_payouts')
        .select('id, partner_id, amount, status, bank_name_snapshot, bank_account_number_snapshot, bank_account_holder_snapshot, partner_notes, admin_notes, transfer_reference, requested_at, processed_at')
        .eq('partner_id', partnerId)
        .order('requested_at', { ascending: false })
        .limit(200),
      supabaseAdmin
        .from('partner_wallet_ledger')
        .select('id, partner_id, entry_type, amount, balance_after, reference_type, reference_id, description, created_at')
        .eq('partner_id', partnerId)
        .order('created_at', { ascending: false })
        .order('id', { ascending: false })
        .limit(300),
    ])

    const partner = (partnerRes.data || eligibility.existingPartner) as PartnerRow
    const referrals = (referralsRes.data || []) as ReferralRow[]
    const commissions = (commissionsRes.data || []) as CommissionRow[]
    const payouts = (payoutsRes.data || []) as PayoutRow[]
    const walletLedger = (ledgerRes.data || []) as WalletEntryRow[]

    // Enrich referrals with ONLY masked customer profile & Stage 1 subscription status (ZERO tenant GMV/order exposure!)
    const referredUserIds = Array.from(new Set([
      ...referrals.map((r) => r.referred_user_id),
      ...commissions.map((c) => c.referred_user_id),
    ].filter(Boolean)))

    const profileMap = new Map<string, ProfileLite>()
    const subMap = new Map<string, ReturnType<typeof evaluateSubscriptionState>>()

    if (referredUserIds.length > 0) {
      const [profsRes, subsRes] = await Promise.all([
        supabaseAdmin.from('profiles').select('*').in('id', referredUserIds),
        supabaseAdmin
          .from('user_subscriptions')
          .select('*, subscription_plans (*)')
          .in('user_id', referredUserIds),
      ])

      ;((profsRes.data || []) as ProfileLite[]).forEach((p) => profileMap.set(p.id, p))
      ;((subsRes.data || []) as UserSubscriptionRow[]).forEach((s) => {
        subMap.set(s.user_id, evaluateSubscriptionState(s))
      })
    }

    // Aggregate per-referral total commissions earned
    const earnedByReferredUser = new Map<string, number>()
    let pendingHoldingBalance = 0
    let totalEarnedNet = 0

    commissions.forEach((c) => {
      const amt = Math.max(0, Math.round(Number(c.commission_amount) || 0))
      if (c.status === 'pending') {
        pendingHoldingBalance += amt
        totalEarnedNet += amt
        earnedByReferredUser.set(c.referred_user_id, (earnedByReferredUser.get(c.referred_user_id) || 0) + amt)
      } else if (c.status === 'credited') {
        totalEarnedNet += amt
        earnedByReferredUser.set(c.referred_user_id, (earnedByReferredUser.get(c.referred_user_id) || 0) + amt)
      }
    })

    let requestedPayoutBalance = 0
    let totalPaidOut = 0
    payouts.forEach((p) => {
      const amt = Math.max(0, Math.round(Number(p.amount) || 0))
      if (p.status === 'requested') requestedPayoutBalance += amt
      else if (p.status === 'paid') totalPaidOut += amt
    })

    const activePaidReferrals = referrals.filter((r) => Boolean(r.first_paid_at)).length
    const scheme = (partner.partner_commission_schemes || null) as PartnerCommissionScheme | null
    const effectiveMinPayout =
      partner.custom_min_payout_amount ??
      scheme?.min_payout_amount ??
      settings.default_min_payout_amount ??
      DEFAULT_MIN_PAYOUT_AMOUNT

    const maskedReferrals = referrals.map((r) => {
      const prof = profileMap.get(r.referred_user_id)
      const sub = subMap.get(r.referred_user_id)
      return {
        id: r.id,
        referredName: prof?.full_name || 'Pengguna ShapeUp',
        referredEmailMasked: maskEmailForPartner(prof?.email),
        registeredAt: r.created_at,
        firstPaidAt: r.first_paid_at,
        subscriptionStatus: sub?.hasRecord ? sub.effectiveStatus : 'no_business',
        planName: sub?.hasRecord ? sub.planName : 'Belum Aktif',
        totalCommissionEarned: earnedByReferredUser.get(r.referred_user_id) || 0,
      }
    })

    const enrichedCommissions = commissions.map((c) => {
      const prof = profileMap.get(c.referred_user_id)
      return {
        id: c.id,
        referredName: prof?.full_name || 'Pengguna ShapeUp',
        referredEmailMasked: maskEmailForPartner(prof?.email),
        paymentAmount: Math.round(Number(c.payment_amount) || 0),
        commissionAmount: Math.round(Number(c.commission_amount) || 0),
        schemeName: c.scheme_name_snapshot,
        rateType: c.rate_type_snapshot,
        rateValue: Number(c.rate_value_snapshot) || 0,
        holdingDays: c.holding_days,
        availableAt: c.available_at,
        status: c.status,
        creditedAt: c.credited_at,
        voidedAt: c.voided_at,
        voidReason: c.void_reason,
        createdAt: c.created_at,
      }
    })

    return NextResponse.json({
      activated: true,
      isOwner: eligibility.isOwner,
      hasStaffAssignment: eligibility.hasStaffAssignment,
      partner: {
        ...partner,
        wallet_balance: Math.round(Number(partner.wallet_balance) || 0),
      },
      scheme,
      settings,
      summary: {
        walletBalance: Math.round(Number(partner.wallet_balance) || 0),
        pendingHoldingBalance,
        requestedPayoutBalance,
        totalPaidOut,
        totalEarnedNet,
        totalReferrals: referrals.length,
        activePaidReferrals,
        effectiveMinPayout: Math.round(Number(effectiveMinPayout) || DEFAULT_MIN_PAYOUT_AMOUNT),
      },
      referrals: maskedReferrals,
      commissions: enrichedCommissions,
      payouts: payouts.map((p) => ({
        ...p,
        amount: Math.round(Number(p.amount) || 0),
      })),
      walletLedger: walletLedger.map((w) => ({
        ...w,
        amount: Math.round(Number(w.amount) || 0),
        balance_after: Math.round(Number(w.balance_after) || 0),
      })),
      serverTime: new Date().toISOString(),
    })
  } catch (err: unknown) {
    console.error('[GET /api/partner/me] Error:', err)
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Gagal memuat Portal Partner.' },
      { status: 500 }
    )
  }
}

export async function POST(req: Request) {
  try {
    const ctx = await getApiContext({ requireBusiness: false, req })
    if (ctx.error) return ctx.error

    const { user, supabaseAdmin } = ctx
    const { data: profile } = await supabaseAdmin
      .from('profiles')
      .select('full_name, email')
      .eq('id', user.id)
      .maybeSingle()

    const result = await activatePartnerAccountServer({
      userId: user.id,
      fullName: profile?.full_name || null,
      email: user.email || profile?.email || null,
      supabaseAdmin,
    })

    if (result.migrationPending) {
      return NextResponse.json(
        { error: 'Tabel modul Partner belum dimigrasi di database.' },
        { status: 503 }
      )
    }

    if (result.forbidden) {
      return NextResponse.json(
        { error: result.error || 'Akun staf tidak dapat mengaktifkan Program Partner.' },
        { status: 403 }
      )
    }

    if (!result.partner) {
      return NextResponse.json(
        { error: result.error || 'Gagal mengaktifkan akun partner.' },
        { status: 400 }
      )
    }

    return NextResponse.json(
      { success: true, created: result.created, partner: result.partner },
      { status: result.created ? 201 : 200 }
    )
  } catch (err: unknown) {
    console.error('[POST /api/partner/me] Error:', err)
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Gagal mengaktifkan akun partner.' },
      { status: 500 }
    )
  }
}

export async function PATCH(req: Request) {
  try {
    const ctx = await getApiContext({ requireBusiness: false, req })
    if (ctx.error) return ctx.error

    const { user, supabaseAdmin } = ctx
    const body = await req.json().catch(() => null)
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'Payload tidak valid.' }, { status: 400 })
    }

    const { data: partner } = await supabaseAdmin
      .from('partners')
      .select('id, referral_code, status')
      .eq('profile_id', user.id)
      .maybeSingle()

    if (!partner) {
      return NextResponse.json({ error: 'Akun partner belum aktif.' }, { status: 404 })
    }

    const updatePayload: Record<string, unknown> = {
      updated_at: new Date().toISOString(),
    }

    if (typeof body.referral_code === 'string' && body.referral_code.trim()) {
      const check = validateCustomReferralCode(body.referral_code)
      if (!check.valid || !check.code) {
        return NextResponse.json({ error: check.error || 'Kode referral tidak valid.' }, { status: 400 })
      }
      updatePayload.referral_code = check.code
    }

    if (body.bank_name !== undefined) {
      updatePayload.bank_name = typeof body.bank_name === 'string' ? body.bank_name.trim().slice(0, 80) || null : null
    }
    if (body.bank_account_number !== undefined) {
      updatePayload.bank_account_number =
        typeof body.bank_account_number === 'string'
          ? body.bank_account_number.replace(/[^0-9A-Za-z -]/g, '').trim().slice(0, 50) || null
          : null
    }
    if (body.bank_account_holder !== undefined) {
      updatePayload.bank_account_holder =
        typeof body.bank_account_holder === 'string' ? body.bank_account_holder.trim().slice(0, 120) || null : null
    }
    if (body.phone !== undefined) {
      updatePayload.phone = typeof body.phone === 'string' ? body.phone.trim().slice(0, 30) || null : null
    }

    const { data: updated, error: updErr } = await supabaseAdmin
      .from('partners')
      .update(updatePayload)
      .eq('id', partner.id)
      .select('*, partner_commission_schemes (*)')
      .single()

    if (updErr) {
      if (updErr.code === '23505') {
        return NextResponse.json(
          { error: 'Kode referral tersebut sudah digunakan partner lain. Silakan pilih kode unik lain.' },
          { status: 409 }
        )
      }
      return NextResponse.json({ error: updErr.message }, { status: 400 })
    }

    return NextResponse.json({ success: true, partner: updated })
  } catch (err: unknown) {
    console.error('[PATCH /api/partner/me] Error:', err)
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Gagal memperbarui pengaturan partner.' },
      { status: 500 }
    )
  }
}
