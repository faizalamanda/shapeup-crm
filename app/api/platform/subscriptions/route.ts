import { NextResponse } from 'next/server'
import { getApiContext } from '@/lib/apiContext'
import { isPlatformSuperadmin } from '@/lib/platformAuth'
import { fetchAllSupabaseRows } from '@/lib/chunkedQueryHelper'
import {
  computeGraceEndsAt,
  DEFAULT_GRACE_PERIOD_DAYS,
  DEFAULT_TRIAL_DAYS,
  evaluateSubscriptionState,
  isMissingSubscriptionTablesError,
  isUuid,
  type RawSubscriptionStatus,
  type UserSubscriptionRow,
} from '@/lib/subscriptionHelper'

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
        { error: 'Akses ditolak: Hanya Platform Superadmin yang dapat mengelola langganan user.' },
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

    const { searchParams } = new URL(req.url)
    const search = (searchParams.get('search') || '').trim().toLowerCase()
    const statusFilter = (searchParams.get('status') || 'all').trim().toLowerCase()
    const planFilter = (searchParams.get('plan_id') || 'all').trim()

    const parsedPage = parseInt(searchParams.get('page') || '1', 10)
    const parsedLimit = parseInt(searchParams.get('limit') || '25', 10)
    const page = Number.isFinite(parsedPage) && parsedPage > 0 ? parsedPage : 1
    const limit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.min(parsedLimit, 100) : 25

    // Check table availability first
    const { error: probeErr } = await supabaseAdmin
      .from('user_subscriptions')
      .select('id')
      .limit(1)

    if (probeErr) {
      if (isMissingSubscriptionTablesError(probeErr)) {
        return NextResponse.json({
          migrationPending: true,
          summary: { totalOwners: 0, trial: 0, active: 0, gracePeriod: 0, expired: 0, free: 0, suspended: 0 },
          items: [],
          pagination: { page: 1, limit, total: 0, totalPages: 1 },
        })
      }
      throw probeErr
    }

    const [profiles, businesses, staffRows, subs] = await Promise.all([
      fetchAllSupabaseRows<{ id: string; email?: string | null; full_name?: string | null }>((from, to) =>
        supabaseAdmin
          .from('profiles')
          .select('*')
          .order('id', { ascending: true })
          .range(from, to)
      ),
      fetchAllSupabaseRows<{ id: string; name: string; owner_id: string | null; created_at?: string }>((from, to) =>
        supabaseAdmin
          .from('businesses')
          .select('id, name, owner_id, created_at')
          .order('created_at', { ascending: false })
          .order('id', { ascending: true })
          .range(from, to)
      ),
      fetchAllSupabaseRows<{ profile_id: string; business_id: string }>((from, to) =>
        supabaseAdmin
          .from('business_staff')
          .select('profile_id, business_id')
          .order('id', { ascending: true })
          .range(from, to)
      ).catch(() => []),
      fetchAllSupabaseRows<UserSubscriptionRow>((from, to) =>
        supabaseAdmin
          .from('user_subscriptions')
          .select('*, subscription_plans (*)')
          .order('id', { ascending: true })
          .range(from, to)
      ),
    ])

    const ownedBizMap = new Map<string, { id: string; name: string }[]>()
    businesses.forEach((b) => {
      if (!b.owner_id) return
      const arr = ownedBizMap.get(b.owner_id) || []
      arr.push({ id: b.id, name: b.name || 'Tanpa Nama' })
      ownedBizMap.set(b.owner_id, arr)
    })

    const staffOnlyProfileIds = new Set<string>()
    staffRows.forEach((s) => {
      if (s.profile_id && !ownedBizMap.has(s.profile_id)) {
        staffOnlyProfileIds.add(s.profile_id)
      }
    })

    const subMap = new Map<string, UserSubscriptionRow>()
    subs.forEach((s) => subMap.set(s.user_id, s))

    const now = new Date()
    const summary = {
      totalOwners: 0,
      trial: 0,
      active: 0,
      gracePeriod: 0,
      expired: 0,
      free: 0,
      suspended: 0,
    }

    // Build owner accounts list (every user who owns >=1 business, or already has a subscription record, or is a new non-staff user)
    const allItems = profiles
      .filter((p) => !staffOnlyProfileIds.has(p.id) || ownedBizMap.has(p.id) || subMap.has(p.id))
      .map((p) => {
        const owned = ownedBizMap.get(p.id) || []
        const subRow = subMap.get(p.id) || null
        const evaluated = evaluateSubscriptionState(subRow, now)

        summary.totalOwners += 1
        if (evaluated.effectiveStatus === 'trial') summary.trial += 1
        else if (evaluated.effectiveStatus === 'active') summary.active += 1
        else if (evaluated.effectiveStatus === 'grace_period') summary.gracePeriod += 1
        else if (evaluated.effectiveStatus === 'expired') summary.expired += 1
        else if (evaluated.effectiveStatus === 'free') summary.free += 1
        else if (evaluated.effectiveStatus === 'suspended') summary.suspended += 1

        return {
          userId: p.id,
          name: p.full_name || p.email?.split('@')[0] || 'User',
          email: p.email || '-',
          businessCount: owned.length,
          businessNames: owned.map((b) => b.name),
          isSuperadmin: isPlatformSuperadmin(p.email),
          subscription: evaluated,
        }
      })

    // Filter
    const filtered = allItems.filter((item) => {
      if (statusFilter !== 'all' && item.subscription.effectiveStatus !== statusFilter) {
        return false
      }
      if (planFilter !== 'all' && isUuid(planFilter) && item.subscription.planId !== planFilter) {
        return false
      }
      if (search) {
        const hay = `${item.name} ${item.email} ${item.businessNames.join(' ')} ${item.subscription.planName}`.toLowerCase()
        if (!hay.includes(search)) return false
      }
      return true
    })

    // Sort: grace_period & expired first, then soonest expiring, then newest
    const statusPriority: Record<string, number> = {
      grace_period: 1,
      expired: 2,
      suspended: 3,
      trial: 4,
      active: 5,
      free: 6,
    }
    filtered.sort((a, b) => {
      const pa = statusPriority[a.subscription.effectiveStatus] ?? 9
      const pb = statusPriority[b.subscription.effectiveStatus] ?? 9
      if (pa !== pb) return pa - pb
      const ea = a.subscription.endsAt ? new Date(a.subscription.endsAt).getTime() : Number.MAX_SAFE_INTEGER
      const eb = b.subscription.endsAt ? new Date(b.subscription.endsAt).getTime() : Number.MAX_SAFE_INTEGER
      return ea - eb
    })

    const total = filtered.length
    const totalPages = Math.max(1, Math.ceil(total / limit))
    const safePage = Math.min(page, totalPages)
    const offset = (safePage - 1) * limit
    const paged = filtered.slice(offset, offset + limit)

    return NextResponse.json({
      summary,
      items: paged,
      pagination: {
        page: safePage,
        limit,
        total,
        totalPages,
      },
      serverTime: now.toISOString(),
    })
  } catch (err: unknown) {
    console.error('[GET /api/platform/subscriptions] Error:', err)
    return NextResponse.json({ error: err instanceof Error ? err.message : 'Gagal memuat langganan user.' }, { status: 500 })
  }
}

export async function PATCH(req: Request) {
  try {
    const auth = await verifySuperadmin(req)
    if ('error' in auth) return auth.error
    const { user: adminUser, supabaseAdmin } = auth

    const body = await req.json().catch(() => null)
    if (!body || !isUuid(body.user_id)) {
      return NextResponse.json({ error: 'user_id tidak valid.' }, { status: 400 })
    }

    const targetUserId = body.user_id.trim()
    const allowedStatuses: RawSubscriptionStatus[] = ['free', 'trial', 'active', 'expired', 'suspended']
    const status: RawSubscriptionStatus = allowedStatuses.includes(body.status) ? body.status : 'trial'

    const planId = isUuid(body.plan_id) ? body.plan_id.trim() : null
    let planNameSnapshot = typeof body.plan_name_snapshot === 'string' && body.plan_name_snapshot.trim()
      ? body.plan_name_snapshot.trim()
      : 'Starter'
    let defaultGraceDays = DEFAULT_GRACE_PERIOD_DAYS

    if (planId) {
      const { data: plan } = await supabaseAdmin
        .from('subscription_plans')
        .select('id, name, grace_period_days')
        .eq('id', planId)
        .maybeSingle()
      if (!plan) {
        return NextResponse.json({ error: 'Paket tidak ditemukan.' }, { status: 404 })
      }
      planNameSnapshot = plan.name
      defaultGraceDays =
        plan.grace_period_days !== null && plan.grace_period_days !== undefined && Number.isFinite(Number(plan.grace_period_days))
          ? Math.max(0, Math.floor(Number(plan.grace_period_days)))
          : DEFAULT_GRACE_PERIOD_DAYS
    }

    const gracePeriodDays =
      body.grace_period_days !== null && body.grace_period_days !== undefined && body.grace_period_days !== '' && Number.isFinite(Number(body.grace_period_days))
        ? Math.max(0, Math.floor(Number(body.grace_period_days)))
        : defaultGraceDays

    const now = new Date()
    let endsAtIso: string | null = null
    if (status === 'free') {
      endsAtIso = null
    } else if (typeof body.ends_at === 'string' && body.ends_at.trim()) {
      const parsed = new Date(body.ends_at)
      if (!Number.isFinite(parsed.getTime())) {
        return NextResponse.json({ error: 'Format tanggal berakhir tidak valid.' }, { status: 400 })
      }
      endsAtIso = parsed.toISOString()
    } else if (status === 'trial') {
      endsAtIso = new Date(now.getTime() + DEFAULT_TRIAL_DAYS * 24 * 60 * 60 * 1000).toISOString()
    } else if (status === 'active') {
      endsAtIso = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000).toISOString()
    } else {
      endsAtIso = now.toISOString()
    }

    const graceEndsAtIso =
      status === 'free' || status === 'suspended' || status === 'expired'
        ? endsAtIso
        : computeGraceEndsAt(endsAtIso, gracePeriodDays)

    const notes = typeof body.notes === 'string' ? body.notes.trim() || null : null

    const { data: saved, error: saveErr } = await supabaseAdmin
      .from('user_subscriptions')
      .upsert(
        {
          user_id: targetUserId,
          plan_id: planId,
          plan_name_snapshot: planNameSnapshot,
          status,
          grace_period_days: gracePeriodDays,
          ends_at: endsAtIso,
          grace_ends_at: graceEndsAtIso,
          notes,
          updated_by: adminUser.id,
          updated_at: now.toISOString(),
        },
        { onConflict: 'user_id' }
      )
      .select('*, subscription_plans (*)')
      .single()

    if (saveErr) {
      return NextResponse.json({ error: saveErr.message }, { status: 400 })
    }

    return NextResponse.json({
      success: true,
      subscription: evaluateSubscriptionState(saved as UserSubscriptionRow, now),
    })
  } catch (err: unknown) {
    console.error('[PATCH /api/platform/subscriptions] Error:', err)
    return NextResponse.json({ error: err instanceof Error ? err.message : 'Gagal memperbarui langganan user.' }, { status: 500 })
  }
}
