import { NextResponse } from 'next/server'
import { getApiContext } from '@/lib/apiContext'
import { isPlatformSuperadmin } from '@/lib/platformAuth'
import {
  DEFAULT_GRACE_PERIOD_DAYS,
  DEFAULT_TRIAL_DAYS,
  evaluateSubscriptionState,
  isMissingSubscriptionTablesError,
  isUuid,
  slugifyPlanCode,
  type UserSubscriptionRow,
} from '@/lib/subscriptionHelper'
import { fetchAllSupabaseRows } from '@/lib/chunkedQueryHelper'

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
        { error: 'Akses ditolak: Hanya Platform Superadmin yang dapat mengelola paket langganan.' },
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

    const { data: plans, error: plansErr } = await supabaseAdmin
      .from('subscription_plans')
      .select('*')
      .order('sort_order', { ascending: true })
      .order('created_at', { ascending: true })

    if (plansErr) {
      if (isMissingSubscriptionTablesError(plansErr)) {
        return NextResponse.json({ plans: [], migrationPending: true })
      }
      throw plansErr
    }

    // Count subscribers per plan (including legacy subscribers on archived plans)
    const subs = await fetchAllSupabaseRows<UserSubscriptionRow>((from, to) =>
      supabaseAdmin
        .from('user_subscriptions')
        .select('id, user_id, plan_id, plan_name_snapshot, status, trial_days, grace_period_days, starts_at, ends_at, grace_ends_at')
        .order('id', { ascending: true })
        .range(from, to)
    ).catch(() => [])

    const countMap = new Map<string, { total: number; active: number; trial: number; grace: number }>()
    const now = new Date()
    subs.forEach((s) => {
      if (!s.plan_id) return
      const entry = countMap.get(s.plan_id) || { total: 0, active: 0, trial: 0, grace: 0 }
      const evalState = evaluateSubscriptionState(s, now)
      entry.total += 1
      if (evalState.effectiveStatus === 'active' || evalState.effectiveStatus === 'free') entry.active += 1
      else if (evalState.effectiveStatus === 'trial') entry.trial += 1
      else if (evalState.effectiveStatus === 'grace_period') entry.grace += 1
      countMap.set(s.plan_id, entry)
    })

    const enriched = ((plans || []) as Record<string, unknown>[]).map((p) => {
      const counts = countMap.get(String(p.id)) || { total: 0, active: 0, trial: 0, grace: 0 }
      return {
        ...p,
        price_monthly: Number(p.price_monthly) || 0,
        default_trial_days:
          p.default_trial_days !== null && p.default_trial_days !== undefined && Number.isFinite(Number(p.default_trial_days))
            ? Math.max(0, Math.floor(Number(p.default_trial_days)))
            : DEFAULT_TRIAL_DAYS,
        grace_period_days:
          p.grace_period_days !== null && p.grace_period_days !== undefined && Number.isFinite(Number(p.grace_period_days))
            ? Math.max(0, Math.floor(Number(p.grace_period_days)))
            : DEFAULT_GRACE_PERIOD_DAYS,
        subscriberCounts: counts,
      }
    })

    return NextResponse.json({ plans: enriched, serverTime: now.toISOString() })
  } catch (err: unknown) {
    console.error('[GET /api/platform/plans] Error:', err)
    return NextResponse.json({ error: err instanceof Error ? err.message : 'Gagal memuat daftar paket.' }, { status: 500 })
  }
}

export async function POST(req: Request) {
  try {
    const auth = await verifySuperadmin(req)
    if ('error' in auth) return auth.error
    const { supabaseAdmin } = auth

    const body = await req.json().catch(() => null)
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'Payload tidak valid.' }, { status: 400 })
    }

    const name = typeof body.name === 'string' ? body.name.trim() : ''
    if (!name) {
      return NextResponse.json({ error: 'Nama paket wajib diisi.' }, { status: 400 })
    }

    const rawCode = typeof body.code === 'string' && body.code.trim() ? body.code : name
    const code = slugifyPlanCode(rawCode)
    if (!code) {
      return NextResponse.json({ error: 'Kode paket tidak valid.' }, { status: 400 })
    }

    const priceMonthly = Math.max(0, Math.round(Number(body.price_monthly) || 0))
    const defaultTrialDays = Math.max(
      0,
      Number.isFinite(Number(body.default_trial_days)) ? Math.floor(Number(body.default_trial_days)) : DEFAULT_TRIAL_DAYS
    )
    const gracePeriodDays = Math.max(
      0,
      Number.isFinite(Number(body.grace_period_days)) ? Math.floor(Number(body.grace_period_days)) : DEFAULT_GRACE_PERIOD_DAYS
    )
    const badgeColor = typeof body.badge_color === 'string' && /^#[0-9a-fA-F]{6}$/.test(body.badge_color.trim())
      ? body.badge_color.trim()
      : '#2563EB'
    const description = typeof body.description === 'string' ? body.description.trim() || null : null
    const sortOrder = Number.isFinite(Number(body.sort_order)) ? Math.floor(Number(body.sort_order)) : 10
    const isDefault = Boolean(body.is_default_for_new_user)

    if (isDefault) {
      await supabaseAdmin
        .from('subscription_plans')
        .update({ is_default_for_new_user: false, updated_at: new Date().toISOString() })
        .eq('is_default_for_new_user', true)
    }

    const { data: created, error: createErr } = await supabaseAdmin
      .from('subscription_plans')
      .insert({
        code,
        name,
        description,
        price_monthly: priceMonthly,
        default_trial_days: defaultTrialDays,
        grace_period_days: gracePeriodDays,
        badge_color: badgeColor,
        sort_order: sortOrder,
        is_active: true,
        is_default_for_new_user: isDefault,
      })
      .select('*')
      .single()

    if (createErr) {
      if (createErr.code === '23505') {
        return NextResponse.json(
          { error: `Kode paket "${code}" sudah digunakan. Gunakan nama/kode lain.` },
          { status: 409 }
        )
      }
      return NextResponse.json({ error: createErr.message }, { status: 400 })
    }

    return NextResponse.json({ success: true, plan: created }, { status: 201 })
  } catch (err: unknown) {
    console.error('[POST /api/platform/plans] Error:', err)
    return NextResponse.json({ error: err instanceof Error ? err.message : 'Gagal membuat paket.' }, { status: 500 })
  }
}

export async function PATCH(req: Request) {
  try {
    const auth = await verifySuperadmin(req)
    if ('error' in auth) return auth.error
    const { supabaseAdmin } = auth

    const body = await req.json().catch(() => null)
    if (!body || !isUuid(body.id)) {
      return NextResponse.json({ error: 'ID paket tidak valid.' }, { status: 400 })
    }

    const planId = body.id.trim()
    const updates: Record<string, unknown> = {
      updated_at: new Date().toISOString(),
    }

    if (typeof body.name === 'string') {
      const cleanName = body.name.trim()
      if (!cleanName) {
        return NextResponse.json({ error: 'Nama paket tidak boleh kosong.' }, { status: 400 })
      }
      updates.name = cleanName
    }
    if (typeof body.description === 'string') {
      updates.description = body.description.trim() || null
    }
    if (body.price_monthly !== undefined) {
      updates.price_monthly = Math.max(0, Math.round(Number(body.price_monthly) || 0))
    }
    if (body.default_trial_days !== undefined && Number.isFinite(Number(body.default_trial_days))) {
      updates.default_trial_days = Math.max(0, Math.floor(Number(body.default_trial_days)))
    }
    if (body.grace_period_days !== undefined && Number.isFinite(Number(body.grace_period_days))) {
      updates.grace_period_days = Math.max(0, Math.floor(Number(body.grace_period_days)))
    }
    if (typeof body.badge_color === 'string' && /^#[0-9a-fA-F]{6}$/.test(body.badge_color.trim())) {
      updates.badge_color = body.badge_color.trim()
    }
    if (body.sort_order !== undefined && Number.isFinite(Number(body.sort_order))) {
      updates.sort_order = Math.floor(Number(body.sort_order))
    }
    if (typeof body.is_active === 'boolean') {
      updates.is_active = body.is_active
      // Grandfathering: deactivating a plan never touches existing subscribers;
      // only ensure an inactive plan is not marked as default for new users.
      if (!body.is_active) {
        updates.is_default_for_new_user = false
      }
    }
    if (typeof body.is_default_for_new_user === 'boolean') {
      if (body.is_default_for_new_user) {
        await supabaseAdmin
          .from('subscription_plans')
          .update({ is_default_for_new_user: false, updated_at: new Date().toISOString() })
          .eq('is_default_for_new_user', true)
          .neq('id', planId)
        updates.is_active = true
      }
      updates.is_default_for_new_user = body.is_default_for_new_user
    }

    const { data: updated, error: updErr } = await supabaseAdmin
      .from('subscription_plans')
      .update(updates)
      .eq('id', planId)
      .select('*')
      .single()

    if (updErr) {
      return NextResponse.json({ error: updErr.message }, { status: 400 })
    }

    return NextResponse.json({ success: true, plan: updated })
  } catch (err: unknown) {
    console.error('[PATCH /api/platform/plans] Error:', err)
    return NextResponse.json({ error: err instanceof Error ? err.message : 'Gagal memperbarui paket.' }, { status: 500 })
  }
}
