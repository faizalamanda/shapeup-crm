import { NextResponse } from 'next/server'
import { getApiContext } from '@/lib/apiContext'
import { isPlatformSuperadmin } from '@/lib/platformAuth'
import { fetchAllSupabaseRows } from '@/lib/chunkedQueryHelper'

const ALLOWED_ACCOUNT_TYPES = new Set(['owner', 'staff', 'all'])
const ALLOWED_STATUSES = new Set(['all', 'active', 'setup', 'no_business', 'unverified', 'dormant'])
const ALLOWED_SORT_FIELDS = new Set([
  'registered_at',
  'last_active_at',
  'name',
  'business_name',
  'status',
  'orders_count',
  'gmv',
])

type StatusKey = 'active' | 'setup' | 'no_business' | 'unverified' | 'dormant'

const STATUS_RANK: Record<StatusKey, number> = {
  active: 1,
  setup: 2,
  no_business: 3,
  unverified: 4,
  dormant: 5,
}

export async function GET(req: Request) {
  try {
    const ctx = await getApiContext({ req, requireBusiness: false })
    if (ctx.error) return ctx.error

    const { user, supabaseAdmin } = ctx

    // 1. Strict Platform Superadmin check
    const { data: userProfile } = await supabaseAdmin
      .from('profiles')
      .select('email')
      .eq('id', user.id)
      .maybeSingle()

    const userEmail = user.email || userProfile?.email
    if (!isPlatformSuperadmin(userEmail)) {
      return NextResponse.json(
        { error: 'Akses ditolak: Hanya Pemilik Platform / Superadmin yang diizinkan mengakses data registrasi.' },
        { status: 403 }
      )
    }

    // 2. Parse & validate query params (Vercel safe)
    const { searchParams } = new URL(req.url)
    const range = searchParams.get('range') || '30'
    const parsedDays = parseInt(range, 10)
    const days = range === 'all' ? 3650 : Number.isFinite(parsedDays) && parsedDays > 0 ? parsedDays : 30

    const rawAccountType = (searchParams.get('accountType') || 'owner').toLowerCase()
    const accountType = ALLOWED_ACCOUNT_TYPES.has(rawAccountType) ? rawAccountType : 'owner'

    const rawStatus = (searchParams.get('status') || 'all').toLowerCase()
    const statusFilter = ALLOWED_STATUSES.has(rawStatus) ? rawStatus : 'all'

    const rawSearch = searchParams.get('search') || ''
    const search = rawSearch.replace(/[,()]/g, ' ').trim()

    const rawSortField = (searchParams.get('sortField') || 'registered_at').toLowerCase()
    const sortField = ALLOWED_SORT_FIELDS.has(rawSortField) ? rawSortField : 'registered_at'

    const rawSortOrder = (searchParams.get('sortOrder') || 'desc').toLowerCase()
    const sortOrder = rawSortOrder === 'asc' ? 'asc' : 'desc'

    const rawPage = parseInt(searchParams.get('page') || '1', 10)
    const page = Number.isFinite(rawPage) && rawPage > 0 ? rawPage : 1

    const rawLimit = parseInt(searchParams.get('limit') || '25', 10)
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(5000, rawLimit) : 25

    // 3. Fast-Path 1-RTT PostgreSQL RPC
    const { data: rpcPayload, error: rpcErr } = await supabaseAdmin.rpc(
      'get_platform_registered_customers',
      {
        p_days: days,
        p_account_type: accountType,
        p_status: statusFilter,
        p_search: search,
        p_sort_field: sortField,
        p_sort_order: sortOrder,
        p_page: page,
        p_limit: limit,
      }
    )

    if (!rpcErr && rpcPayload && typeof rpcPayload === 'object' && 'items' in rpcPayload) {
      return NextResponse.json(rpcPayload)
    }

    if (rpcErr) {
      console.warn(
        '[PlatformRegistrations] RPC get_platform_registered_customers unavailable, using deterministic fallback:',
        rpcErr.message
      )
    }

    // 4. Deterministic Fallback (when migration is not applied yet)
    const now = new Date()
    const startDateMs = now.getTime() - days * 24 * 60 * 60 * 1000
    const thirtyDaysAgoMs = now.getTime() - 30 * 24 * 60 * 60 * 1000

    const fetchAllAuthUsers = async () => {
      const allUsers: any[] = []
      let currentPage = 1
      const perPage = 1000
      while (true) {
        const { data, error } = await supabaseAdmin.auth.admin.listUsers({
          page: currentPage,
          perPage,
        })
        if (error) {
          console.error('[PlatformRegistrations] listUsers error:', error)
          break
        }
        const batch = data?.users || []
        allUsers.push(...batch)
        if (batch.length < perPage) break
        currentPage++
      }
      return allUsers
    }

    const [authUsers, profiles, businesses, staffRows, orders, posShifts] = await Promise.all([
      fetchAllAuthUsers(),
      fetchAllSupabaseRows<Record<string, any>>((from, to) =>
        supabaseAdmin
          .from('profiles')
          .select('*')
          .order('id', { ascending: true })
          .range(from, to)
      ),
      fetchAllSupabaseRows<{ id: string; name: string; created_at: string; owner_id: string | null }>((from, to) =>
        supabaseAdmin
          .from('businesses')
          .select('id, name, created_at, owner_id')
          .order('created_at', { ascending: true })
          .order('id', { ascending: true })
          .range(from, to)
      ),
      fetchAllSupabaseRows<{ business_id: string; profile_id: string; created_at?: string | null }>((from, to) =>
        supabaseAdmin
          .from('business_staff')
          .select('business_id, profile_id, created_at')
          .order('id', { ascending: true })
          .range(from, to)
      ).catch(() => []),
      fetchAllSupabaseRows<{
        id: string
        business_id: string | null
        user_id: string | null
        grand_total: number | string | null
        status: string | null
        order_date: string | null
        order_date_utc: string | null
        created_at: string | null
      }>((from, to) =>
        supabaseAdmin
          .from('orders')
          .select('id, business_id, user_id, grand_total, status, order_date, order_date_utc, created_at')
          .neq('status', 'cancelled')
          .order('created_at', { ascending: false })
          .order('id', { ascending: true })
          .range(from, to)
      ),
      fetchAllSupabaseRows<{ user_id: string | null; opened_at: string | null; closed_at: string | null }>((from, to) =>
        supabaseAdmin
          .from('pos_shifts')
          .select('user_id, opened_at, closed_at')
          .order('id', { ascending: true })
          .range(from, to)
      ).catch(() => []),
    ])

    const profileMap = new Map<string, Record<string, any>>()
    profiles.forEach(p => {
      if (p?.id) profileMap.set(p.id, p)
    })

    const bizById = new Map<string, { id: string; name: string; created_at: string; owner_id: string | null }>()
    businesses.forEach(b => bizById.set(b.id, b))

    // Aggregate orders per business and per direct user_id
    const bizOrderAgg = new Map<string, { ordersCount: number; gmv: number; lastOrderMs: number | null }>()
    const userDirectOrderAgg = new Map<string, { ordersCount: number; gmv: number; lastOrderMs: number | null }>()

    orders.forEach(o => {
      const gmvVal = Math.max(0, Number(o.grand_total) || 0)
      const tsStr = o.created_at || o.order_date_utc || o.order_date
      const tsMs = tsStr ? new Date(tsStr).getTime() : null

      if (o.business_id) {
        const cur = bizOrderAgg.get(o.business_id) || { ordersCount: 0, gmv: 0, lastOrderMs: null }
        cur.ordersCount += 1
        cur.gmv += gmvVal
        if (tsMs && (!cur.lastOrderMs || tsMs > cur.lastOrderMs)) cur.lastOrderMs = tsMs
        bizOrderAgg.set(o.business_id, cur)
      }

      if (o.user_id) {
        const cur = userDirectOrderAgg.get(o.user_id) || { ordersCount: 0, gmv: 0, lastOrderMs: null }
        cur.ordersCount += 1
        cur.gmv += gmvVal
        if (tsMs && (!cur.lastOrderMs || tsMs > cur.lastOrderMs)) cur.lastOrderMs = tsMs
        userDirectOrderAgg.set(o.user_id, cur)
      }
    })

    // Aggregate owned businesses per owner_id
    const ownerBizAgg = new Map<
      string,
      {
        names: string[]
        lastBizCreatedMs: number | null
        ordersCount: number
        gmv: number
        lastOrderMs: number | null
      }
    >()
    businesses.forEach(b => {
      if (!b.owner_id) return
      const cur = ownerBizAgg.get(b.owner_id) || {
        names: [],
        lastBizCreatedMs: null,
        ordersCount: 0,
        gmv: 0,
        lastOrderMs: null,
      }
      const cleanName = (b.name || '').trim() || 'Toko Tanpa Nama'
      cur.names.push(cleanName)
      const createdMs = b.created_at ? new Date(b.created_at).getTime() : null
      if (createdMs && (!cur.lastBizCreatedMs || createdMs > cur.lastBizCreatedMs)) {
        cur.lastBizCreatedMs = createdMs
      }
      const bo = bizOrderAgg.get(b.id)
      if (bo) {
        cur.ordersCount += bo.ordersCount
        cur.gmv += bo.gmv
        if (bo.lastOrderMs && (!cur.lastOrderMs || bo.lastOrderMs > cur.lastOrderMs)) {
          cur.lastOrderMs = bo.lastOrderMs
        }
      }
      ownerBizAgg.set(b.owner_id, cur)
    })

    // Aggregate staff businesses per profile_id
    const staffBizAgg = new Map<string, { names: string[] }>()
    staffRows.forEach(sr => {
      if (!sr.profile_id || !sr.business_id) return
      const b = bizById.get(sr.business_id)
      if (!b) return
      const cur = staffBizAgg.get(sr.profile_id) || { names: [] }
      const cleanName = (b.name || '').trim() || 'Toko Tanpa Nama'
      if (!cur.names.includes(cleanName)) cur.names.push(cleanName)
      staffBizAgg.set(sr.profile_id, cur)
    })

    // Aggregate pos_shifts per user_id
    const shiftAgg = new Map<string, number>()
    posShifts.forEach(ps => {
      if (!ps.user_id) return
      const openMs = ps.opened_at ? new Date(ps.opened_at).getTime() : 0
      const closeMs = ps.closed_at ? new Date(ps.closed_at).getTime() : 0
      const latest = Math.max(openMs, closeMs)
      if (latest > (shiftAgg.get(ps.user_id) || 0)) {
        shiftAgg.set(ps.user_id, latest)
      }
    })

    const allRows = authUsers
      .filter(u => !u.deleted_at)
      .map(u => {
        const prof = profileMap.get(u.id)
        const ownerAgg = ownerBizAgg.get(u.id)
        const staffAgg = staffBizAgg.get(u.id)
        const directOrders = userDirectOrderAgg.get(u.id)

        const ownedCount = ownerAgg?.names.length || 0
        const staffCount = staffAgg?.names.length || 0
        const rowAccountType: 'owner' | 'staff' = ownedCount === 0 && staffCount > 0 ? 'staff' : 'owner'

        const businessCount = ownedCount > 0 ? ownedCount : staffCount
        const businessNames = ownedCount > 0 ? ownerAgg!.names : staffAgg?.names || []
        const primaryBusinessName = businessNames[0] || null

        const ordersCount = ownedCount > 0 ? ownerAgg!.ordersCount : directOrders?.ordersCount || 0
        const gmv = ownedCount > 0 ? ownerAgg!.gmv : directOrders?.gmv || 0

        const email = u.email || prof?.email || ''
        const name =
          (prof?.full_name && String(prof.full_name).trim()) ||
          (u.user_metadata?.full_name && String(u.user_metadata.full_name).trim()) ||
          (u.user_metadata?.name && String(u.user_metadata.name).trim()) ||
          (email ? email.split('@')[0] : 'Pengguna')

        const registeredAt = u.created_at
        const registeredMs = registeredAt ? new Date(registeredAt).getTime() : 0
        const emailConfirmedAt = u.email_confirmed_at || null
        const isEmailConfirmed = Boolean(emailConfirmedAt)

        const profileLastActiveMs = prof?.last_active_at ? new Date(prof.last_active_at).getTime() : 0
        const lastOrderMs = Math.max(ownerAgg?.lastOrderMs || 0, directOrders?.lastOrderMs || 0)
        const lastShiftMs = shiftAgg.get(u.id) || 0
        const lastSignInMs = u.last_sign_in_at ? new Date(u.last_sign_in_at).getTime() : 0
        const lastBizCreatedMs = ownerAgg?.lastBizCreatedMs || 0

        const maxActiveMs = Math.max(
          profileLastActiveMs,
          lastOrderMs,
          lastShiftMs,
          lastSignInMs,
          lastBizCreatedMs
        )

        let lastActiveAt: string | null = null
        let lastActiveSource: string | null = null
        if (maxActiveMs > 0) {
          lastActiveAt = new Date(maxActiveMs).toISOString()
          if (profileLastActiveMs === maxActiveMs) lastActiveSource = 'Aktivitas App'
          else if (lastOrderMs === maxActiveMs) lastActiveSource = 'Transaksi'
          else if (lastShiftMs === maxActiveMs) lastActiveSource = 'Shift POS'
          else if (lastSignInMs === maxActiveMs) lastActiveSource = 'Login'
          else if (lastBizCreatedMs === maxActiveMs) lastActiveSource = 'Buat Toko'
          else lastActiveSource = 'Aktivitas'
        }

        let rowStatus: StatusKey = 'dormant'
        if (!isEmailConfirmed) {
          rowStatus = 'unverified'
        } else if (rowAccountType === 'owner' && businessCount === 0) {
          rowStatus = 'no_business'
        } else if (
          (businessCount > 0 || rowAccountType === 'staff') &&
          ordersCount > 0 &&
          maxActiveMs >= thirtyDaysAgoMs
        ) {
          rowStatus = 'active'
        } else if (
          (businessCount > 0 || rowAccountType === 'staff') &&
          ordersCount === 0 &&
          (maxActiveMs || registeredMs) >= thirtyDaysAgoMs
        ) {
          rowStatus = 'setup'
        }

        return {
          id: u.id,
          name,
          email,
          accountType: rowAccountType,
          registeredAt,
          emailConfirmedAt,
          isEmailConfirmed,
          lastSignInAt: u.last_sign_in_at || null,
          lastActiveAt,
          lastActiveSource,
          businessCount,
          primaryBusinessName,
          businessNames,
          ordersCount,
          gmv,
          status: rowStatus,
          _registeredMs: registeredMs,
          _lastActiveMs: maxActiveMs,
        }
      })

    const searchLower = search.toLowerCase()
    const periodAndSearchRows = allRows.filter(r => {
      if (days < 3650 && r._registeredMs < startDateMs) return false
      if (searchLower) {
        const hayName = (r.name || '').toLowerCase()
        const hayEmail = (r.email || '').toLowerCase()
        const hayBiz = r.businessNames.join(' ').toLowerCase()
        if (!hayName.includes(searchLower) && !hayEmail.includes(searchLower) && !hayBiz.includes(searchLower)) {
          return false
        }
      }
      return true
    })

    const ownerCount = periodAndSearchRows.filter(r => r.accountType === 'owner').length
    const staffCount = periodAndSearchRows.filter(r => r.accountType === 'staff').length

    const accountTypeRows =
      accountType === 'all'
        ? periodAndSearchRows
        : periodAndSearchRows.filter(r => r.accountType === accountType)

    const summary = {
      totalRegistered: accountTypeRows.length,
      active: accountTypeRows.filter(r => r.status === 'active').length,
      setup: accountTypeRows.filter(r => r.status === 'setup').length,
      noBusiness: accountTypeRows.filter(r => r.status === 'no_business').length,
      unverified: accountTypeRows.filter(r => r.status === 'unverified').length,
      dormant: accountTypeRows.filter(r => r.status === 'dormant').length,
      ownerCount,
      staffCount,
    }

    const statusRows =
      statusFilter === 'all'
        ? accountTypeRows
        : accountTypeRows.filter(r => r.status === statusFilter)

    const dir = sortOrder === 'asc' ? 1 : -1
    statusRows.sort((a, b) => {
      let cmp = 0
      switch (sortField) {
        case 'registered_at':
          cmp = a._registeredMs - b._registeredMs
          break
        case 'last_active_at':
          if (!a._lastActiveMs && !b._lastActiveMs) cmp = 0
          else if (!a._lastActiveMs) return 1
          else if (!b._lastActiveMs) return -1
          else cmp = a._lastActiveMs - b._lastActiveMs
          break
        case 'name':
          cmp = (a.name || '').localeCompare(b.name || '', 'id', { sensitivity: 'base' })
          break
        case 'business_name':
          if (!a.primaryBusinessName && !b.primaryBusinessName) cmp = 0
          else if (!a.primaryBusinessName) return 1
          else if (!b.primaryBusinessName) return -1
          else cmp = a.primaryBusinessName.localeCompare(b.primaryBusinessName, 'id', { sensitivity: 'base' })
          break
        case 'status':
          cmp = STATUS_RANK[a.status] - STATUS_RANK[b.status]
          break
        case 'orders_count':
          cmp = a.ordersCount - b.ordersCount
          break
        case 'gmv':
          cmp = a.gmv - b.gmv
          break
      }
      if (cmp !== 0) return cmp * dir
      if (b._registeredMs !== a._registeredMs) return b._registeredMs - a._registeredMs
      return a.id.localeCompare(b.id)
    })

    const total = statusRows.length
    const totalPages = Math.max(1, Math.ceil(total / limit))
    const safePage = Math.min(page, totalPages)
    const offset = (safePage - 1) * limit
    const items = statusRows.slice(offset, offset + limit).map(({ _registeredMs, _lastActiveMs, ...rest }) => rest)

    return NextResponse.json({
      summary,
      items,
      pagination: {
        page: safePage,
        limit,
        total,
        totalPages,
      },
      serverTime: now.toISOString(),
    })
  } catch (error: any) {
    console.error('[PlatformRegistrations] Internal error:', error)
    return NextResponse.json(
      { error: 'Gagal memuat daftar registrasi customer: ' + (error?.message || 'Unknown error') },
      { status: 500 }
    )
  }
}

