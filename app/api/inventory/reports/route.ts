import { getApiContext } from '@/lib/apiContext'
import { NextResponse } from 'next/server'
import {
  buildUnifiedMoveHistory,
  buildStockReport,
  buildLocationReport,
  calculateValuation,
} from '@/plugins/inventory-reports/inventoryHelper'
import { InventoryLocation, StockMove } from '@/plugins/inventory-reports/types'
import { isUuid } from '@/lib/utils'

const DEFAULT_LOCATIONS = (businessId: string): InventoryLocation[] => [
  { id: 'wh-main', business_id: businessId, name: 'Gudang Utama (WH-MAIN)', type: 'internal', code: 'WH-MAIN', is_default: true, created_at: new Date().toISOString() },
  { id: 'wh-vendor', business_id: businessId, name: 'Pemasok / Vendor', type: 'vendor', code: 'VENDOR', is_default: false, created_at: new Date().toISOString() },
  { id: 'wh-customer', business_id: businessId, name: 'Transit Pelanggan', type: 'customer', code: 'CUSTOMER', is_default: false, created_at: new Date().toISOString() },
]

const locationCache: Record<string, { locations: InventoryLocation[]; timestamp: number }> = {}

async function getCachedLocations(businessId: string, supabase: any): Promise<InventoryLocation[]> {
  const now = Date.now()
  const cached = locationCache[businessId]
  if (cached && (now - cached.timestamp < 300000)) {
    return cached.locations
  }
  const { data: raw } = await supabase
    .from('inventory_locations')
    .select('id, name, code, type, is_default')
    .eq('business_id', businessId)
    .neq('code', 'STORE-1')
  const locations = (raw && raw.length > 0) ? (raw as InventoryLocation[]) : DEFAULT_LOCATIONS(businessId)
  locationCache[businessId] = { locations, timestamp: now }
  return locations
}

export async function GET(req: Request) {
  const ctx = await getApiContext()
  if (ctx.error) return ctx.error
  const { businessId, supabase } = ctx

  try {
    const url = new URL(req.url)
    const action = url.searchParams.get('action') || 'summary'
    const productId = url.searchParams.get('productId')

    // Safe Vercel Parameter Parsing (Mencegah NaN / Overflow)
    const rawPage = parseInt(url.searchParams.get('page') || '1', 10)
    const page = Number.isFinite(rawPage) && rawPage > 0 ? rawPage : 1

    const rawLimit = parseInt(url.searchParams.get('limit') || '50', 10)
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(500, rawLimit) : 50

    // PostgREST Filter Delimiter Safety (Karakter koma dan tanda kurung di-sanitize)
    const rawSearch = url.searchParams.get('search') || ''
    const search = rawSearch.replace(/[,()]/g, ' ').trim()

    const categoryFilter = url.searchParams.get('category') || ''
    
    const sortField = url.searchParams.get('sortField') || 'productName'
    const sortOrder = url.searchParams.get('sortOrder') || 'asc'
    const isAsc = sortOrder === 'asc'

    // ─────────────────────────────────────────────────────────────────────
    // ⚡ ACTION: global_moves — Global Paginated Move History across business
    // ─────────────────────────────────────────────────────────────────────
    if (action === 'global_moves') {
      const offset = (page - 1) * limit
      const statusFilter = url.searchParams.get('status') || 'all'
      const typeFilter = url.searchParams.get('type') || 'all'

      const locations = await getCachedLocations(businessId, supabase)
      const locMap = new Map(locations.map(l => [l.id, l.name]))
      const mainLoc = locations.find(l => l.is_default) || locations[0]
      const vendorLoc = locations.find(l => l.type === 'vendor')
      const customerLoc = locations.find(l => l.type === 'customer')

      let movesQuery = supabase
        .from('v_stock_moves_ledger')
        .select(`
          id, business_id, product_id, reference, origin_location_id, destination_location_id,
          qty, unit_cost, lot_number, status, type, source_type, source_id, created_at, system_stock,
          bucket, quarantine_stock, in_transit_stock,
          products (id, name, sku, unit)
        `, { count: 'exact' })
        .eq('business_id', businessId)

      if (statusFilter !== 'all') {
        movesQuery = movesQuery.eq('status', statusFilter)
      }

      if (typeFilter !== 'all') {
        movesQuery = movesQuery.eq('type', typeFilter)
      }

      if (search) {
        movesQuery = movesQuery.or(`reference.ilike.%${search}%,lot_number.ilike.%${search}%`)
      }

      let { data: rawMoves, count: totalMoves, error: movesErr } = await movesQuery
        .order('created_at', { ascending: false })
        .range(offset, offset + limit - 1)

      if (movesErr && (movesErr.message?.includes('bucket') || movesErr.message?.includes('quarantine_stock'))) {
        let fallbackQuery = supabase
          .from('v_stock_moves_ledger')
          .select(`
            id, business_id, product_id, reference, origin_location_id, destination_location_id,
            qty, unit_cost, lot_number, status, type, source_type, source_id, created_at, system_stock,
            products (id, name, sku, unit)
          `, { count: 'exact' })
          .eq('business_id', businessId)

        if (statusFilter !== 'all') fallbackQuery = fallbackQuery.eq('status', statusFilter)
        if (typeFilter !== 'all') fallbackQuery = fallbackQuery.eq('type', typeFilter)
        if (search) fallbackQuery = fallbackQuery.or(`reference.ilike.%${search}%,lot_number.ilike.%${search}%`)

        const fbRes = await fallbackQuery
          .order('created_at', { ascending: false })
          .range(offset, offset + limit - 1)

        rawMoves = (fbRes.data as any) || []
        totalMoves = fbRes.count
        movesErr = fbRes.error
      }

      if (movesErr) {
        return NextResponse.json({ error: movesErr.message }, { status: 500 })
      }

      const finalTotalCount = totalMoves || 0
      const moves = (rawMoves || []).map((m: any) => {
        let originName = m.origin_location_name || (m.origin_location_id ? locMap.get(m.origin_location_id) || 'System' : 'System')
        let destName = m.destination_location_name || (m.destination_location_id ? locMap.get(m.destination_location_id) || 'System' : 'System')

        const isOrderReturn = m.source_type === 'order' || (typeof m.reference === 'string' && m.reference.toLowerCase().includes('order'))
        const isOrderReturnReceive = m.source_type === 'order_return_receive' || (typeof m.reference === 'string' && m.reference.toLowerCase().includes('terima gudang'))

        if (m.type === 'receipt') {
          if (isOrderReturnReceive) {
            originName = 'Karantina Retur'
            destName = mainLoc?.name || 'Gudang Utama (WH-MAIN)'
          } else if (isOrderReturn) {
            if (m.status === 'pending') {
              originName = 'Transit Pelanggan (Retur)'
              destName = 'Karantina Retur (Pending)'
            } else if (m.status === 'transferred') {
              originName = 'Transit Pelanggan (Retur)'
              destName = 'Karantina Retur (Selesai)'
            } else {
              originName = 'Karantina Retur'
              destName = mainLoc?.name || 'Gudang Utama (WH-MAIN)'
            }
          } else {
            originName = vendorLoc?.name || 'Pemasok / Vendor'
            destName = mainLoc?.name || 'Gudang Utama (WH-MAIN)'
          }
        } else if (m.type === 'delivery') {
          originName = mainLoc?.name || 'Gudang Utama (WH-MAIN)'
          destName = m.status === 'in_transit' ? 'Pengiriman (In-Transit)' : customerLoc?.name || 'Transit Pelanggan'
        } else if (m.type === 'adjustment') {
          const isIncrease = !m.origin_location_id || (m.destination_location_id && !m.origin_location_id)
          originName = isIncrease ? 'Penyesuaian System' : mainLoc?.name || 'Gudang Utama (WH-MAIN)'
          destName = isIncrease ? mainLoc?.name || 'Gudang Utama (WH-MAIN)' : 'Selisih Stok Opname'
        }

        const bucket = m.bucket || (isOrderReturn && (m.status === 'pending' || m.status === 'transferred') ? 'quarantine' : m.status === 'in_transit' ? 'in_transit' : 'main')
        const bucketLabel = bucket === 'quarantine'
          ? (m.status === 'transferred' ? 'Karantina (Selesai)' : 'Karantina Retur')
          : bucket === 'in_transit'
            ? 'Dalam Pengiriman'
            : 'Gudang Utama'

        const prod = m.products || {}

        return {
          id: m.id,
          business_id: m.business_id,
          product_id: m.product_id,
          product_name: prod.name || 'Produk',
          product_sku: prod.sku || null,
          unit: prod.unit || 'Pcs',
          reference: m.reference,
          origin_location_id: m.origin_location_id,
          origin_location_name: originName,
          destination_location_id: m.destination_location_id,
          destination_location_name: destName,
          qty: Number(m.qty || 0),
          unit_cost: Number(m.unit_cost || 0),
          lot_number: m.lot_number || null,
          status: m.status,
          type: m.type,
          source_type: m.source_type,
          source_id: m.source_id,
          bucket,
          bucket_label: bucketLabel,
          system_stock: m.system_stock,
          created_at: m.created_at
        }
      })

      return NextResponse.json({
        success: true,
        moves,
        pagination: {
          page,
          limit,
          totalItems: finalTotalCount,
          totalPages: Math.ceil(finalTotalCount / limit) || 1
        }
      })
    }

    // ─────────────────────────────────────────────────────────────────────
    // ⚡ ACTION: product_moves — Tab 3 modal (lazy). Window Function Calculation.
    // ─────────────────────────────────────────────────────────────────────
    if (action === 'product_moves') {
      if (!isUuid(productId)) {
        return NextResponse.json({ error: 'productId harus berupa format UUID yang valid' }, { status: 400 })
      }
      const offset = (page - 1) * limit
      const bucketFilter = url.searchParams.get('bucket') || 'main'

      let movesQuery = supabase
        .from('v_stock_moves_ledger')
        .select('id, product_id, reference, origin_location_id, destination_location_id, qty, unit_cost, lot_number, status, type, source_type, source_id, created_at, system_stock, bucket, quarantine_stock, in_transit_stock', { count: 'exact' })
        .eq('business_id', businessId)
        .eq('product_id', productId)

      if (bucketFilter !== 'all') {
        movesQuery = movesQuery.eq('bucket', bucketFilter)
      }

      // Query v_stock_moves_ledger urut DESC (terbaru → terlama)
      let [locations, movesRes] = await Promise.all([
        getCachedLocations(businessId, supabase),
        movesQuery
          .order('created_at', { ascending: false })
          .range(offset, offset + limit - 1)
      ])

      let finalMoves: any[] = movesRes.data || []
      let finalTotalCount = movesRes.count || finalMoves.length

      if (movesRes.error && (movesRes.error.message?.includes('bucket') || movesRes.error.message?.includes('quarantine_stock'))) {
        let fbQuery = supabase
          .from('v_stock_moves_ledger')
          .select('id, product_id, reference, origin_location_id, destination_location_id, qty, unit_cost, lot_number, status, type, source_type, source_id, created_at, system_stock', { count: 'exact' })
          .eq('business_id', businessId)
          .eq('product_id', productId)

        const fbRes = await fbQuery
          .order('created_at', { ascending: false })
          .range(offset, offset + limit - 1)
        finalMoves = (fbRes.data as any) || []
        finalTotalCount = fbRes.count || finalMoves.length
      }
      const locMap = new Map(locations.map(l => [l.id, l.name]))
      const mainLoc = locations.find(l => l.is_default) || locations[0]
      const vendorLoc = locations.find(l => l.type === 'vendor')
      const customerLoc = locations.find(l => l.type === 'customer')

      const moves = finalMoves.map(m => {
        let originName = m.origin_location_name || (m.origin_location_id ? locMap.get(m.origin_location_id) || 'System' : 'System')
        let destName = m.destination_location_name || (m.destination_location_id ? locMap.get(m.destination_location_id) || 'System' : 'System')

        const isOrderReturn = m.source_type === 'order' || (typeof m.reference === 'string' && m.reference.toLowerCase().includes('order'))
        const isOrderReturnReceive = m.source_type === 'order_return_receive' || (typeof m.reference === 'string' && m.reference.toLowerCase().includes('terima gudang'))

        if (m.type === 'receipt') {
          if (isOrderReturnReceive) {
            originName = 'Karantina Retur'
            destName = mainLoc?.name || 'Gudang Utama (WH-MAIN)'
          } else if (isOrderReturn) {
            if (m.status === 'pending') {
              originName = 'Transit Pelanggan (Retur)'
              destName = 'Karantina Retur (Pending)'
            } else if (m.status === 'transferred') {
              originName = 'Transit Pelanggan (Retur)'
              destName = 'Karantina Retur (Selesai)'
            } else {
              originName = 'Karantina Retur'
              destName = mainLoc?.name || 'Gudang Utama (WH-MAIN)'
            }
          } else {
            originName = vendorLoc?.name || 'Pemasok / Vendor'
            destName = mainLoc?.name || 'Gudang Utama (WH-MAIN)'
          }
        } else if (m.type === 'delivery') {
          originName = mainLoc?.name || 'Gudang Utama (WH-MAIN)'
          destName = m.status === 'in_transit' ? 'Pengiriman (In-Transit)' : customerLoc?.name || 'Transit Pelanggan'
        } else if (m.type === 'adjustment') {
          const isIncrease = !m.origin_location_id || (m.destination_location_id && !m.origin_location_id)
          originName = isIncrease ? 'Penyesuaian System' : mainLoc?.name || 'Gudang Utama (WH-MAIN)'
          destName = isIncrease ? mainLoc?.name || 'Gudang Utama (WH-MAIN)' : 'Selisih Stok Opname'
        }

        const bucket = m.bucket || (isOrderReturn && (m.status === 'pending' || m.status === 'transferred') ? 'quarantine' : m.status === 'in_transit' ? 'in_transit' : 'main')
        const bucketLabel = bucket === 'quarantine'
          ? (m.status === 'transferred' ? 'Karantina (Selesai)' : 'Karantina Retur')
          : bucket === 'in_transit'
            ? 'Dalam Pengiriman'
            : 'Gudang Utama'

        return {
          ...m,
          origin_location_name: originName,
          destination_location_name: destName,
          bucket,
          bucket_label: bucketLabel,
        }
      })

      return NextResponse.json({
        success: true,
        moves,
        pagination: {
          page,
          limit,
          totalItems: finalTotalCount,
          totalPages: Math.ceil(finalTotalCount / limit) || 1
        }
      })
    }


    // ─────────────────────────────────────────────────────────────────────
    // ⚡ ACTION: product_valuation — Tab 2 modal (lazy).
    // ─────────────────────────────────────────────────────────────────────
    if (action === 'product_valuation') {
      if (!isUuid(productId)) {
        return NextResponse.json({ error: 'productId harus berupa format UUID yang valid' }, { status: 400 })
      }
      const unitCostParam = url.searchParams.get('unitCost')
      const onHandQtyParam = url.searchParams.get('onHandQty')
      const unitCost = Number(unitCostParam || 0)
      const onHandQty = Number(onHandQtyParam || 0)

      const [{ data: rawMoves }, { data: prodData }] = await Promise.all([
        supabase
          .from('v_stock_moves_ledger')
          .select('id, product_id, reference, origin_location_id, destination_location_id, qty, unit_cost, lot_number, status, type, created_at, system_stock')
          .eq('business_id', businessId)
          .eq('product_id', productId)
          .order('created_at', { ascending: false }),
        supabase.from('products').select('id, name, sku, unit, cost_price').eq('id', productId).maybeSingle()
      ])

      const prod = prodData || { id: productId, name: 'Produk', sku: null, unit: 'Pcs', cost_price: unitCost }
      const productMoves = (rawMoves || []) as StockMove[]

      const minimalStockItem = {
        productId,
        productName: prod.name || '',
        sku: prod.sku || null,
        categoryName: '',
        unit: prod.unit || 'Pcs',
        onHandQty,
        availableQty: onHandQty,
        reservedQty: 0,
        unitCost,
        totalValue: onHandQty * unitCost,
        incomingShipments: 0,
        outgoingItems: 0,
        locationBreakdown: {},
      }

      const [fifoVal, lifoVal, avcoVal, standardVal] = [
        calculateValuation('FIFO', [minimalStockItem], productMoves),
        calculateValuation('LIFO', [minimalStockItem], productMoves),
        calculateValuation('AVCO', [minimalStockItem], productMoves),
        calculateValuation('STANDARD', [minimalStockItem], productMoves),
      ]

      return NextResponse.json({
        success: true,
        valuation: { fifo: fifoVal, lifo: lifoVal, avco: avcoVal, standard: standardVal },
      })
    }

    // ─────────────────────────────────────────────────────────────────────
    // ⚡ ACTION: location_report — Lazy load for Location tab
    // ─────────────────────────────────────────────────────────────────────
    if (action === 'location_report') {
      const [{ data: locationsDataRaw }, { data: productsData }] = await Promise.all([
        supabase
          .from('inventory_locations')
          .select('id, name, code, type, is_default')
          .eq('business_id', businessId)
          .neq('code', 'STORE-1'),
        supabase.from('products').select('id, name, sku, unit, stock_quantity, cost_price').eq('business_id', businessId).is('archived_at', null)
      ])

      // Auto-cleanup legacy STORE-1 if present in DB
      await supabase
        .from('inventory_locations')
        .delete()
        .eq('business_id', businessId)
        .eq('code', 'STORE-1')

      const locations = (locationsDataRaw && locationsDataRaw.length > 0)
        ? locationsDataRaw as InventoryLocation[]
        : DEFAULT_LOCATIONS(businessId)

      const stockReportItems = buildStockReport(productsData || [], [], locations)
      const locationReportSummaries = buildLocationReport(locations, stockReportItems, [])

      return NextResponse.json({ success: true, locationReportSummaries })
    }

    // ─────────────────────────────────────────────────────────────────────
    // ⚡ ACTION: summary (Fast Paginated Stock Report & Filtered Summary Metrics)
    // ─────────────────────────────────────────────────────────────────────
    const offset = (page - 1) * limit

    // 1. Fetch categories & inventory locations upfront
    const [categoriesRes, locationsRes] = await Promise.all([
      supabase
        .from('categories')
        .select('id, name')
        .eq('business_id', businessId)
        .order('name', { ascending: true }),
      supabase
        .from('inventory_locations')
        .select('id, name, code, type, is_default')
        .eq('business_id', businessId)
        .neq('code', 'STORE-1')
    ])

    const allCategories: { id: string; name: string }[] = categoriesRes.data || []
    const isTanpaKategori = !!categoryFilter && categoryFilter.toLowerCase() === 'tanpa kategori'

    // Determine category ID filtering (ensuring immunity against rename & Left Join bugs)
    let matchedCategoryIds: string[] = []
    const isCategoryUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(categoryFilter)
    if (categoryFilter && !isTanpaKategori) {
      if (isCategoryUuid) {
        matchedCategoryIds = [categoryFilter]
      } else {
        const filterLower = categoryFilter.toLowerCase()
        matchedCategoryIds = allCategories
          .filter(c => c.name.toLowerCase() === filterLower)
          .map(c => c.id)
      }
    } else if (isTanpaKategori) {
      // Find if there's any category explicitly named "Tanpa Kategori"
      matchedCategoryIds = allCategories
        .filter(c => c.name.toLowerCase() === 'tanpa kategori')
        .map(c => c.id)
    }

    // Helper to apply robust category filter directly on products.category_id
    const applyCategoryFilter = (q: any) => {
      if (!categoryFilter) return q

      if (isTanpaKategori) {
        if (matchedCategoryIds.length > 0) {
          return q.or(`category_id.is.null,category_id.in.(${matchedCategoryIds.join(',')})`)
        } else {
          return q.is('category_id', null)
        }
      } else {
        if (matchedCategoryIds.length === 1) {
          return q.eq('category_id', matchedCategoryIds[0])
        } else if (matchedCategoryIds.length > 1) {
          return q.in('category_id', matchedCategoryIds)
        } else {
          // Kategori tidak ditemukan di database
          return q.eq('category_id', '00000000-0000-0000-0000-000000000000')
        }
      }
    }

    const metricsPromise = (async () => {
      try {
        const { data: rpcRes, error: rpcErr } = await supabase.rpc('get_inventory_summary_metrics', {
          p_business_id: businessId,
          p_search: search || null,
          p_category_name: categoryFilter || null
        })
        if (!rpcErr && rpcRes) {
          return {
            totalProducts: Number(rpcRes.total_products || 0),
            totalStockQty: Number(rpcRes.total_stock_qty || 0),
            totalValuation: Number(rpcRes.total_valuation || 0),
            outOfStockCount: Number(rpcRes.out_of_stock_count || 0),
            lowStockCount: Number(rpcRes.low_stock_count || 0),
            totalOnHand: Number(rpcRes.total_stock_qty || 0),
            totalAvailable: Number(rpcRes.total_stock_qty || 0),
            totalReserved: 0,
            totalIncoming: 0,
            totalOutgoing: 0
          }
        }
      } catch (e) {}

      // Fallback in JS if RPC is unavailable (ensuring variants are also fully calculated)
      let statsQuery = supabase
        .from('products')
        .select('id, name, sku, stock_quantity, cost_price, category_id, product_variants(id, name, sku, stock_quantity, cost_price)')
        .eq('business_id', businessId)
        .is('archived_at', null)

      statsQuery = applyCategoryFilter(statsQuery)

      let prodStats: any[] | null = null
      const { data: initialStats, error: statErr } = await statsQuery
      prodStats = initialStats

      if (statErr && statErr.message?.includes('product_variants')) {
        let fallbackStatsQuery = supabase
          .from('products')
          .select('id, name, sku, stock_quantity, cost_price, category_id')
          .eq('business_id', businessId)
          .is('archived_at', null)
        fallbackStatsQuery = applyCategoryFilter(fallbackStatsQuery)
        const fbRes = await fallbackStatsQuery
        prodStats = (fbRes.data as any) || []
      }

      // Ensure variants are hydrated if nested join was missing or empty
      if (prodStats && prodStats.length > 0) {
        const needVariantIds = prodStats.filter((p: any) => !p.product_variants || !Array.isArray(p.product_variants)).map((p: any) => p.id)
        if (needVariantIds.length > 0) {
          try {
            const { data: vData } = await supabase
              .from('product_variants')
              .select('id, product_id, name, sku, stock_quantity, cost_price')
              .in('product_id', needVariantIds)
            if (vData) {
              const vMap = new Map<string, any[]>()
              for (const v of vData) {
                if (!vMap.has(v.product_id)) vMap.set(v.product_id, [])
                vMap.get(v.product_id)!.push(v)
              }
              for (const p of prodStats) {
                if (!p.product_variants || !Array.isArray(p.product_variants)) {
                  p.product_variants = vMap.get(p.id) || []
                }
              }
            }
          } catch {}
        }
      }

      let totalProducts = 0
      let totalStockQty = 0
      let totalValuation = 0
      let outOfStockCount = 0
      let lowStockCount = 0

      const searchLower = search ? search.toLowerCase().trim() : ''

      if (prodStats) {
        for (const p of prodStats) {
          const hasVariants = Array.isArray(p.product_variants) && p.product_variants.length > 0
          if (hasVariants) {
            for (const v of p.product_variants) {
              const vName = `${p.name} - ${v.name}`.toLowerCase()
              const vSku = (v.sku || p.sku || '').toLowerCase()
              if (searchLower && !vName.includes(searchLower) && !vSku.includes(searchLower)) {
                continue
              }
              const q = Number(v.stock_quantity || 0)
              const c = Number(v.cost_price || p.cost_price || 0)
              totalProducts++
              totalStockQty += q
              totalValuation += (q * c)
              if (q <= 0) outOfStockCount++
              else if (q <= 5) lowStockCount++
            }
          } else {
            const pName = (p.name || '').toLowerCase()
            const pSku = (p.sku || '').toLowerCase()
            if (searchLower && !pName.includes(searchLower) && !pSku.includes(searchLower)) {
              continue
            }
            const q = Number(p.stock_quantity || 0)
            const c = Number(p.cost_price || 0)
            totalProducts++
            totalStockQty += q
            totalValuation += (q * c)
            if (q <= 0) outOfStockCount++
            else if (q <= 5) lowStockCount++
          }
        }
      }

      return {
        totalProducts,
        totalStockQty,
        totalValuation,
        outOfStockCount,
        lowStockCount,
        totalOnHand: totalStockQty,
        totalAvailable: totalStockQty,
        totalReserved: 0,
        totalIncoming: 0,
        totalOutgoing: 0
      }
    })()

    let prodsQuery = supabase
      .from('products')
      .select('id, name, sku, unit, cost_price, price, description, hpp_type, valuation_method, last_purchase_cost, stock_quantity, category_id, categories(id, name), product_variants(*)', { count: 'exact' })
      .eq('business_id', businessId)

    if (search) {
      // Also match products if their variants have the search keyword (e.g. searching "Hitam" or "28")
      let variantProdIds: string[] = []
      try {
        const { data: vProds } = await supabase
          .from('product_variants')
          .select('product_id')
          .eq('business_id', businessId)
          .or(`name.ilike.%${search}%,sku.ilike.%${search}%`)
        if (vProds) variantProdIds = vProds.map(v => v.product_id).filter(Boolean)
      } catch (vErr) {
        // ignore
      }

      if (variantProdIds.length > 0) {
        prodsQuery = prodsQuery.or(`name.ilike.%${search}%,sku.ilike.%${search}%,id.in.(${variantProdIds.join(',')})`)
      } else {
        prodsQuery = prodsQuery.or(`name.ilike.%${search}%,sku.ilike.%${search}%`)
      }
    }

    prodsQuery = applyCategoryFilter(prodsQuery)

    // Try DB native sort first for simpler fields
    if (sortField === 'productName') {
      prodsQuery = prodsQuery.order('name', { ascending: isAsc })
    } else if (sortField === 'onHandQty') {
      prodsQuery = prodsQuery.order('stock_quantity', { ascending: isAsc })
    } else if (sortField === 'unitCost') {
      prodsQuery = prodsQuery.order('cost_price', { ascending: isAsc })
    } else {
      prodsQuery = prodsQuery.order('created_at', { ascending: false })
    }

    const requiresJsSort = sortField === 'totalValue' || sortField === 'categoryName'
    const isExportAll = action === 'export_stock'

    // If exporting all or requiring JS sort, fetch all matching rows in chunks of 1000 (Bypass PostgREST 1,000-row cap)
    let [metrics, prodsRes] = await Promise.all([
      isExportAll ? Promise.resolve(null) : metricsPromise,
      (!requiresJsSort && !isExportAll) ? prodsQuery.range(offset, offset + limit - 1) : prodsQuery.range(0, 999)
    ])

    // Fallback if nested product_variants or unmigrated valuation_method column fails due to schema cache
    let usedFallbackSelect = false
    if (
      prodsRes.error &&
      (prodsRes.error.message?.includes('product_variants') ||
        prodsRes.error.code === '42703' ||
        prodsRes.error.code === 'PGRST204' ||
        prodsRes.error.message?.includes('valuation_method') ||
        prodsRes.error.message?.includes('last_purchase_cost'))
    ) {
      usedFallbackSelect = true
      let fallbackProdsQuery = supabase
        .from('products')
        .select('id, name, sku, unit, cost_price, price, description, hpp_type, stock_quantity, category_id, categories(id, name)', { count: 'exact' })
        .eq('business_id', businessId)

      if (search) fallbackProdsQuery = fallbackProdsQuery.or(`name.ilike.%${search}%,sku.ilike.%${search}%`)
      fallbackProdsQuery = applyCategoryFilter(fallbackProdsQuery)

      if (sortField === 'productName') fallbackProdsQuery = fallbackProdsQuery.order('name', { ascending: isAsc })
      else if (sortField === 'onHandQty') fallbackProdsQuery = fallbackProdsQuery.order('stock_quantity', { ascending: isAsc })
      else if (sortField === 'unitCost') fallbackProdsQuery = fallbackProdsQuery.order('cost_price', { ascending: isAsc })
      else fallbackProdsQuery = fallbackProdsQuery.order('created_at', { ascending: false })

      if (!requiresJsSort && !isExportAll) fallbackProdsQuery = fallbackProdsQuery.range(offset, offset + limit - 1)
      else fallbackProdsQuery = fallbackProdsQuery.range(0, 999)
      prodsRes = await fallbackProdsQuery as any
    }

    const totalItems = prodsRes.count || 0
    const totalPages = Math.ceil(totalItems / limit) || 1
    let paginatedProducts = prodsRes.data || []

    // Fetch remaining chunks if exporting all or sorting in JS and totalItems > 1000
    if ((isExportAll || requiresJsSort) && totalItems > 1000 && paginatedProducts.length === 1000) {
      const selectStr = usedFallbackSelect
        ? 'id, name, sku, unit, cost_price, price, description, hpp_type, stock_quantity, category_id, categories(id, name)'
        : 'id, name, sku, unit, cost_price, price, description, hpp_type, valuation_method, last_purchase_cost, stock_quantity, category_id, categories(id, name), product_variants(*)'

      for (let from = 1000; from < totalItems; from += 1000) {
        let chunkQuery = supabase
          .from('products')
          .select(selectStr)
          .eq('business_id', businessId)
        if (search) chunkQuery = chunkQuery.or(`name.ilike.%${search}%,sku.ilike.%${search}%`)
        chunkQuery = applyCategoryFilter(chunkQuery)
        if (sortField === 'productName') chunkQuery = chunkQuery.order('name', { ascending: isAsc })
        else if (sortField === 'onHandQty') chunkQuery = chunkQuery.order('stock_quantity', { ascending: isAsc })
        else if (sortField === 'unitCost') chunkQuery = chunkQuery.order('cost_price', { ascending: isAsc })
        else chunkQuery = chunkQuery.order('created_at', { ascending: false })

        const { data: nextChunk } = await chunkQuery.range(from, from + 999)
        if (!nextChunk || nextChunk.length === 0) break
        paginatedProducts = paginatedProducts.concat(nextChunk as any)
        if (nextChunk.length < 1000) break
      }
    }

    // Ensure variants are populated for each product
    const needVariantFetchIds = paginatedProducts.filter((p: any) => !p.product_variants || !Array.isArray(p.product_variants)).map((p: any) => p.id)
    if (needVariantFetchIds.length > 0) {
      try {
        const { data: variantsData } = await supabase
          .from('product_variants')
          .select('id, product_id, name, sku, price, cost_price, stock_quantity')
          .in('product_id', needVariantFetchIds)
          .order('name', { ascending: true })

        if (variantsData) {
          const vMap = new Map<string, any[]>()
          for (const v of variantsData) {
            if (!vMap.has(v.product_id)) vMap.set(v.product_id, [])
            vMap.get(v.product_id)!.push(v)
          }
          for (const p of paginatedProducts) {
            if (!p.product_variants || !Array.isArray(p.product_variants)) {
              p.product_variants = vMap.get(p.id) || []
            }
          }
        }
      } catch (vFetchErr) {
        console.warn('Note: variants fetch fallback:', vFetchErr)
      }
    }

    if (requiresJsSort) {
      paginatedProducts.sort((a: any, b: any) => {
        if (sortField === 'totalValue') {
          const valA = (Number(a.stock_quantity || 0) * Number(a.cost_price || 0))
          const valB = (Number(b.stock_quantity || 0) * Number(b.cost_price || 0))
          return isAsc ? valA - valB : valB - valA
        } else if (sortField === 'categoryName') {
          const catA = (a.categories?.name || '').toLowerCase()
          const catB = (b.categories?.name || '').toLowerCase()
          return isAsc ? catA.localeCompare(catB) : catB.localeCompare(catA)
        }
        return 0
      })
      if (!isExportAll) {
        paginatedProducts = paginatedProducts.slice(offset, offset + limit)
      }
    }

    const categoryNames = allCategories.map(c => c.name).filter(Boolean)
    const hasExplicitTanpaKategori = categoryNames.some(n => n.toLowerCase() === 'tanpa kategori')
    if (!hasExplicitTanpaKategori) {
      const { count: uncategorizedCount } = await supabase
        .from('products')
        .select('id', { count: 'exact', head: true })
        .eq('business_id', businessId)
        .is('category_id', null)
      if (uncategorizedCount && uncategorizedCount > 0) {
        categoryNames.push('Tanpa Kategori')
      }
    }

    const locations = (locationsRes.data && locationsRes.data.length > 0)
      ? locationsRes.data as InventoryLocation[]
      : DEFAULT_LOCATIONS(businessId)
    const productIds = paginatedProducts.map((p: any) => p.id)
    let activeMoves: any[] = []
    if (productIds.length > 0) {
      const { data: mData } = await supabase
        .from('stock_moves')
        .select('product_id, qty, status, type, source_type, reference')
        .eq('business_id', businessId)
        .in('product_id', productIds)
        .in('status', ['pending', 'in_transit'])
      activeMoves = mData || []
    }

    const stockReportItems = buildStockReport(paginatedProducts, activeMoves, locations)

    return NextResponse.json({
      success: true,
      metrics,
      pagination: {
        page,
        limit,
        totalItems,
        totalPages
      },
      categories: categoryNames,
      stockReportItems,
    })
  } catch (err: any) {
    console.error('[GET /api/inventory/reports] Error:', err)
    return NextResponse.json(
      { error: err.message || 'Gagal mengambil data laporan inventory' },
      { status: 500 }
    )
  }
}
