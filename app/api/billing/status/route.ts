import { NextResponse } from 'next/server'
import { getApiContext } from '@/lib/apiContext'
import { isPlatformSuperadmin } from '@/lib/platformAuth'
import {
  ensureOwnerTrialSubscription,
  evaluateSubscriptionState,
  isMissingSubscriptionTablesError,
  isUuid,
  type UserSubscriptionRow,
} from '@/lib/subscriptionHelper'

export const preferredRegion = 'sin1'

export async function GET(req: Request) {
  try {
    const ctx = await getApiContext({ requireBusiness: false, req })
    if (ctx.error) return ctx.error

    const { user, supabaseAdmin } = ctx
    const url = new URL(req.url)
    const requestedBizId = url.searchParams.get('business_id') || req.headers.get('x-business-id') || null
    const includeDetails = url.searchParams.get('details') === '1'

    // 1. Resolve profile, owned businesses, and active business owner in parallel
    const [{ data: profile }, { data: ownedBizRows }, { data: staffRows }] = await Promise.all([
      supabaseAdmin
        .from('profiles')
        .select('id, email, full_name, active_business_id')
        .eq('id', user.id)
        .maybeSingle(),
      supabaseAdmin
        .from('businesses')
        .select('id, name, owner_id')
        .eq('owner_id', user.id),
      supabaseAdmin
        .from('business_staff')
        .select('business_id, businesses (id, name, owner_id)')
        .eq('profile_id', user.id),
    ])

    interface OwnedBizLite { id: string; name: string | null; owner_id: string | null }
    interface StaffBizRow {
      business_id: string | null
      businesses: OwnedBizLite | OwnedBizLite[] | null
    }
    const unwrapBiz = (b: StaffBizRow['businesses']): OwnedBizLite | null =>
      Array.isArray(b) ? (b[0] || null) : (b || null)

    const userEmail = user.email || profile?.email || null
    const superadmin = isPlatformSuperadmin(userEmail)
    const ownedBusinesses = (ownedBizRows || []) as OwnedBizLite[]
    const typedStaffRows = (staffRows || []) as StaffBizRow[]
    const isAccountOwner = ownedBusinesses.length > 0

    // Determine active business & its owner
    const targetBizId = isUuid(requestedBizId)
      ? requestedBizId
      : isUuid(profile?.active_business_id)
        ? profile.active_business_id
        : null

    let activeBizOwnerId: string | null = null
    let activeBizName: string | null = null

    if (targetBizId) {
      const ownedMatch = ownedBusinesses.find((b) => b.id === targetBizId)
      if (ownedMatch) {
        activeBizOwnerId = ownedMatch.owner_id
        activeBizName = ownedMatch.name
      } else {
        const staffMatch = typedStaffRows.find((s) => {
          const joined = unwrapBiz(s.businesses)
          return s.business_id === targetBizId || joined?.id === targetBizId
        })
        const matchedBiz = staffMatch ? unwrapBiz(staffMatch.businesses) : null
        if (matchedBiz) {
          activeBizOwnerId = matchedBiz.owner_id || null
          activeBizName = matchedBiz.name || null
        }
      }
    }

    // Fallback: if user owns any business, use user.id; else if staff has any assigned business, use its owner
    if (!activeBizOwnerId) {
      if (isAccountOwner) {
        activeBizOwnerId = user.id
        activeBizName = ownedBusinesses[0]?.name || null
      } else {
        const firstStaffBiz = typedStaffRows
          .map((s) => unwrapBiz(s.businesses))
          .find((b): b is OwnedBizLite => Boolean(b?.owner_id))
        if (firstStaffBiz) {
          activeBizOwnerId = firstStaffBiz.owner_id
          activeBizName = firstStaffBiz.name || null
        } else {
          // Brand new account without business yet
          activeBizOwnerId = user.id
        }
      }
    }

    const isViewingOwnSubscription = activeBizOwnerId === user.id

    // Also check if the active business's OWNER is a Platform Superadmin so their staff are never locked out
    let ownerIsSuperadmin = superadmin && isViewingOwnSubscription
    if (!ownerIsSuperadmin && isUuid(activeBizOwnerId)) {
      const { data: ownerProf } = await supabaseAdmin
        .from('profiles')
        .select('email')
        .eq('id', activeBizOwnerId)
        .maybeSingle()
      ownerIsSuperadmin = isPlatformSuperadmin(ownerProf?.email)
    }

    // 2. Fetch subscription row for target owner
    let subRow: UserSubscriptionRow | null = null
    const { data: fetchedSub, error: subErr } = await supabaseAdmin
      .from('user_subscriptions')
      .select('*, subscription_plans (*)')
      .eq('user_id', activeBizOwnerId)
      .maybeSingle()

    if (subErr) {
      if (isMissingSubscriptionTablesError(subErr)) {
        return NextResponse.json({
          migrationPending: true,
          resolvedUserId: user.id,
          resolvedBusinessId: targetBizId,
          evaluated: evaluateSubscriptionState(null),
          isAccountOwner,
          isViewingOwnSubscription,
          isSuperadmin: superadmin,
          activeBusinessName: activeBizName,
          activePlans: [],
          payments: [],
        })
      }
      throw subErr
    }

    subRow = (fetchedSub as UserSubscriptionRow) || null

    // Auto-provision default 30-day trial for owner accounts missing a subscription row
    if (!subRow && isAccountOwner && isViewingOwnSubscription) {
      subRow = await ensureOwnerTrialSubscription(user.id, supabaseAdmin)
    }

    const evaluated = evaluateSubscriptionState(subRow)

    // Never lock out Platform Superadmin OR staff operating inside a Platform Superadmin's business
    if (superadmin || ownerIsSuperadmin) {
      evaluated.shouldRedirectToPayment = false
      evaluated.isInGracePeriod = false
    }

    // 3. Optionally fetch active catalog plans & owner payment history (used on /billing page)
    let activePlans: Record<string, unknown>[] = []
    let payments: Record<string, unknown>[] = []

    if (includeDetails) {
      const [plansRes, paymentsRes] = await Promise.all([
        supabaseAdmin
          .from('subscription_plans')
          .select('id, code, name, description, price_monthly, default_trial_days, grace_period_days, badge_color, sort_order, is_active, is_default_for_new_user')
          .eq('is_active', true)
          .order('sort_order', { ascending: true })
          .order('price_monthly', { ascending: true }),
        isViewingOwnSubscription
          ? supabaseAdmin
              .from('subscription_payments')
              .select('id, plan_id, plan_name_snapshot, amount, duration_days, payment_source, payment_method, status, period_start, period_end, notes, paid_at')
              .eq('user_id', user.id)
              .order('paid_at', { ascending: false })
              .limit(50)
          : Promise.resolve({ data: [], error: null }),
      ])

      activePlans = (plansRes.data || []) as Record<string, unknown>[]
      payments = (paymentsRes.data || []) as Record<string, unknown>[]
    }

    return NextResponse.json({
      resolvedUserId: user.id,
      resolvedBusinessId: targetBizId,
      evaluated,
      isAccountOwner,
      isViewingOwnSubscription,
      isSuperadmin: superadmin,
      activeBusinessName: activeBizName,
      ownedBusinessCount: ownedBusinesses.length,
      activePlans,
      payments,
      serverTime: new Date().toISOString(),
    })
  } catch (err: unknown) {
    console.error('[GET /api/billing/status] Error:', err)
    return NextResponse.json(
      { error: 'Gagal memuat status langganan: ' + (err instanceof Error ? err.message : 'Unknown error') },
      { status: 500 }
    )
  }
}
