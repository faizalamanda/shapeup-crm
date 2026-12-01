import { getApiContext } from '@/lib/apiContext'
import { NextResponse } from 'next/server'

export const preferredRegion = 'sin1'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID_RE.test(v)

// Fast-path in-memory role cache (TTL 30s) to avoid redundant DB queries per request
const roleCache = new Map<string, { data: any; expiresAt: number }>()
const ROLE_CACHE_TTL = 30_000 // 30 seconds

// Helper to verify caller is Owner or Admin of the active business
async function checkShiftUserRole(businessId: string, userId: string, adminClient: any) {
  const cacheKey = `${businessId}:${userId}`
  const cached = roleCache.get(cacheKey)
  if (cached && Date.now() < cached.expiresAt) {
    return cached.data
  }

  const [bizRes, staffRes] = await Promise.all([
    adminClient.from('businesses').select('id, owner_id').eq('id', businessId).maybeSingle(),
    adminClient.from('business_staff').select('role, permissions').eq('business_id', businessId).eq('profile_id', userId).maybeSingle()
  ])

  const isOwner = bizRes.data?.owner_id === userId
  const staffRole = staffRes.data?.role
  const staffPerms: string[] = Array.isArray(staffRes.data?.permissions) ? staffRes.data.permissions : []
  const isAdmin = isOwner || staffRole === 'admin' || staffPerms.includes('full_access')
  const result = { isOwner, isAdmin, staffRole, staffPerms, ownerId: bizRes.data?.owner_id }

  roleCache.set(cacheKey, { data: result, expiresAt: Date.now() + ROLE_CACHE_TTL })
  return result
}

// Helper: Calculate running cash balance and metrics for given shift IDs
async function calculateShiftMetrics(supabase: any, shiftIds: string[]) {
  const metricsMap = new Map<string, {
    cash_sales: number
    non_cash_sales: number
    cash_refunds: number
    cash_in: number
    cash_out: number
    total_transactions: number
  }>()

  if (!shiftIds || shiftIds.length === 0) return metricsMap

  shiftIds.forEach((id) => {
    metricsMap.set(id, {
      cash_sales: 0,
      non_cash_sales: 0,
      cash_refunds: 0,
      cash_in: 0,
      cash_out: 0,
      total_transactions: 0
    })
  })

  // 1 & 2. Concurrently fetch payments and movements in parallel
  const [{ data: payments }, { data: movements }] = await Promise.all([
    supabase
      .from('order_payments')
      .select('shift_id, amount, payment_method, payment_kind')
      .in('shift_id', shiftIds),
    supabase
      .from('pos_shift_movements')
      .select('shift_id, amount, type, status, note')
      .in('shift_id', shiftIds)
  ])

  if (payments) {
    for (const p of payments) {
      const metric = metricsMap.get(p.shift_id)
      if (!metric) continue

      const amt = Number(p.amount) || 0
      const method = String(p.payment_method || '').toLowerCase()
      const isCash = method.includes('cash') || method.includes('tunai')
      const isOutbound = p.payment_kind === 'refund' || p.payment_kind === 'void'

      if (isCash) {
        if (isOutbound) {
          metric.cash_refunds += amt
        } else {
          metric.cash_sales += amt
          metric.total_transactions += 1
        }
      } else {
        if (!isOutbound) {
          metric.non_cash_sales += amt
          metric.total_transactions += 1
        }
      }
    }
  }

  if (movements) {
    for (const m of movements) {
      const isVoided = m.status === 'voided' || (typeof m.note === 'string' && m.note.startsWith('[VOID'))
      if (isVoided) continue

      const metric = metricsMap.get(m.shift_id)
      if (!metric) continue
      const amt = Number(m.amount) || 0
      if (m.type === 'cash_in') metric.cash_in += amt
      else if (m.type === 'cash_out') metric.cash_out += amt
    }
  }

  return metricsMap
}

// GET /api/pos/shifts - Get active open shift or monitoring list
export async function GET(req: Request) {
  try {
    const ctx = await getApiContext({ req })
    if (ctx.error) return ctx.error
    const { user, businessId, supabase, supabaseAdmin } = ctx

    // Verify user role in this business (Owner, Admin, or Staff)
    const { isAdmin } = await checkShiftUserRole(businessId, user.id, supabaseAdmin)

    const { searchParams } = new URL(req.url)
    const mode = searchParams.get('mode') // 'hub', 'monitoring', 'history', 'shift_details' or default

    // ─── Mode: Consolidated POS Hub (Instant Single-Roundtrip Bundle) ───────────
    if (mode === 'hub') {
      const limitVal = Math.min(Math.max(parseInt(searchParams.get('limit') || '15', 10) || 15, 1), 60)
      const offsetVal = Math.max(parseInt(searchParams.get('offset') || '0', 10) || 0, 0)
      const filterStatus = searchParams.get('status') // 'all', 'closed', 'open'
      const filterCashierId = searchParams.get('cashier_id') || searchParams.get('user_id')

      let shiftQuery = supabase
        .from('pos_shifts')
        .select('*', { count: 'exact' })
        .eq('business_id', businessId)
        .order('opened_at', { ascending: false })
        .range(offsetVal, offsetVal + limitVal - 1)

      if (!isAdmin) {
        shiftQuery = shiftQuery.eq('user_id', user.id)
      } else if (filterCashierId && isUuid(filterCashierId) && filterCashierId !== 'all') {
        shiftQuery = shiftQuery.eq('user_id', filterCashierId)
      }

      if (filterStatus && filterStatus !== 'all') {
        shiftQuery = shiftQuery.eq('status', filterStatus)
      }

      // Parallel fetch of all primary and secondary POS Hub datasets in one roundtrip
      const [
        profileRes,
        activeShiftRes,
        historyRes,
        monitoringRes,
        accountsRes,
        registersRes,
        cashiersRawRes
      ] = await Promise.all([
        supabase
          .from('profiles')
          .select('full_name')
          .eq('id', user.id)
          .maybeSingle(),
        supabase
          .from('pos_shifts')
          .select('*')
          .eq('business_id', businessId)
          .eq('user_id', user.id)
          .eq('status', 'open')
          .order('opened_at', { ascending: false })
          .maybeSingle(),
        shiftQuery,
        isAdmin
          ? supabase
              .from('pos_shifts')
              .select('*')
              .eq('business_id', businessId)
              .eq('status', 'open')
              .order('opened_at', { ascending: false })
          : Promise.resolve({ data: [] }),
        supabase
          .from('accounts')
          .select('id, name, code, type')
          .eq('business_id', businessId)
          .eq('type', 'ASSET')
          .order('code', { ascending: true }),
        supabase
          .from('pos_registers')
          .select('*')
          .eq('business_id', businessId)
          .order('name', { ascending: true }),
        isAdmin
          ? Promise.all([
              supabaseAdmin
                .from('business_staff')
                .select('profile_id, profile:profiles(id, full_name, email)')
                .eq('business_id', businessId),
              supabaseAdmin
                .from('businesses')
                .select('owner_id, profiles:owner_id(id, full_name, email)')
                .eq('id', businessId)
                .maybeSingle()
            ])
          : Promise.resolve(null)
      ])

      const activeShift = activeShiftRes?.data || null
      const historyList = historyRes?.data || []
      const monitorList = (monitoringRes?.data as any[]) || []

      // Collect all distinct shift IDs across active, history, and monitoring for a single batch query
      const allShiftIds = new Set<string>()
      if (activeShift?.id) allShiftIds.add(activeShift.id)
      historyList.forEach((s: any) => allShiftIds.add(s.id))
      monitorList.forEach((s: any) => allShiftIds.add(s.id))

      // Single batched calculation of metrics
      const metricsMap = await calculateShiftMetrics(supabase, Array.from(allShiftIds))

      // Enrich active shift
      let enrichedActiveShift = null
      if (activeShift) {
        const m = metricsMap.get(activeShift.id) || {
          cash_sales: 0,
          non_cash_sales: 0,
          cash_refunds: 0,
          cash_in: 0,
          cash_out: 0,
          total_transactions: 0
        }
        const initialCash = Number(activeShift.initial_cash || 0)
        const currentDrawerCash = initialCash + m.cash_sales - m.cash_refunds + m.cash_in - m.cash_out

        enrichedActiveShift = {
          ...activeShift,
          calculated_expected_cash: currentDrawerCash,
          calculated_cash_sales: m.cash_sales,
          calculated_non_cash_sales: m.non_cash_sales,
          calculated_cash_refunds: m.cash_refunds,
          calculated_cash_in: m.cash_in,
          calculated_cash_out: m.cash_out,
          total_transactions: m.total_transactions,
          metrics: {
            ...m,
            initial_cash: initialCash,
            current_drawer_cash: currentDrawerCash,
            total_sales: m.cash_sales + m.non_cash_sales
          }
        }
      }

      // Enrich history list
      const enrichedHistory = historyList.map((s: any) => {
        const m = metricsMap.get(s.id) || {
          cash_sales: 0,
          non_cash_sales: 0,
          cash_refunds: 0,
          cash_in: 0,
          cash_out: 0,
          total_transactions: 0
        }
        const initialCash = Number(s.initial_cash || 0)
        const currentDrawerCash = initialCash + m.cash_sales - m.cash_refunds + m.cash_in - m.cash_out
        const totalSales = m.cash_sales + m.non_cash_sales

        return {
          ...s,
          metrics: {
            ...m,
            initial_cash: initialCash,
            current_drawer_cash: currentDrawerCash,
            total_sales: totalSales
          }
        }
      })

      // Enrich monitoring list
      const enrichedMonitoring = monitorList.map((s: any) => {
        const m = metricsMap.get(s.id) || {
          cash_sales: 0,
          non_cash_sales: 0,
          cash_refunds: 0,
          cash_in: 0,
          cash_out: 0,
          total_transactions: 0
        }
        const initialCash = Number(s.initial_cash || 0)
        const currentDrawerCash = initialCash + m.cash_sales - m.cash_refunds + m.cash_in - m.cash_out

        return {
          ...s,
          metrics: {
            ...m,
            initial_cash: initialCash,
            current_drawer_cash: currentDrawerCash,
            total_sales: m.cash_sales + m.non_cash_sales
          }
        }
      })

      // Process cashiers list
      let cashiersList: Array<{ id: string; name: string }> = []
      if (cashiersRawRes && Array.isArray(cashiersRawRes)) {
        const [staffListRes, ownerRes] = cashiersRawRes
        const cashierMap = new Map<string, string>()
        if (ownerRes?.data?.profiles) {
          const o = ownerRes.data.profiles as any
          cashierMap.set(o.id, `${o.full_name || o.email || 'Owner'} (Owner)`)
        }
        if (staffListRes?.data) {
          staffListRes.data.forEach((st: any) => {
            const p = st.profile
            if (p?.id) cashierMap.set(p.id, p.full_name || p.email || 'Staf')
          })
        }
        cashiersList = Array.from(cashierMap.entries()).map(([id, name]) => ({ id, name }))
      }

      const totalCount = historyRes?.count || 0

      return NextResponse.json({
        success: true,
        activeShift: enrichedActiveShift,
        cashierName: profileRes?.data?.full_name || user.user_metadata?.full_name || 'Kasir',
        accounts: accountsRes?.data || [],
        posRegisters: registersRes?.data || [],
        history: {
          shifts: enrichedHistory,
          totalCount,
          hasMore: (offsetVal + historyList.length) < totalCount,
          cashiers: cashiersList
        },
        monitoring: {
          activeShifts: enrichedMonitoring,
          totalActiveCount: enrichedMonitoring.length,
          totalDrawerCash: enrichedMonitoring.reduce((acc: number, s: any) => acc + (s.metrics?.current_drawer_cash || 0), 0)
        },
        isAdmin
      })
    }

    // ─── Mode: Manager Live Monitoring of All Active Shifts ─────────────────────
    if (mode === 'monitoring') {
      // Least Privilege: Only Manager/Admin/Owner can access live drawer monitoring across all registers
      if (!isAdmin) {
        return NextResponse.json({
          success: true,
          activeShifts: [],
          totalActiveCount: 0,
          totalDrawerCash: 0
        })
      }

      const { data: openShifts, error: monitorErr } = await supabase
        .from('pos_shifts')
        .select('*')
        .eq('business_id', businessId)
        .eq('status', 'open')
        .order('opened_at', { ascending: false })

      if (monitorErr) {
        return NextResponse.json({ error: monitorErr.message }, { status: 500 })
      }

      const activeList = openShifts || []
      const shiftIds = activeList.map((s: any) => s.id)
      const metricsMap = await calculateShiftMetrics(supabase, shiftIds)

      const enrichedShifts = activeList.map((s: any) => {
        const m = metricsMap.get(s.id) || {
          cash_sales: 0,
          non_cash_sales: 0,
          cash_refunds: 0,
          cash_in: 0,
          cash_out: 0,
          total_transactions: 0
        }
        const initialCash = Number(s.initial_cash || 0)
        const currentDrawerCash = initialCash + m.cash_sales - m.cash_refunds + m.cash_in - m.cash_out

        return {
          ...s,
          metrics: {
            ...m,
            initial_cash: initialCash,
            current_drawer_cash: currentDrawerCash,
            total_sales: m.cash_sales + m.non_cash_sales
          }
        }
      })

      return NextResponse.json({
        success: true,
        activeShifts: enrichedShifts,
        totalActiveCount: enrichedShifts.length,
        totalDrawerCash: enrichedShifts.reduce((acc, s) => acc + s.metrics.current_drawer_cash, 0)
      })
    }

    // ─── Mode: Cashier Historical Shifts (Shift Ledger) ─────────────────────────
    if (mode === 'history') {
      const limitVal = Math.min(Math.max(parseInt(searchParams.get('limit') || '15', 10) || 15, 1), 60)
      const offsetVal = Math.max(parseInt(searchParams.get('offset') || '0', 10) || 0, 0)
      const filterStatus = searchParams.get('status') // 'all', 'closed', 'open'
      const filterCashierId = searchParams.get('cashier_id') || searchParams.get('user_id')

      let shiftQuery = supabase
        .from('pos_shifts')
        .select('*', { count: 'exact' })
        .eq('business_id', businessId)
        .order('opened_at', { ascending: false })
        .range(offsetVal, offsetVal + limitVal - 1)

      // Scope by role: Admin sees all shifts or filters by cashier; Staff is strictly restricted to own shifts
      if (!isAdmin) {
        shiftQuery = shiftQuery.eq('user_id', user.id)
      } else if (filterCashierId && isUuid(filterCashierId) && filterCashierId !== 'all') {
        shiftQuery = shiftQuery.eq('user_id', filterCashierId)
      }

      if (filterStatus && filterStatus !== 'all') {
        shiftQuery = shiftQuery.eq('status', filterStatus)
      }

      const { data: pastShifts, error: historyErr, count: totalCount } = await shiftQuery
      if (historyErr) {
        return NextResponse.json({ error: historyErr.message }, { status: 500 })
      }

      const shiftList = pastShifts || []
      const shiftIds = shiftList.map((s: any) => s.id)
      const metricsMap = await calculateShiftMetrics(supabase, shiftIds)

      const enrichedHistory = shiftList.map((s: any) => {
        const m = metricsMap.get(s.id) || {
          cash_sales: 0,
          non_cash_sales: 0,
          cash_refunds: 0,
          cash_in: 0,
          cash_out: 0,
          total_transactions: 0
        }
        const initialCash = Number(s.initial_cash || 0)
        const currentDrawerCash = initialCash + m.cash_sales - m.cash_refunds + m.cash_in - m.cash_out
        const totalSales = m.cash_sales + m.non_cash_sales

        return {
          ...s,
          metrics: {
            ...m,
            initial_cash: initialCash,
            current_drawer_cash: currentDrawerCash,
            total_sales: totalSales
          }
        }
      })

      // If Admin, also retrieve available cashiers list for convenient UI filtering
      let cashiersList: Array<{ id: string; name: string }> = []
      if (isAdmin) {
        try {
          const [staffListRes, ownerRes] = await Promise.all([
            supabaseAdmin
              .from('business_staff')
              .select('profile_id, profile:profiles(id, full_name, email)')
              .eq('business_id', businessId),
            supabaseAdmin
              .from('businesses')
              .select('owner_id, profiles:owner_id(id, full_name, email)')
              .eq('id', businessId)
              .maybeSingle()
          ])

          const cashierMap = new Map<string, string>()
          if (ownerRes.data?.profiles) {
            const o = ownerRes.data.profiles as any
            cashierMap.set(o.id, `${o.full_name || o.email || 'Owner'} (Owner)`)
          }
          if (staffListRes.data) {
            staffListRes.data.forEach((s: any) => {
              const p = s.profile
              if (p?.id) cashierMap.set(p.id, p.full_name || p.email || 'Staf')
            })
          }
          cashiersList = Array.from(cashierMap.entries()).map(([id, name]) => ({ id, name }))
        } catch (e) {
          console.error('[pos/shifts] Error fetching cashiers list:', e)
        }
      }

      const totalNum = totalCount || 0
      return NextResponse.json({
        success: true,
        shifts: enrichedHistory,
        totalCount: totalNum,
        hasMore: (offsetVal + shiftList.length) < totalNum,
        isAdmin,
        cashiers: cashiersList
      })
    }

    // ─── Mode: Specific Shift Details & Encapsulated Orders ─────────────────────
    if (mode === 'shift_details') {
      const shiftId = searchParams.get('shift_id')
      if (!isUuid(shiftId)) {
        return NextResponse.json({ error: 'shift_id tidak valid' }, { status: 400 })
      }

      // 1. Initial queries
      const [
        { data: shiftData, error: shiftErr },
        { data: initialOrdersData, error: ordersErr },
        { data: movementsData, error: movErr },
        { data: paymentsData, error: payErr }
      ] = await Promise.all([
        supabase
          .from('pos_shifts')
          .select('*')
          .eq('id', shiftId)
          .eq('business_id', businessId)
          .maybeSingle(),
        supabase
          .from('orders')
          .select(`
            id,
            business_id,
            order_number,
            created_at,
            grand_total,
            total_qty,
            status,
            payment_status,
            amount_paid,
            returned_total,
            exchanged_in_total,
            discount_amount,
            payment_method,
            raw_source_data,
            items_json,
            shift_id,
            customer:customers(name, phone)
          `)
          .eq('shift_id', shiftId)
          .eq('business_id', businessId)
          .order('created_at', { ascending: false }),
        supabase
          .from('pos_shift_movements')
          .select('*')
          .eq('shift_id', shiftId)
          .eq('business_id', businessId)
          .order('created_at', { ascending: true }),
        supabase
          .from('order_payments')
          .select('*')
          .eq('shift_id', shiftId)
          .order('created_at', { ascending: true })
      ])

      if (shiftErr || !shiftData) {
        return NextResponse.json({ error: 'Shift tidak ditemukan' }, { status: 404 })
      }

      // Least Privilege: Staff can only inspect their own shift details; Admin/Owner can audit all shifts
      if (!isAdmin && shiftData.user_id !== user.id) {
        return NextResponse.json({ error: 'Akses ditolak. Anda hanya dapat melihat rincian sesi shift Anda sendiri.' }, { status: 403 })
      }

      // 2. Cross-Shift Resolution: Include orders where payments/refunds occurred in this shift
      let combinedOrders = initialOrdersData || []
      const existingOrderIds = new Set(combinedOrders.map((o: any) => o.id))
      const paymentOrderIds = (paymentsData || []).map((p: any) => p.order_id).filter(Boolean)
      const missingOrderIds = paymentOrderIds.filter((id: string) => !existingOrderIds.has(id))

      if (missingOrderIds.length > 0) {
        const { data: crossOrders } = await supabase
          .from('orders')
          .select(`
            id,
            business_id,
            order_number,
            created_at,
            grand_total,
            total_qty,
            status,
            payment_status,
            amount_paid,
            returned_total,
            exchanged_in_total,
            discount_amount,
            payment_method,
            raw_source_data,
            items_json,
            shift_id,
            customer:customers(name, phone)
          `)
          .in('id', missingOrderIds)
          .eq('business_id', businessId)

        if (crossOrders && crossOrders.length > 0) {
          combinedOrders = [...combinedOrders, ...crossOrders]
        }
      }

      // 3. World-Class Tender Breakdown Calculation (Audited Separation)
      const tenderBreakdown = {
        cash: { amount: 0, count: 0 },
        qris: { amount: 0, count: 0 },
        card: { amount: 0, count: 0 },
        other: { amount: 0, count: 0 },
        cash_sales: 0,
        cash_ar_collections: 0,
        cash_refunds: 0
      }

      const initialOrderIdsSet = new Set((initialOrdersData || []).map((o: any) => o.id))

      if (paymentsData) {
        for (const p of paymentsData) {
          if (p.payment_kind === 'void') continue
          const amt = Number(p.amount) || 0
          const isOutbound = p.payment_kind === 'refund'
          const method = String(p.payment_method || '').toLowerCase()
          const isCash = method.includes('cash') || method.includes('tunai')

          if (isCash) {
            if (isOutbound) {
              tenderBreakdown.cash_refunds += amt
              tenderBreakdown.cash.amount -= amt
            } else {
              tenderBreakdown.cash.amount += amt
              tenderBreakdown.cash.count += 1
              const isDirectShiftSale = initialOrderIdsSet.has(p.order_id)
              if (isDirectShiftSale) {
                tenderBreakdown.cash_sales += amt
              } else {
                tenderBreakdown.cash_ar_collections += amt
              }
            }
          } else if (method.includes('qris')) {
            tenderBreakdown.qris.amount += isOutbound ? -amt : amt
            if (!isOutbound) tenderBreakdown.qris.count += 1
          } else if (method.includes('card') || method.includes('edc') || method.includes('debit') || method.includes('credit')) {
            tenderBreakdown.card.amount += isOutbound ? -amt : amt
            if (!isOutbound) tenderBreakdown.card.count += 1
          } else {
            tenderBreakdown.other.amount += isOutbound ? -amt : amt
            if (!isOutbound) tenderBreakdown.other.count += 1
          }
        }
      }

      // Format customer & enrich with cross-shift indicator
      const formattedOrders = combinedOrders.map((o: any) => {
        const isCrossShift = o.shift_id !== shiftId
        const orderPays = (paymentsData || []).filter((p: any) => p.order_id === o.id)
        const shiftNetTender = orderPays.reduce((sum: number, p: any) => {
          if (p.payment_kind === 'refund') return sum - Number(p.amount || 0)
          if (p.payment_kind === 'payment') return sum + Number(p.amount || 0)
          return sum
        }, 0)

        return {
          ...o,
          is_cross_shift: isCrossShift,
          shift_net_tender: shiftNetTender,
          customer: Array.isArray(o.customer) ? o.customer[0] : o.customer
        }
      })

      return NextResponse.json({
        success: true,
        shift: shiftData,
        orders: formattedOrders,
        movements: movementsData || [],
        payments: paymentsData || [],
        tenderBreakdown
      })
    }

    // ─── Default Mode: Cashier Active Shift ─────────────────────────────────────
    const { data: profile } = await supabase
      .from('profiles')
      .select('full_name')
      .eq('id', user.id)
      .maybeSingle()

    const { data: activeShift, error: shiftErr } = await supabase
      .from('pos_shifts')
      .select('*')
      .eq('business_id', businessId)
      .eq('user_id', user.id)
      .eq('status', 'open')
      .order('opened_at', { ascending: false })
      .maybeSingle()

    if (shiftErr && !shiftErr.message?.includes('does not exist')) {
      return NextResponse.json({ error: shiftErr.message }, { status: 500 })
    }

    let enrichedShift = activeShift || null
    if (activeShift) {
      const metricsMap = await calculateShiftMetrics(supabase, [activeShift.id])
      const m = metricsMap.get(activeShift.id) || {
        cash_sales: 0,
        non_cash_sales: 0,
        cash_refunds: 0,
        cash_in: 0,
        cash_out: 0,
        total_transactions: 0
      }
      const initialCash = Number(activeShift.initial_cash || 0)
      const currentDrawerCash = initialCash + m.cash_sales - m.cash_refunds + m.cash_in - m.cash_out

      enrichedShift = {
        ...activeShift,
        calculated_expected_cash: currentDrawerCash,
        calculated_cash_sales: m.cash_sales,
        calculated_non_cash_sales: m.non_cash_sales,
        calculated_cash_refunds: m.cash_refunds,
        calculated_cash_in: m.cash_in,
        calculated_cash_out: m.cash_out,
        total_transactions: m.total_transactions
      }
    }

    return NextResponse.json({
      activeShift: enrichedShift,
      cashierName: profile?.full_name || user.user_metadata?.full_name || 'Kasir'
    })
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 })
  }
}

// POST /api/pos/shifts - Open a new shift or Close current shift
export async function POST(req: Request) {
  try {
    const body = await req.json().catch(() => null)
    if (!body) {
      return NextResponse.json({ error: 'Body permintaan tidak valid' }, { status: 400 })
    }

    const reqBizId = typeof body?.business_id === 'string' && isUuid(body.business_id) ? body.business_id : undefined
    const ctx = await getApiContext({ req, requestedBusinessId: reqBizId })
    if (ctx.error) return ctx.error
    const { user, businessId, supabase, supabaseAdmin } = ctx

    const dbClient = supabaseAdmin || supabase

    const { data: profile } = await dbClient
      .from('profiles')
      .select('full_name')
      .eq('id', user.id)
      .maybeSingle()

    const cashierName = profile?.full_name || user.user_metadata?.full_name || 'Kasir'

    const { 
      action, 
      initial_cash = 0, 
      actual_cash = 0, 
      note = '', 
      source_account_code = '101100', 
      target_account_code = '101100', 
      register_id 
    } = body

    const cleanRegisterId = isUuid(register_id) ? register_id : null

    // ─── ACTION: OPEN SHIFT ─────────────────────────────────────────────────────
    if (action === 'open') {
      const { data: existingShift } = await supabase
        .from('pos_shifts')
        .select('id')
        .eq('business_id', businessId)
        .eq('user_id', user.id)
        .eq('status', 'open')
        .maybeSingle()

      if (existingShift) {
        return NextResponse.json({ error: 'Anda sudah memiliki shift yang sedang aktif.' }, { status: 400 })
      }

      // Resolve source credit account ID
      const { getOrCreateDefaultAccounts } = await import('@/lib/accountHelper')
      const accountMap = await getOrCreateDefaultAccounts(businessId, dbClient)

      let creditAccId = accountMap[source_account_code] || accountMap['101100']
      if (!creditAccId) {
        const { data: customAcc } = await dbClient
          .from('accounts')
          .select('id')
          .eq('business_id', businessId)
          .eq('code', source_account_code)
          .maybeSingle()
        if (customAcc) creditAccId = customAcc.id
      }

      const initialCashNum = Math.max(0, Number(initial_cash) || 0)
      const hasInitialCash = initialCashNum > 0

      const { data: newShift, error: insertErr } = await dbClient
        .from('pos_shifts')
        .insert({
          business_id: businessId,
          user_id: user.id,
          register_id: cleanRegisterId,
          cashier_name: cashierName,
          initial_cash: initialCashNum,
          expected_cash: initialCashNum,
          source_account_id: hasInitialCash && isUuid(creditAccId) ? creditAccId : null,
          status: 'open',
          note: note 
            ? (hasInitialCash ? `Source: ${source_account_code} | ${note}` : note) 
            : (hasInitialCash ? `Source Account: ${source_account_code}` : 'Modal awal Rp 0')
        })
        .select()
        .single()

      if (insertErr && !insertErr.message?.includes('does not exist')) {
        return NextResponse.json({ error: insertErr.message }, { status: 500 })
      }

      const activeShiftObj = newShift || {
        id: 'local-shift-' + Date.now(),
        cashier_name: cashierName,
        opened_at: new Date().toISOString(),
        initial_cash: initialCashNum,
        status: 'open'
      }

      // Record Accounting Entry for Initial Cash Float if initial_cash > 0
      if (hasInitialCash) {
        try {
          const { postJournalTransaction } = await import('@/lib/journalHelper')
          
          let kasPosAccId = accountMap['101000']
          if (cleanRegisterId) {
            const { data: regData } = await supabase
              .from('pos_registers')
              .select('account_id')
              .eq('id', cleanRegisterId)
              .maybeSingle()
            if (regData?.account_id) kasPosAccId = regData.account_id
          }

          if (kasPosAccId && creditAccId) {
            await postJournalTransaction(
              businessId,
              null,
              new Date().toISOString(),
              `Modal Awal Kasir Shift - ${cashierName}`,
              [
                { account_id: kasPosAccId, debit: Number(initial_cash), credit: 0 },
                { account_id: creditAccId, debit: 0, credit: Number(initial_cash) }
              ],
              supabase
            )
          }
        } catch (jErr) {
          console.warn('Shift Journal Entry Warning:', jErr)
        }
      }

      return NextResponse.json({ success: true, shift: activeShiftObj })

    // ─── ACTION: CLOSE SHIFT ────────────────────────────────────────────────────
    } else if (action === 'close') {
      const { shift_id } = body
      if (!shift_id) {
        return NextResponse.json({ error: 'shift_id wajib diisi' }, { status: 400 })
      }

      if (!isUuid(shift_id)) {
        return NextResponse.json({ success: true, message: 'Shift ditutup (Lokal)' })
      }

      const { data: currentShift } = await supabase
        .from('pos_shifts')
        .select('*')
        .eq('id', shift_id)
        .eq('business_id', businessId)
        .single()

      if (!currentShift) {
        return NextResponse.json({ error: 'Data shift tidak ditemukan' }, { status: 404 })
      }

      // Security: Only shift owner or business Admin/Owner can close a shift
      if (currentShift.user_id !== user.id) {
        const { isAdmin } = await checkShiftUserRole(businessId, user.id, supabaseAdmin)
        if (!isAdmin) {
          return NextResponse.json({ error: 'Akses ditolak. Anda hanya dapat menutup sesi shift Anda sendiri.' }, { status: 403 })
        }
      }

      const shiftRegisterId = currentShift && isUuid(currentShift.register_id) ? currentShift.register_id : null

      // Compute Dynamic Real-Time Expected Cash
      const metricsMap = await calculateShiftMetrics(supabase, [shift_id])
      const m = metricsMap.get(shift_id) || {
        cash_sales: 0,
        non_cash_sales: 0,
        cash_refunds: 0,
        cash_in: 0,
        cash_out: 0,
        total_transactions: 0
      }

      const initialCash = Number(currentShift.initial_cash || 0)
      const expectedCash = initialCash + m.cash_sales - m.cash_refunds + m.cash_in - m.cash_out
      const difference = Number(actual_cash) - Number(expectedCash)

      const { getOrCreateDefaultAccounts } = await import('@/lib/accountHelper')
      const accountMap = await getOrCreateDefaultAccounts(businessId, dbClient)

      let debitAccId = accountMap[target_account_code] || accountMap['101100']
      if (!debitAccId) {
        const { data: customAcc } = await dbClient
          .from('accounts')
          .select('id')
          .eq('business_id', businessId)
          .eq('code', target_account_code)
          .maybeSingle()
        if (customAcc) debitAccId = customAcc.id
      }

      const { data: closedShift, error: closeErr } = await dbClient
        .from('pos_shifts')
        .update({
          status: 'closed',
          closed_at: new Date().toISOString(),
          expected_cash: expectedCash,
          actual_cash: Number(actual_cash),
          difference: difference,
          destination_account_id: isUuid(debitAccId) ? debitAccId : null,
          note: note
        })
        .eq('id', shift_id)
        .select()
        .single()

      if (closeErr) {
        return NextResponse.json({ success: true, message: 'Shift ditutup (Lokal)' })
      }

      // ─── POSTING JURNAL TUTUP SHIFT ───────────────────────────────────────────
      try {
        const { postJournalTransaction } = await import('@/lib/journalHelper')

        let kasPosAccId = accountMap['101000']
        if (shiftRegisterId) {
          const { data: regData } = await supabase
            .from('pos_registers')
            .select('account_id')
            .eq('id', shiftRegisterId)
            .maybeSingle()
          if (regData?.account_id) kasPosAccId = regData.account_id
        }

        // 1. Post Variance Journal (Over / Short) if difference !== 0
        if (difference !== 0 && kasPosAccId) {
          if (difference < 0) {
            // Cash Shortage (Kurang Kas) -> Beban Selisih Kas (503000)
            const selisihBebanAccId = accountMap['503000'] || accountMap['403000']
            if (selisihBebanAccId) {
              await postJournalTransaction(
                businessId,
                null,
                new Date().toISOString(),
                `Selisih Kas Kurang (Short) Tutup Shift - ${cashierName}`,
                [
                  { account_id: selisihBebanAccId, debit: Math.abs(difference), credit: 0 },
                  { account_id: kasPosAccId, debit: 0, credit: Math.abs(difference) }
                ],
                supabase
              )
            }
          } else {
            // Cash Overage (Lebih Kas) -> Pendapatan Lain-lain (403000)
            const selisihPendapatanAccId = accountMap['403000']
            if (selisihPendapatanAccId) {
              await postJournalTransaction(
                businessId,
                null,
                new Date().toISOString(),
                `Selisih Kas Lebih (Over) Tutup Shift - ${cashierName}`,
                [
                  { account_id: kasPosAccId, debit: difference, credit: 0 },
                  { account_id: selisihPendapatanAccId, debit: 0, credit: difference }
                ],
                supabase
              )
            }
          }
        }

        // 2. Post Cash Remittance Journal for actual_cash > 0
        if (Number(actual_cash) > 0 && kasPosAccId && debitAccId) {
          await postJournalTransaction(
            businessId,
            null,
            new Date().toISOString(),
            `Setoran Tutup Shift - ${cashierName}`,
            [
              { account_id: debitAccId, debit: Number(actual_cash), credit: 0 },
              { account_id: kasPosAccId, debit: 0, credit: Number(actual_cash) }
            ],
            supabase
          )
        }
      } catch (jErr) {
        console.warn('Close Shift Journal Posting Warning:', jErr)
      }

      return NextResponse.json({ success: true, shift: closedShift })
    }

    // ─── ACTION: CASH MOVEMENT (PETTY CASH IN / OUT) ───────────────────────────
    if (action === 'cash_movement') {
      const { shift_id, type, amount, note: movNote = '', account_id } = body
      if (!isUuid(shift_id)) {
        return NextResponse.json({ error: 'shift_id tidak valid' }, { status: 400 })
      }
      if (!['cash_in', 'cash_out'].includes(type)) {
        return NextResponse.json({ error: 'Tipe mutasi kas harus cash_in atau cash_out' }, { status: 400 })
      }
      const numAmount = Number(amount)
      if (!Number.isFinite(numAmount) || numAmount <= 0) {
        return NextResponse.json({ error: 'Nominal mutasi kas harus lebih dari 0' }, { status: 400 })
      }

      // Verify active shift
      const { data: shift, error: shiftErr } = await supabase
        .from('pos_shifts')
        .select('id, status, register_id, cashier_name')
        .eq('id', shift_id)
        .eq('business_id', businessId)
        .maybeSingle()

      if (shiftErr || !shift || shift.status !== 'open') {
        return NextResponse.json({ error: 'Shift kasir tidak ditemukan atau sudah ditutup' }, { status: 400 })
      }

      const activeCashierName = shift.cashier_name || cashierName
      const shiftRegisterId = shift && isUuid(shift.register_id) ? shift.register_id : null

      // Resolve Kas POS account
      const { getOrCreateDefaultAccounts } = await import('@/lib/accountHelper')
      const accountMap = await getOrCreateDefaultAccounts(businessId, dbClient)

      let kasPosAccId = accountMap['101000']
      if (shiftRegisterId) {
        const { data: regData } = await dbClient
          .from('pos_registers')
          .select('account_id')
          .eq('id', shiftRegisterId)
          .maybeSingle()
        if (regData?.account_id) kasPosAccId = regData.account_id
      }

      // Resolve Counterpart Account (Expense for cash_out, Source of fund for cash_in)
      let counterAccountId = isUuid(account_id) ? account_id : null
      if (!counterAccountId) {
        if (type === 'cash_out') {
          counterAccountId = accountMap['503000'] || null
          if (!counterAccountId) {
            const { data: expAcc } = await dbClient
              .from('accounts')
              .select('id')
              .eq('business_id', businessId)
              .eq('type', 'EXPENSE')
              .limit(1)
              .maybeSingle()
            if (expAcc) counterAccountId = expAcc.id
          }
        } else {
          counterAccountId = accountMap['101100'] || null
          if (!counterAccountId) {
            const { data: bankAcc } = await dbClient
              .from('accounts')
              .select('id')
              .eq('business_id', businessId)
              .eq('type', 'ASSET')
              .neq('code', '101000')
              .limit(1)
              .maybeSingle()
            if (bankAcc) counterAccountId = bankAcc.id
          }
        }
      }

      const noteText = movNote || (type === 'cash_in' ? 'Kas Masuk Laci' : 'Kas Keluar Operasional')

      const { data: movement, error: movErr } = await dbClient
        .from('pos_shift_movements')
        .insert({
          shift_id,
          business_id: businessId,
          type,
          amount: numAmount,
          note: noteText
        })
        .select()
        .single()

      if (movErr) {
        return NextResponse.json({ error: movErr.message }, { status: 500 })
      }

      // ─── REAL-TIME JOURNAL POSTING (PSAK 2 / IAS 7) ─────────────────────────
      let txId = null
      if (kasPosAccId && counterAccountId) {
        try {
          const { postJournalTransaction } = await import('@/lib/journalHelper')
          const journalLines = type === 'cash_out'
            ? [
                { account_id: counterAccountId, debit: numAmount, credit: 0 },
                { account_id: kasPosAccId, debit: 0, credit: numAmount }
              ]
            : [
                { account_id: kasPosAccId, debit: numAmount, credit: 0 },
                { account_id: counterAccountId, debit: 0, credit: numAmount }
              ]

          const desc = type === 'cash_out'
            ? `[POS-MOV-${movement.id}] Pengeluaran Kas POS: ${noteText} (${activeCashierName})`
            : `[POS-MOV-${movement.id}] Kas Masuk Laci POS: ${noteText} (${activeCashierName})`

          const jRes = await postJournalTransaction(
            businessId,
            null,
            movement.created_at || new Date().toISOString(),
            desc,
            journalLines,
            dbClient,
            false
          )
          txId = jRes?.transactionId || null
        } catch (jErr) {
          console.warn('[pos/shifts] Cash movement journal posting error:', jErr)
        }
      }

      if (txId || counterAccountId) {
        try {
          await dbClient
            .from('pos_shift_movements')
            .update({
              transaction_id: txId || undefined,
              account_id: counterAccountId || undefined
            })
            .eq('id', movement.id)
        } catch (_) {}
      }

      return NextResponse.json({
        success: true,
        movement,
        transactionId: txId,
        message: type === 'cash_in' ? 'Kas masuk berhasil dicatat & disinkronisasi ke jurnal' : 'Kas keluar (petty cash) berhasil dicatat & disinkronisasi ke jurnal'
      })
    }

    // ─── ACTION: VOID CASH MOVEMENT (PETTY CASH IN/OUT) ─────────────────────────
    if (action === 'void_cash_movement') {
      const {
        movement_id,
        void_reason,
        approver_id = null,
        approver_pin = null
      } = body

      if (!movement_id) {
        return NextResponse.json({ error: 'movement_id wajib diisi' }, { status: 400 })
      }

      const cleanReason = (void_reason || '').trim()
      if (!cleanReason || cleanReason.length < 5) {
        return NextResponse.json({ error: 'Alasan pembatalan (void) wajib diisi minimal 5 karakter' }, { status: 400 })
      }

      // Check role
      const { isAdmin } = await checkShiftUserRole(businessId, user.id, supabaseAdmin)

      // Fetch the target movement to verify shift ownership
      const { data: targetMov, error: findMovErr } = await dbClient
        .from('pos_shift_movements')
        .select('id, shift_id, business_id, amount, type, note, status')
        .eq('id', movement_id)
        .eq('business_id', businessId)
        .single()

      if (findMovErr || !targetMov) {
        return NextResponse.json({ error: 'Data mutasi kas tidak ditemukan' }, { status: 404 })
      }

      // Check Shift
      const { data: targetShift } = await dbClient
        .from('pos_shifts')
        .select('id, user_id, status, cashier_name')
        .eq('id', targetMov.shift_id)
        .eq('business_id', businessId)
        .single()

      if (!targetShift) {
        return NextResponse.json({ error: 'Sesi shift kasir tidak ditemukan' }, { status: 404 })
      }

      if (targetShift.status !== 'open') {
        return NextResponse.json({
          error: 'Mutasi kas pada shift yang sudah ditutup tidak dapat dibatalkan (void). Silakan lakukan koreksi jurnal manual.'
        }, { status: 422 })
      }

      // If user is neither admin nor the cashier who opened this shift, reject
      if (!isAdmin && targetShift.user_id !== user.id) {
        return NextResponse.json({
          error: 'Akses ditolak. Anda hanya dapat membatalkan mutasi kas pada sesi shift aktif milik Anda sendiri.'
        }, { status: 403 })
      }

      // Manager / Approver PIN authorization for Staff (when business has configured approvers)
      if (!isAdmin) {
        const { data: approverPins } = await dbClient
          .from('pos_approver_pins')
          .select('id, user_id, pin_hash')
          .eq('business_id', businessId)

        if (approverPins && approverPins.length > 0) {
          if (!approver_id || !approver_pin) {
            return NextResponse.json({
              error: 'Otorisasi Manajer diperlukan. Pilih akun approver dan masukkan 6 digit PIN.',
              require_approval: true
            }, { status: 403 })
          }

          const approver = approverPins.find((p: any) => p.user_id === approver_id)
          if (!approver) {
            return NextResponse.json({ error: 'Approver yang dipilih tidak memiliki PIN aktif.' }, { status: 403 })
          }

          const { verifyPin } = await import('@/lib/priceGuard/pinCrypto')
          const isMatch = verifyPin(String(approver_pin).trim(), approver.pin_hash)
          if (!isMatch) {
            return NextResponse.json({ error: 'PIN otorisasi manajer salah.' }, { status: 403 })
          }
        }
      }

      // Delegate to ledger module!
      const { voidPosCashMovement } = await import('@/lib/paymentLedger')
      const result = await voidPosCashMovement({
        businessId,
        movementId: movement_id,
        voidReason: cleanReason,
        shiftId: targetShift.id,
        cashierName: targetShift.cashier_name || profile?.full_name || 'Kasir',
        userId: user.id,
        supabase: dbClient
      })

      return NextResponse.json({
        ...result
      })
    }

    // ─── ACTION: SYNC HISTORICAL CASH MOVEMENTS TO JOURNAL ──────────────────────
    if (action === 'sync_historical_movements') {
      const { isAdmin } = await checkShiftUserRole(businessId, user.id, supabaseAdmin)
      if (!isAdmin) {
        return NextResponse.json({ error: 'Akses ditolak. Hanya Admin/Owner yang dapat menjalankan sinkronisasi jurnal.' }, { status: 403 })
      }

      const { syncHistoricalCashMovements } = await import('@/lib/posCashMovementSync')
      const result = await syncHistoricalCashMovements(businessId, dbClient)
      return NextResponse.json({ success: true, ...result })
    }

    return NextResponse.json({ error: 'Aksi tidak valid' }, { status: 400 })

  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 })
  }
}
