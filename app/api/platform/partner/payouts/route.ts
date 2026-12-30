import { NextResponse } from 'next/server'
import { getApiContext } from '@/lib/apiContext'
import { isPlatformSuperadmin } from '@/lib/platformAuth'
import { fetchAllSupabaseRows } from '@/lib/chunkedQueryHelper'
import { isMissingPartnerTablesError } from '@/lib/partnerHelper'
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
        { error: 'Akses ditolak: Hanya Platform Superadmin yang dapat memproses penarikan partner.' },
        { status: 403 }
      ),
    }
  }
  return { user, supabaseAdmin }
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

interface LedgerRow {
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

interface PartnerLite {
  id: string
  profile_id: string
  referral_code: string
}

interface ProfileLite {
  id: string
  full_name?: string | null
  email?: string | null
}

export async function GET(req: Request) {
  try {
    const auth = await verifySuperadmin(req)
    if ('error' in auth) return auth.error
    const { supabaseAdmin } = auth

    const { error: probeErr } = await supabaseAdmin.from('partner_payouts').select('id').limit(1)
    if (probeErr) {
      if (isMissingPartnerTablesError(probeErr)) {
        return NextResponse.json({
          migrationPending: true,
          summary: { requestedCount: 0, requestedAmount: 0, paidAmount: 0, rejectedCount: 0 },
          payouts: [],
          recentLedger: [],
        })
      }
      throw probeErr
    }

    const [payouts, recentLedgerRes, partners] = await Promise.all([
      fetchAllSupabaseRows<PayoutRow>((from, to) =>
        supabaseAdmin
          .from('partner_payouts')
          .select('*')
          .order('requested_at', { ascending: false })
          .order('id', { ascending: true })
          .range(from, to)
      ),
      supabaseAdmin
        .from('partner_wallet_ledger')
        .select('*')
        .order('created_at', { ascending: false })
        .order('id', { ascending: false })
        .limit(250),
      fetchAllSupabaseRows<PartnerLite>((from, to) =>
        supabaseAdmin
          .from('partners')
          .select('id, profile_id, referral_code')
          .order('id', { ascending: true })
          .range(from, to)
      ),
    ])

    const recentLedger = (recentLedgerRes.data || []) as LedgerRow[]
    const partnerMap = new Map<string, PartnerLite>()
    partners.forEach((p) => partnerMap.set(p.id, p))

    const profileIds = Array.from(new Set(partners.map((p) => p.profile_id).filter(Boolean)))
    const profileMap = new Map<string, ProfileLite>()
    for (let i = 0; i < profileIds.length; i += 400) {
      const chunk = profileIds.slice(i, i + 400)
      const { data: profs } = await supabaseAdmin.from('profiles').select('*').in('id', chunk)
      ;((profs || []) as ProfileLite[]).forEach((p) => profileMap.set(p.id, p))
    }

    let requestedCount = 0
    let requestedAmount = 0
    let paidAmount = 0
    let rejectedCount = 0

    payouts.forEach((p) => {
      const amt = Math.round(Number(p.amount) || 0)
      if (p.status === 'requested') {
        requestedCount += 1
        requestedAmount += amt
      } else if (p.status === 'paid') {
        paidAmount += amt
      } else if (p.status === 'rejected') {
        rejectedCount += 1
      }
    })

    const getPartnerDisplay = (partnerId: string) => {
      const ptr = partnerMap.get(partnerId)
      const prof = ptr ? profileMap.get(ptr.profile_id) : undefined
      return {
        partnerName: prof?.full_name || prof?.email?.split('@')[0] || 'Partner',
        partnerEmail: prof?.email || '-',
        referralCode: ptr?.referral_code || '-',
      }
    }

    return NextResponse.json({
      summary: { requestedCount, requestedAmount, paidAmount, rejectedCount },
      payouts: payouts.slice(0, 200).map((p) => ({
        ...p,
        amount: Math.round(Number(p.amount) || 0),
        ...getPartnerDisplay(p.partner_id),
      })),
      recentLedger: recentLedger.map((l) => ({
        ...l,
        amount: Math.round(Number(l.amount) || 0),
        balance_after: Math.round(Number(l.balance_after) || 0),
        ...getPartnerDisplay(l.partner_id),
      })),
    })
  } catch (err: unknown) {
    console.error('[GET /api/platform/partner/payouts] Error:', err)
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Gagal memuat riwayat penarikan & ledger dompet.' },
      { status: 500 }
    )
  }
}

export async function PATCH(req: Request) {
  try {
    const auth = await verifySuperadmin(req)
    if ('error' in auth) return auth.error
    const { user, supabaseAdmin } = auth

    const body = await req.json().catch(() => null)
    if (!body || !isUuid(body.id)) {
      return NextResponse.json({ error: 'ID permintaan penarikan tidak valid.' }, { status: 400 })
    }

    const action = body.action === 'rejected' ? 'rejected' : body.action === 'paid' ? 'paid' : null
    if (!action) {
      return NextResponse.json({ error: 'Aksi harus berupa "paid" atau "rejected".' }, { status: 400 })
    }

    const transferRef = typeof body.transfer_reference === 'string' ? body.transfer_reference.trim().slice(0, 120) || null : null
    const adminNotes = typeof body.admin_notes === 'string' ? body.admin_notes.trim().slice(0, 300) || null : null

    const { data: rpcRes, error: rpcErr } = await supabaseAdmin.rpc('resolve_partner_payout_v1', {
      p_payout_id: body.id.trim(),
      p_action: action,
      p_transfer_reference: transferRef,
      p_admin_notes: adminNotes,
      p_actor_id: user.id,
    })

    if (rpcErr) {
      return NextResponse.json(
        { error: rpcErr.message || 'Gagal memproses permintaan penarikan.' },
        { status: 400 }
      )
    }

    return NextResponse.json({ success: true, result: rpcRes })
  } catch (err: unknown) {
    console.error('[PATCH /api/platform/partner/payouts] Error:', err)
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Gagal memproses payout.' },
      { status: 500 }
    )
  }
}
