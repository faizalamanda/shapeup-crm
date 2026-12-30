import { NextResponse } from 'next/server'
import { getApiContext } from '@/lib/apiContext'
import { isMissingPartnerTablesError } from '@/lib/partnerHelper'

export const preferredRegion = 'sin1'

/**
 * POST /api/partner/payouts
 * Executes full or partial wallet withdrawal via Atomic PostgreSQL RPC `request_partner_payout_v1`
 * (row-level FOR UPDATE locking on `partners` -> 100% immune to concurrent double-spend!).
 */
export async function POST(req: Request) {
  try {
    const ctx = await getApiContext({ requireBusiness: false, req })
    if (ctx.error) return ctx.error

    const { user, supabaseAdmin } = ctx
    const body = await req.json().catch(() => null)
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'Payload penarikan tidak valid.' }, { status: 400 })
    }

    const rawAmount = Number(body.amount)
    if (!Number.isFinite(rawAmount) || rawAmount <= 0) {
      return NextResponse.json({ error: 'Nominal penarikan harus berupa angka positif.' }, { status: 400 })
    }
    const amount = Math.round(rawAmount)
    const partnerNotes = typeof body.notes === 'string' ? body.notes.trim().slice(0, 300) || null : null

    const { data: partner, error: partnerErr } = await supabaseAdmin
      .from('partners')
      .select('id, status')
      .eq('profile_id', user.id)
      .maybeSingle()

    if (partnerErr) {
      if (isMissingPartnerTablesError(partnerErr)) {
        return NextResponse.json({ error: 'Modul Partner belum dimigrasi.' }, { status: 503 })
      }
      return NextResponse.json({ error: partnerErr.message }, { status: 400 })
    }

    if (!partner) {
      return NextResponse.json(
        { error: 'Akun partner belum aktif. Silakan aktifkan akun partner terlebih dahulu.' },
        { status: 403 }
      )
    }

    const { data: rpcRes, error: rpcErr } = await supabaseAdmin.rpc('request_partner_payout_v1', {
      p_partner_id: partner.id,
      p_amount: amount,
      p_partner_notes: partnerNotes,
      p_actor_id: user.id,
    })

    if (rpcErr) {
      return NextResponse.json(
        { error: rpcErr.message || 'Gagal mengajukan penarikan saldo.' },
        { status: 400 }
      )
    }

    return NextResponse.json({ success: true, result: rpcRes }, { status: 201 })
  } catch (err: unknown) {
    console.error('[POST /api/partner/payouts] Error:', err)
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Gagal memproses permintaan penarikan.' },
      { status: 500 }
    )
  }
}
