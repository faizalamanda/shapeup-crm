import { NextResponse } from 'next/server'
import { getApiContext } from '@/lib/apiContext'
import { isPlatformSuperadmin } from '@/lib/platformAuth'
import { fetchAllSupabaseRows } from '@/lib/chunkedQueryHelper'
import {
  isMissingPartnerTablesError,
  parseNonNegativeInt,
  parseNonNegativeNumber,
  validateCustomReferralCode,
  type PartnerRow,
} from '@/lib/partnerHelper'
import { isUuid } from '@/lib/subscriptionHelper'

async function verifySuperadmin(req: Request) {
  const ctx = await getApiContext({ requireBusiness: false, req })
  if (ctx.error) return { error: ctx.error }

  const { user, supabaseAdmin } = ctx
  const { data: profile } = await supabaseAdmin
    .from('profiles')
    .select('email')
    .eq('id', user.id)
    .maybeSingle()

  const email = user.email || profile?.email
  if (!isPlatformSuperadmin(email)) {
    return {
      error: NextResponse.json(
        { error: 'Akses ditolak: Hanya Platform Superadmin yang dapat mengelola anggota partner.' },
        { status: 403 }
      ),
    }
  }
  return { user, supabaseAdmin }
}

interface ProfileLite {
  id: string
  full_name?: string | null
  email?: string | null
}

interface ReferralLite {
  id: string
  partner_id: string
  referred_user_id: string
  referral_code_used: string
  attribution_model_used: string
  attribution_channel: string
  utm_source: string | null
  utm_medium: string | null
  utm_campaign: string | null
  first_paid_at: string | null
  created_at: string
}

interface CommissionLite {
  id: string
  partner_id: string
  commission_amount: number | string
  status: 'pending' | 'credited' | 'voided'
}

interface PayoutLite {
  id: string
  partner_id: string
  amount: number | string
  status: 'requested' | 'paid' | 'rejected'
}

interface WalletAuditRow {
  partner_id: string
  cached_balance: number | string
  ledger_balance: number | string
  discrepancy: number | string
}

export async function GET(req: Request) {
  try {
    const auth = await verifySuperadmin(req)
    if ('error' in auth) return auth.error
    const { supabaseAdmin } = auth

    const { error: probeErr } = await supabaseAdmin.from('partners').select('id').limit(1)
    if (probeErr) {
      if (isMissingPartnerTablesError(probeErr)) {
        return NextResponse.json({
          migrationPending: true,
          summary: {
            totalPartners: 0,
            activePartners: 0,
            totalReferrals: 0,
            paidReferrals: 0,
            totalWalletLiability: 0,
            totalPendingHolding: 0,
            totalPaidOut: 0,
            walletDiscrepancyCount: 0,
          },
          partners: [],
          recentReferrals: [],
        })
      }
      throw probeErr
    }

    const [partners, referrals, commissions, payouts, auditRows] = await Promise.all([
      fetchAllSupabaseRows<PartnerRow>((from, to) =>
        supabaseAdmin
          .from('partners')
          .select('*, partner_commission_schemes (*)')
          .order('created_at', { ascending: false })
          .order('id', { ascending: true })
          .range(from, to)
      ),
      fetchAllSupabaseRows<ReferralLite>((from, to) =>
        supabaseAdmin
          .from('partner_referrals')
          .select('id, partner_id, referred_user_id, referral_code_used, attribution_model_used, attribution_channel, utm_source, utm_medium, utm_campaign, first_paid_at, created_at')
          .order('created_at', { ascending: false })
          .order('id', { ascending: true })
          .range(from, to)
      ),
      fetchAllSupabaseRows<CommissionLite>((from, to) =>
        supabaseAdmin
          .from('partner_commissions')
          .select('id, partner_id, commission_amount, status')
          .order('id', { ascending: true })
          .range(from, to)
      ),
      fetchAllSupabaseRows<PayoutLite>((from, to) =>
        supabaseAdmin
          .from('partner_payouts')
          .select('id, partner_id, amount, status')
          .order('id', { ascending: true })
          .range(from, to)
      ),
      supabaseAdmin
        .from('v_partner_wallet_audit')
        .select('partner_id, cached_balance, ledger_balance, discrepancy')
        .then((res) => (res.error ? [] : ((res.data || []) as WalletAuditRow[]))),
    ])

    const recentReferralsSlice = referrals.slice(0, 150)
    const profileIds = Array.from(
      new Set([
        ...partners.map((p) => p.profile_id),
        ...recentReferralsSlice.map((r) => r.referred_user_id),
      ].filter(Boolean))
    )

    const profileMap = new Map<string, ProfileLite>()
    if (profileIds.length > 0) {
      // Chunk .in() safely in groups of 400
      for (let i = 0; i < profileIds.length; i += 400) {
        const chunk = profileIds.slice(i, i + 400)
        const { data: profs } = await supabaseAdmin.from('profiles').select('*').in('id', chunk)
        ;((profs || []) as ProfileLite[]).forEach((p) => profileMap.set(p.id, p))
      }
    }

    const refStatsByPartner = new Map<string, { total: number; paid: number; assistedByAd: number }>()
    referrals.forEach((r) => {
      const cur = refStatsByPartner.get(r.partner_id) || { total: 0, paid: 0, assistedByAd: 0 }
      cur.total += 1
      if (r.first_paid_at) cur.paid += 1
      if (r.attribution_channel === 'affiliate_assisted_by_ad') cur.assistedByAd += 1
      refStatsByPartner.set(r.partner_id, cur)
    })

    const commStatsByPartner = new Map<string, { pending: number; credited: number }>()
    let totalPendingHolding = 0
    commissions.forEach((c) => {
      const amt = Math.round(Number(c.commission_amount) || 0)
      const cur = commStatsByPartner.get(c.partner_id) || { pending: 0, credited: 0 }
      if (c.status === 'pending') {
        cur.pending += amt
        totalPendingHolding += amt
      } else if (c.status === 'credited') {
        cur.credited += amt
      }
      commStatsByPartner.set(c.partner_id, cur)
    })

    const payoutStatsByPartner = new Map<string, { requested: number; paid: number }>()
    let totalPaidOut = 0
    payouts.forEach((p) => {
      const amt = Math.round(Number(p.amount) || 0)
      const cur = payoutStatsByPartner.get(p.partner_id) || { requested: 0, paid: 0 }
      if (p.status === 'requested') cur.requested += amt
      else if (p.status === 'paid') {
        cur.paid += amt
        totalPaidOut += amt
      }
      payoutStatsByPartner.set(p.partner_id, cur)
    })

    const auditMap = new Map<string, number>()
    let walletDiscrepancyCount = 0
    auditRows.forEach((a) => {
      const disc = Math.round(Number(a.discrepancy) || 0)
      auditMap.set(a.partner_id, disc)
      if (disc !== 0) walletDiscrepancyCount += 1
    })

    const partnerNameMap = new Map<string, string>()
    let totalWalletLiability = 0
    let activePartners = 0

    const enrichedPartners = partners.map((p) => {
      const prof = profileMap.get(p.profile_id)
      const name = prof?.full_name || prof?.email?.split('@')[0] || 'Partner'
      partnerNameMap.set(p.id, `${name} (${p.referral_code})`)
      const walletBal = Math.round(Number(p.wallet_balance) || 0)
      if (walletBal > 0) totalWalletLiability += walletBal
      if (p.status === 'active') activePartners += 1
      const rs = refStatsByPartner.get(p.id) || { total: 0, paid: 0, assistedByAd: 0 }
      const cs = commStatsByPartner.get(p.id) || { pending: 0, credited: 0 }
      const ps = payoutStatsByPartner.get(p.id) || { requested: 0, paid: 0 }
      return {
        ...p,
        wallet_balance: walletBal,
        walletDiscrepancy: auditMap.get(p.id) || 0,
        partnerName: name,
        partnerEmail: prof?.email || '-',
        schemeName: p.partner_commission_schemes?.name || 'Standar',
        schemeIsLegacy: Boolean(p.partner_commission_schemes && !p.partner_commission_schemes.is_active),
        totalReferrals: rs.total,
        paidReferrals: rs.paid,
        assistedByAdReferrals: rs.assistedByAd,
        pendingHolding: cs.pending,
        totalCredited: cs.credited,
        requestedPayout: ps.requested,
        totalPaidOut: ps.paid,
      }
    })

    const enrichedRecentReferrals = recentReferralsSlice.map((r) => {
      const prof = profileMap.get(r.referred_user_id)
      return {
        ...r,
        partnerLabel: partnerNameMap.get(r.partner_id) || r.referral_code_used,
        referredName: prof?.full_name || prof?.email?.split('@')[0] || 'User',
        referredEmail: prof?.email || '-',
      }
    })

    return NextResponse.json({
      summary: {
        totalPartners: partners.length,
        activePartners,
        totalReferrals: referrals.length,
        paidReferrals: referrals.filter((r) => Boolean(r.first_paid_at)).length,
        totalWalletLiability,
        totalPendingHolding,
        totalPaidOut,
        walletDiscrepancyCount,
      },
      partners: enrichedPartners,
      recentReferrals: enrichedRecentReferrals,
    })
  } catch (err: unknown) {
    console.error('[GET /api/platform/partner/members] Error:', err)
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Gagal memuat data partner.' },
      { status: 500 }
    )
  }
}

export async function PATCH(req: Request) {
  try {
    const auth = await verifySuperadmin(req)
    if ('error' in auth) return auth.error
    const { supabaseAdmin } = auth

    const body = await req.json().catch(() => null)
    if (!body || !isUuid(body.id)) {
      return NextResponse.json({ error: 'ID partner tidak valid.' }, { status: 400 })
    }

    const updatePayload: Record<string, unknown> = {
      updated_at: new Date().toISOString(),
    }

    if (body.status === 'active' || body.status === 'suspended') {
      updatePayload.status = body.status
    }
    if (body.scheme_id !== undefined) {
      updatePayload.scheme_id = isUuid(body.scheme_id) ? body.scheme_id : null
    }
    if (body.custom_commission_type !== undefined) {
      if (!body.custom_commission_type) {
        updatePayload.custom_commission_type = null
        updatePayload.custom_commission_value = null
      } else if (body.custom_commission_type === 'percentage' || body.custom_commission_type === 'fixed') {
        const val = parseNonNegativeNumber(body.custom_commission_value, 0)
        updatePayload.custom_commission_type = body.custom_commission_type
        updatePayload.custom_commission_value =
          body.custom_commission_type === 'percentage' ? Math.min(100, val) : Math.round(val)
      }
    }
    if (body.custom_min_payout_amount !== undefined) {
      updatePayload.custom_min_payout_amount =
        body.custom_min_payout_amount === null || body.custom_min_payout_amount === ''
          ? null
          : parseNonNegativeInt(body.custom_min_payout_amount, 0)
    }
    if (typeof body.referral_code === 'string' && body.referral_code.trim()) {
      const check = validateCustomReferralCode(body.referral_code)
      if (!check.valid || !check.code) {
        return NextResponse.json({ error: check.error || 'Kode referral tidak valid.' }, { status: 400 })
      }
      updatePayload.referral_code = check.code
    }
    if (body.notes !== undefined) {
      updatePayload.notes = typeof body.notes === 'string' ? body.notes.trim().slice(0, 500) || null : null
    }

    const { data, error } = await supabaseAdmin
      .from('partners')
      .update(updatePayload)
      .eq('id', body.id.trim())
      .select('*, partner_commission_schemes (*)')
      .single()

    if (error) {
      if (error.code === '23505') {
        return NextResponse.json({ error: 'Kode referral sudah digunakan partner lain.' }, { status: 409 })
      }
      return NextResponse.json({ error: error.message }, { status: 400 })
    }

    return NextResponse.json({ success: true, partner: data })
  } catch (err: unknown) {
    console.error('[PATCH /api/platform/partner/members] Error:', err)
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Gagal memperbarui data partner.' },
      { status: 500 }
    )
  }
}

/**
 * POST /api/platform/partner/members
 * Superadmin manual Bonus (+) or Adjustment (+/-) posted atomically to `partner_wallet_ledger`.
 */
export async function POST(req: Request) {
  try {
    const auth = await verifySuperadmin(req)
    if ('error' in auth) return auth.error
    const { user, supabaseAdmin } = auth

    const body = await req.json().catch(() => null)
    if (!body || !isUuid(body.partner_id)) {
      return NextResponse.json({ error: 'Partner wajib dipilih.' }, { status: 400 })
    }

    const entryType = body.entry_type === 'adjustment' ? 'adjustment' : 'bonus'
    const rawAmount = Math.round(Number(body.amount))
    if (!Number.isFinite(rawAmount) || rawAmount === 0) {
      return NextResponse.json({ error: 'Nominal mutasi harus angka bukan nol.' }, { status: 400 })
    }
    if (entryType === 'bonus' && rawAmount < 0) {
      return NextResponse.json({ error: 'Nominal bonus harus positif.' }, { status: 400 })
    }

    const description = typeof body.description === 'string' ? body.description.trim().slice(0, 300) : ''
    if (!description) {
      return NextResponse.json({ error: 'Keterangan/alasan mutasi dompet wajib diisi untuk jejak audit.' }, { status: 400 })
    }

    const { data: rpcRes, error: rpcErr } = await supabaseAdmin.rpc('post_partner_wallet_entry_v1', {
      p_partner_id: body.partner_id.trim(),
      p_entry_type: entryType,
      p_amount: rawAmount,
      p_reference_type: 'manual',
      p_reference_id: null,
      p_description: description,
      p_actor_id: user.id,
    })

    if (rpcErr) {
      return NextResponse.json({ error: rpcErr.message || 'Gagal memposting mutasi dompet.' }, { status: 400 })
    }

    return NextResponse.json({ success: true, result: rpcRes }, { status: 201 })
  } catch (err: unknown) {
    console.error('[POST /api/platform/partner/members] Error:', err)
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Gagal memposting bonus/penyesuaian dompet.' },
      { status: 500 }
    )
  }
}
