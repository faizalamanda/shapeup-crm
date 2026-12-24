import type { SupabaseClient } from '@supabase/supabase-js'

export interface UserBusinessContext {
  userProfile: any | null
  businesses: any[]
  activeBusiness: any | null
  activeBusinessId: string
  currentUserRole: string
  currentUserPermissions: string[]
  isOwner: boolean
  /** True when one or more critical business/staff queries failed (timeout, offline, 5xx) */
  fetchFailed?: boolean
  /** Optional human-readable error message when fetchFailed is true */
  fetchError?: string | null
  /** True when user has at least one row in business_staff (delegated staff) */
  hasStaffAssignment?: boolean
}

/**
 * Unified helper module to fetch user profile, assigned + owned businesses,
 * active business, and resolved role & permissions in 1 parallel DB round-trip.
 * 
 * Used by:
 * - components/UserContext.tsx
 * - app/settings/business/page.tsx
 * - lib/apiContext.ts
 */
export async function fetchUserBusinessContext(
  userId: string,
  supabase: SupabaseClient
): Promise<UserBusinessContext> {
  let profileRes: { data: any; error: any } = { data: null, error: null }
  let bsRes: { data: any[] | null; error: any } = { data: null, error: null }
  let ownedRes: { data: any[] | null; error: any } = { data: null, error: null }

  try {
    ;[profileRes, bsRes, ownedRes] = await Promise.all([
      supabase.from('profiles').select('*').eq('id', userId).maybeSingle(),
      supabase.from('business_staff').select('business_id, role, permissions, businesses (*)').eq('profile_id', userId),
      supabase.from('businesses').select('*').eq('owner_id', userId)
    ])
  } catch (err: any) {
    return {
      userProfile: null,
      businesses: [],
      activeBusiness: null,
      activeBusinessId: '',
      currentUserRole: 'staff',
      currentUserPermissions: [],
      isOwner: false,
      fetchFailed: true,
      fetchError: err?.message || 'Gagal terhubung ke server.',
      hasStaffAssignment: false,
    }
  }

  let fetchFailed = Boolean(bsRes.error || ownedRes.error)
  let fetchError: string | null =
    bsRes.error?.message ||
    ownedRes.error?.message ||
    profileRes.error?.message ||
    null

  let profile = profileRes.data || null

  // Auto-heal missing profile details (full_name / email) from auth user metadata if null or empty
  // Skip auto-heal write if DB queries already failed (offline / degraded network)
  if (!fetchFailed && !profileRes.error && (!profile || !profile.full_name || !profile.email)) {
    try {
      const { data: { user: authUser } } = await supabase.auth.getUser()
      if (authUser?.id === userId) {
        const resolvedName = profile?.full_name || authUser.user_metadata?.full_name || authUser.email?.split('@')[0] || 'User'
        const resolvedEmail = profile?.email || authUser.email || ''
        profile = {
          ...(profile || {}),
          id: userId,
          full_name: resolvedName,
          email: resolvedEmail,
          role: profile?.role || 'admin'
        }
        supabase.from('profiles').upsert({
          id: userId,
          full_name: resolvedName,
          email: resolvedEmail,
          role: profile.role
        }, { onConflict: 'id' }).then()
      }
    } catch {
      // Ignore auth getUser error
    }
  }

  const bizMap = new Map<string, any>()
  bsRes.data?.forEach((item: any) => {
    if (item.businesses) bizMap.set(item.businesses.id, item.businesses)
  })
  ownedRes.data?.forEach((biz: any) => {
    bizMap.set(biz.id, biz)
  })

  let isOwner = Boolean(ownedRes.data && ownedRes.data.length > 0)
  const hasStaffAssignment = Boolean(bsRes.data && bsRes.data.length > 0)

  // Resilient fallback: If any assigned business is masked (e.g. null due to RLS prior to migration reload)
  const hasMissingJoinedBiz = bsRes.data?.some((item: any) => !item.businesses && item.business_id)
  if (hasMissingJoinedBiz && typeof window !== 'undefined') {
    try {
      const res = await fetch('/api/business')
      if (res.ok) {
        const json = await res.json()
        if (json.businesses && Array.isArray(json.businesses)) {
          json.businesses.forEach((b: any) => bizMap.set(b.id, b))
        }
        if (typeof json.isOwner === 'boolean') {
          isOwner = json.isOwner
        }
      } else {
        fetchFailed = true
        fetchError = fetchError || `Gagal memuat unit bisnis (HTTP ${res.status})`
      }
    } catch (e: any) {
      fetchFailed = true
      fetchError = fetchError || e?.message || 'Gagal memuat unit bisnis dari server.'
    }
  }

  const combined = Array.from(bizMap.values())

  // If staff has explicit assignment rows or profile query failed yet combined is empty, treat as fetch failure
  if ((hasStaffAssignment && combined.length === 0) || (profileRes.error && combined.length === 0)) {
    fetchFailed = true
    fetchError = fetchError || 'Gagal memuat data unit bisnis yang ditugaskan.'
  }

  let activeBizId = profile?.active_business_id || combined[0]?.id || ''
  let selectedActiveBiz: any = null

  if (activeBizId) {
    const active = combined.find(b => b.id === activeBizId)
    if (active) {
      selectedActiveBiz = active
    } else if (!fetchFailed) {
      try {
        const { data: fallbackBiz, error: fallbackErr } = await supabase
          .from('businesses')
          .select('*')
          .eq('id', activeBizId)
          .maybeSingle()
        if (fallbackErr && combined.length === 0) {
          fetchFailed = true
          fetchError = fetchError || fallbackErr.message
        } else if (fallbackBiz) {
          selectedActiveBiz = fallbackBiz
          if (!combined.some(b => b.id === fallbackBiz.id)) {
            combined.push(fallbackBiz)
          }
        } else if (combined.length > 0) {
          selectedActiveBiz = combined[0]
          activeBizId = combined[0].id
        }
      } catch (e: any) {
        if (combined.length === 0) {
          fetchFailed = true
          fetchError = fetchError || e?.message || 'Gagal memuat unit bisnis aktif.'
        }
      }
    }
  } else if (combined.length > 0) {
    selectedActiveBiz = combined[0]
    activeBizId = combined[0].id
  }

  // Auto-heal missing active_business_id in profiles table if needed
  if (!fetchFailed && !profile?.active_business_id && selectedActiveBiz?.id) {
    supabase
      .from('profiles')
      .upsert({ id: userId, active_business_id: selectedActiveBiz.id }, { onConflict: 'id' })
      .then(({ error }) => {
        if (error) console.error('[userBusinessHelper] Auto-heal error:', error)
      })
  }

  // Resolve role and permissions for active business
  const targetBizId = activeBizId || selectedActiveBiz?.id
  const activeBs = bsRes.data?.find((item: any) => (item.businesses?.id === targetBizId || item.business_id === targetBizId))
  const isUserOwner = Boolean(ownedRes.data && ownedRes.data.some((b: any) => b.id === targetBizId))
  const isGlobalAdmin = profile?.role === 'admin' && isOwner
  const isBsAdmin = activeBs?.role === 'admin'
  const isUserAdmin = isGlobalAdmin || isBsAdmin || isUserOwner

  let resolvedRole = 'staff'
  let resolvedPerms: string[] = []

  if (isUserAdmin) {
    resolvedRole = 'admin'
    resolvedPerms = ['full_access']
  } else if (activeBs) {
    resolvedRole = activeBs.role || 'staff'
    resolvedPerms = Array.isArray(activeBs.permissions) ? activeBs.permissions : []
  } else if (ownedRes.data && ownedRes.data.length > 0) {
    resolvedRole = 'admin'
    resolvedPerms = ['full_access']
  }

  return {
    userProfile: profile,
    businesses: combined,
    activeBusiness: selectedActiveBiz,
    activeBusinessId: targetBizId || '',
    currentUserRole: resolvedRole,
    currentUserPermissions: resolvedPerms,
    isOwner,
    fetchFailed,
    fetchError,
    hasStaffAssignment,
  }
}
