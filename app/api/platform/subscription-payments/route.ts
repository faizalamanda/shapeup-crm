import { NextResponse } from 'next/server'
import { getApiContext } from '@/lib/apiContext'
import { isPlatformSuperadmin } from '@/lib/platformAuth'
import { fetchAllSupabaseRows } from '@/lib/chunkedQueryHelper'
import {
  computePaymentRenewalWindow,
  DEFAULT_GRACE_PERIOD_DAYS,
  evaluateSubscriptionState,
  isMissingSubscriptionTablesError,
  isUuid,
  type UserSubscriptionRow,
} from '@/lib/subscriptionHelper'
import {
  handleSubscriptionPaymentClawbackServer,
  recordPartnerCommissionForPaymentServer,
} from '@/lib/partnerServer'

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
        { error: 'Akses ditolak: Hanya Platform Superadmin yang dapat mengelola pembayaran langganan.' },
        { status: 403 }
      ),
    }
  }

  return { user, supabaseAdmin }
}

export async function GET(req: Request) {
  try {
    const auth = await verifySuperadmin(req)
    if ('error' in auth) return auth.error
    const { supabaseAdmin } = auth

    const { error: probeErr } = await supabaseAdmin
      .from('subscription_payments')
      .select('id')
      .limit(1)

    if (probeErr) {
      if (isMissingSubscriptionTablesError(probeErr)) {
        return NextResponse.json({
          migrationPending: true,
          summary: { totalRevenue: 0, monthRevenue: 0, paidCount: 0 },
          payments: [],
        })
      }
      throw probeErr
    }

    interface PaymentRow {
      id: string
      user_id: string
      subscription_id: string | null
      plan_id: string | null
      plan_name_snapshot: string
      amount: number | string | null
      duration_days: number
      payment_source: string
      payment_method: string | null
      external_ref: string | null
      status: 'paid' | 'voided' | 'refunded'
      period_start: string | null
      period_end: string | null
      notes: string | null
      paid_at: string | null
      created_at: string | null
    }
    interface ProfileLite {
      id: string
      full_name?: string | null
      email?: string | null
    }

    const payments = await fetchAllSupabaseRows<PaymentRow>((from, to) =>
      supabaseAdmin
        .from('subscription_payments')
        .select('id, user_id, subscription_id, plan_id, plan_name_snapshot, amount, duration_days, payment_source, payment_method, external_ref, status, period_start, period_end, notes, paid_at, created_at')
        .order('paid_at', { ascending: false })
        .order('id', { ascending: true })
        .range(from, to)
    )

    const recentPayments = payments.slice(0, 200)
    const userIds = Array.from(new Set(recentPayments.map((p) => p.user_id).filter(Boolean)))
    const profileMap = new Map<string, ProfileLite>()
    if (userIds.length > 0) {
      const { data: profs } = await supabaseAdmin
        .from('profiles')
        .select('*')
        .in('id', userIds)
      ;((profs || []) as ProfileLite[]).forEach((p) => profileMap.set(p.id, p))
    }

    const now = new Date()
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1).getTime()
    let totalRevenue = 0
    let monthRevenue = 0
    let paidCount = 0

    payments.forEach((p) => {
      const amount = Number(p.amount) || 0
      if (p.status === 'paid') {
        totalRevenue += amount
        paidCount += 1
        if (p.paid_at && new Date(p.paid_at).getTime() >= startOfMonth) {
          monthRevenue += amount
        }
      }
    })

    const enriched = recentPayments.map((p) => {
      const amount = Number(p.amount) || 0
      const prof = profileMap.get(p.user_id)
      return {
        ...p,
        amount,
        userName: prof?.full_name || prof?.email?.split('@')[0] || 'User',
        userEmail: prof?.email || '-',
      }
    })

    return NextResponse.json({
      summary: { totalRevenue, monthRevenue, paidCount },
      payments: enriched,
      serverTime: now.toISOString(),
    })
  } catch (err: unknown) {
    console.error('[GET /api/platform/subscription-payments] Error:', err)
    return NextResponse.json({ error: err instanceof Error ? err.message : 'Gagal memuat riwayat pembayaran.' }, { status: 500 })
  }
}

export async function POST(req: Request) {
  try {
    const auth = await verifySuperadmin(req)
    if ('error' in auth) return auth.error
    const { user: adminUser, supabaseAdmin } = auth

    const body = await req.json().catch(() => null)
    if (!body || !isUuid(body.user_id) || !isUuid(body.plan_id)) {
      return NextResponse.json({ error: 'User dan paket langganan wajib dipilih.' }, { status: 400 })
    }

    const targetUserId = body.user_id.trim()
    const planId = body.plan_id.trim()
    const durationDays = Math.max(1, Math.min(3650, Math.floor(Number(body.duration_days) || 30)))
    const paymentMethod = typeof body.payment_method === 'string' ? body.payment_method.trim() || 'Transfer Bank' : 'Transfer Bank'
    const notes = typeof body.notes === 'string' ? body.notes.trim() || null : null
    const externalRef = typeof body.external_ref === 'string' && body.external_ref.trim() ? body.external_ref.trim() : null

    const [{ data: plan, error: planErr }, { data: existingSub }, existingRefRes] = await Promise.all([
      supabaseAdmin.from('subscription_plans').select('*').eq('id', planId).maybeSingle(),
      supabaseAdmin.from('user_subscriptions').select('*').eq('user_id', targetUserId).maybeSingle(),
      externalRef
        ? supabaseAdmin.from('subscription_payments').select('id').eq('external_ref', externalRef).maybeSingle()
        : Promise.resolve({ data: null, error: null }),
    ])

    if (existingRefRes.data?.id) {
      return NextResponse.json(
        { error: `Referensi pembayaran "${externalRef}" sudah pernah tercatat (anti-duplikasi).` },
        { status: 409 }
      )
    }

    if (planErr || !plan) {
      return NextResponse.json({ error: 'Paket langganan tidak ditemukan.' }, { status: 404 })
    }

    const amount = body.amount !== undefined && body.amount !== ''
      ? Math.max(0, Math.round(Number(body.amount) || 0))
      : Math.max(0, Math.round(Number(plan.price_monthly) || 0))

    const now = new Date()
    const paidAt = typeof body.paid_at === 'string' && body.paid_at.trim() && Number.isFinite(new Date(body.paid_at).getTime())
      ? new Date(body.paid_at)
      : now

    const graceDays = plan.grace_period_days !== null && plan.grace_period_days !== undefined && Number.isFinite(Number(plan.grace_period_days))
      ? Math.max(0, Math.floor(Number(plan.grace_period_days)))
      : DEFAULT_GRACE_PERIOD_DAYS

    const { periodStart, periodEnd, graceEndsAt } = computePaymentRenewalWindow({
      existingStatus: existingSub?.status || null,
      existingEndsAt: existingSub?.ends_at || null,
      paidAt,
      durationDays,
      graceDays,
    })

    // 1. Upsert user_subscriptions to active
    const { data: savedSub, error: subErr } = await supabaseAdmin
      .from('user_subscriptions')
      .upsert(
        {
          user_id: targetUserId,
          plan_id: plan.id,
          plan_name_snapshot: plan.name,
          status: 'active',
          grace_period_days: graceDays,
          starts_at: existingSub?.starts_at || periodStart.toISOString(),
          ends_at: periodEnd.toISOString(),
          grace_ends_at: graceEndsAt,
          updated_by: adminUser.id,
          updated_at: now.toISOString(),
        },
        { onConflict: 'user_id' }
      )
      .select('*, subscription_plans (*)')
      .single()

    if (subErr) {
      return NextResponse.json({ error: 'Gagal memperbarui status langganan: ' + subErr.message }, { status: 400 })
    }

    // 2. Append payment record (immutable snapshot of plan name & amount)
    const { data: payment, error: payErr } = await supabaseAdmin
      .from('subscription_payments')
      .insert({
        user_id: targetUserId,
        subscription_id: savedSub.id,
        plan_id: plan.id,
        plan_name_snapshot: plan.name,
        amount,
        duration_days: durationDays,
        payment_source: 'manual',
        payment_method: paymentMethod,
        external_ref: externalRef,
        status: 'paid',
        period_start: periodStart.toISOString(),
        period_end: periodEnd.toISOString(),
        notes,
        recorded_by: adminUser.id,
        paid_at: paidAt.toISOString(),
      })
      .select('*')
      .single()

    if (payErr) {
      return NextResponse.json({ error: 'Gagal mencatat pembayaran: ' + payErr.message }, { status: 400 })
    }

    // 3. Stage 2 Affiliate Hook: Auto-create partner commission & credit Wallet Ledger (non-fatal)
    const partnerCommission = await recordPartnerCommissionForPaymentServer({
      paymentId: payment.id,
      paidUserId: targetUserId,
      paymentAmount: amount,
      paidAt,
      supabaseAdmin,
    })

    return NextResponse.json(
      {
        success: true,
        payment,
        subscription: evaluateSubscriptionState(savedSub as UserSubscriptionRow, now),
        partnerCommission,
      },
      { status: 201 }
    )
  } catch (err: unknown) {
    console.error('[POST /api/platform/subscription-payments] Error:', err)
    return NextResponse.json({ error: err instanceof Error ? err.message : 'Gagal mencatat pembayaran langganan.' }, { status: 500 })
  }
}

export async function PATCH(req: Request) {
  try {
    const auth = await verifySuperadmin(req)
    if ('error' in auth) return auth.error
    const { user: adminUser, supabaseAdmin } = auth

    const body = await req.json().catch(() => null)
    if (!body || !isUuid(body.id)) {
      return NextResponse.json({ error: 'ID pembayaran tidak valid.' }, { status: 400 })
    }

    const nextStatus = body.status === 'refunded' ? 'refunded' : 'voided'
    const voidNote = typeof body.notes === 'string' && body.notes.trim() ? body.notes.trim() : null

    const { data: existing, error: findErr } = await supabaseAdmin
      .from('subscription_payments')
      .select('id, status, notes')
      .eq('id', body.id.trim())
      .maybeSingle()

    if (findErr || !existing) {
      return NextResponse.json({ error: 'Data pembayaran tidak ditemukan.' }, { status: 404 })
    }

    const combinedNotes = [existing.notes, voidNote ? `[${nextStatus.toUpperCase()}] ${voidNote}` : null]
      .filter(Boolean)
      .join(' | ') || null

    const { data: updated, error: updErr } = await supabaseAdmin
      .from('subscription_payments')
      .update({
        status: nextStatus,
        notes: combinedNotes,
      })
      .eq('id', existing.id)
      .select('*')
      .single()

    if (updErr) {
      return NextResponse.json({ error: updErr.message }, { status: 400 })
    }

    // Stage 2 Affiliate Hook: Append-only Wallet Ledger clawback if payment generated a partner commission
    const partnerClawback = await handleSubscriptionPaymentClawbackServer({
      paymentId: existing.id,
      nextPaymentStatus: nextStatus,
      reason: voidNote,
      actorId: adminUser.id,
      supabaseAdmin,
    })

    return NextResponse.json({ success: true, payment: updated, partnerClawback })
  } catch (err: unknown) {
    console.error('[PATCH /api/platform/subscription-payments] Error:', err)
    return NextResponse.json({ error: err instanceof Error ? err.message : 'Gagal memperbarui status pembayaran.' }, { status: 500 })
  }
}
