import { NextResponse } from 'next/server'
import type { SupabaseClient } from '@supabase/supabase-js'
import { getApiContext } from '@/lib/apiContext'
import { fetchAllSupabaseRows } from '@/lib/chunkedQueryHelper'
import { isUuid } from '@/lib/utils'

interface ProductCategoryLookup {
  categoryNameById: Map<string, string>
  byProductId: Map<string, string>
  byVariantId: Map<string, string>
  bySku: Map<string, string>
  byName: Map<string, string>
  expiresAt: number
}

const CATEGORY_CACHE_TTL_MS = 60_000
const g = globalThis as typeof globalThis & {
  __suOrderExportCatCache?: Map<string, ProductCategoryLookup>
  __suOrderExportCatInFlight?: Map<string, Promise<ProductCategoryLookup>>
}

const categoryLookupCache =
  g.__suOrderExportCatCache ?? (g.__suOrderExportCatCache = new Map())
const categoryLookupInFlight =
  g.__suOrderExportCatInFlight ?? (g.__suOrderExportCatInFlight = new Map())

function createEmptyLookup(expiresAt = 0): ProductCategoryLookup {
  return {
    categoryNameById: new Map(),
    byProductId: new Map(),
    byVariantId: new Map(),
    bySku: new Map(),
    byName: new Map(),
    expiresAt,
  }
}

function normalizeOrderItems(raw: unknown): any[] {
  if (Array.isArray(raw)) return raw
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed)
        return Array.isArray(parsed) ? parsed : []
      } catch {
        return []
      }
    }
  }
  return []
}

function buildLookupFromRows(
  categories: Array<{ id: string; name?: string | null }>,
  products: Array<{ id: string; name?: string | null; sku?: string | null; category_id?: string | null }>,
  variants: Array<{ id: string; product_id?: string | null; sku?: string | null }>,
  expiresAt: number
): ProductCategoryLookup {
  const categoryNameById = new Map<string, string>()
  for (const c of categories) {
    const trimmed = typeof c.name === 'string' ? c.name.trim() : ''
    if (c.id && trimmed) {
      categoryNameById.set(c.id, trimmed)
    }
  }

  const byProductId = new Map<string, string>()
  const byVariantId = new Map<string, string>()
  const bySku = new Map<string, string>()
  const byName = new Map<string, string>()

  for (const p of products) {
    if (!p.id || !p.category_id) continue
    const catName = categoryNameById.get(p.category_id)
    if (!catName) continue

    byProductId.set(p.id, catName)

    const skuKey = typeof p.sku === 'string' ? p.sku.trim().toLowerCase() : ''
    if (skuKey && skuKey !== '-' && skuKey !== 'custom' && !bySku.has(skuKey)) {
      bySku.set(skuKey, catName)
    }

    const nameKey = typeof p.name === 'string' ? p.name.trim().toLowerCase() : ''
    if (nameKey && !byName.has(nameKey)) {
      byName.set(nameKey, catName)
    }
  }

  for (const v of variants) {
    if (!v.id || !v.product_id) continue
    const catName = byProductId.get(v.product_id)
    if (!catName) continue

    byVariantId.set(v.id, catName)

    const skuKey = typeof v.sku === 'string' ? v.sku.trim().toLowerCase() : ''
    if (skuKey && skuKey !== '-' && skuKey !== 'custom' && !bySku.has(skuKey)) {
      bySku.set(skuKey, catName)
    }
  }

  return { categoryNameById, byProductId, byVariantId, bySku, byName, expiresAt }
}

async function getFullCategoryLookup(
  businessId: string,
  supabaseAdmin: SupabaseClient
): Promise<ProductCategoryLookup> {
  const now = Date.now()
  const cached = categoryLookupCache.get(businessId)
  if (cached && cached.expiresAt > now) {
    return cached
  }

  const inFlight = categoryLookupInFlight.get(businessId)
  if (inFlight) {
    return inFlight
  }

  const promise = (async () => {
    try {
      const [categories, products, variants] = await Promise.all([
        fetchAllSupabaseRows<{ id: string; name: string | null }>((from, to) =>
          supabaseAdmin
            .from('categories')
            .select('id, name')
            .eq('business_id', businessId)
            .order('id', { ascending: true })
            .range(from, to)
        ),
        fetchAllSupabaseRows<{ id: string; name: string | null; sku: string | null; category_id: string | null }>((from, to) =>
          supabaseAdmin
            .from('products')
            .select('id, name, sku, category_id')
            .eq('business_id', businessId)
            .order('id', { ascending: true })
            .range(from, to)
        ),
        fetchAllSupabaseRows<{ id: string; product_id: string | null; sku: string | null }>((from, to) =>
          supabaseAdmin
            .from('product_variants')
            .select('id, product_id, sku')
            .eq('business_id', businessId)
            .order('id', { ascending: true })
            .range(from, to)
        ).catch(() => []),
      ])

      const lookup = buildLookupFromRows(
        categories,
        products,
        variants,
        Date.now() + CATEGORY_CACHE_TTL_MS
      )
      categoryLookupCache.set(businessId, lookup)
      return lookup
    } catch (err) {
      console.warn('[Orders Export API] Category lookup fallback:', err)
      return createEmptyLookup()
    }
  })().finally(() => {
    categoryLookupInFlight.delete(businessId)
  })

  categoryLookupInFlight.set(businessId, promise)
  return promise
}

async function getTargetedCategoryLookup(
  orders: any[],
  businessId: string,
  supabaseAdmin: SupabaseClient
): Promise<ProductCategoryLookup> {
  try {
    const now = Date.now()
    const cached = categoryLookupCache.get(businessId)
    if (cached && cached.expiresAt > now) {
      return cached
    }

    const productIdSet = new Set<string>()
    const variantIdSet = new Set<string>()
    const skuSet = new Set<string>()
    const nameSet = new Set<string>()
    const allItems: any[] = []

    for (const order of orders) {
      const items = normalizeOrderItems(order?.items_json)
      for (const item of items) {
        if (!item || typeof item !== 'object') continue
        allItems.push(item)

        if (isUuid(item.product_id)) productIdSet.add(item.product_id.trim())
        if (isUuid(item.id)) productIdSet.add(item.id.trim())

        const varId = isUuid(item.variant_id)
          ? item.variant_id.trim()
          : (isUuid(item.variation_id) ? item.variation_id.trim() : '')
        if (varId) variantIdSet.add(varId)

        const rawSku = typeof item.sku === 'string' ? item.sku.trim() : ''
        if (rawSku && rawSku !== '-' && rawSku.toLowerCase() !== 'custom') {
          skuSet.add(rawSku)
        }

        const rawName = typeof item.name === 'string' ? item.name.trim() : ''
        if (rawName) {
          nameSet.add(rawName)
          const variantName = typeof item.variant_name === 'string' ? item.variant_name.trim() : ''
          if (variantName) {
            const suffix = ` - ${variantName}`
            if (rawName.toLowerCase().endsWith(suffix.toLowerCase())) {
              const base = rawName.slice(0, rawName.length - suffix.length).trim()
              if (base) nameSet.add(base)
            }
          }
          const dashIdx = rawName.lastIndexOf(' - ')
          if (dashIdx > 0) {
            const base = rawName.slice(0, dashIdx).trim()
            if (base) nameSet.add(base)
          }
        }
      }
    }

    const totalKeys = productIdSet.size + variantIdSet.size + skuSet.size + nameSet.size
    if (totalKeys === 0) {
      return createEmptyLookup(now + CATEGORY_CACHE_TTL_MS)
    }

    if (totalKeys > 150) {
      return getFullCategoryLookup(businessId, supabaseAdmin)
    }

    const productIds = Array.from(productIdSet)
    const variantIds = Array.from(variantIdSet)
    const skus = Array.from(skuSet)
    const names = Array.from(nameSet)

    const [
      categories,
      variantsByIdRes,
      variantsBySkuRes,
      prodsByIdRes,
      prodsBySkuRes,
      prodsByNameRes,
    ] = await Promise.all([
      fetchAllSupabaseRows<{ id: string; name: string | null }>((from, to) =>
        supabaseAdmin
          .from('categories')
          .select('id, name')
          .eq('business_id', businessId)
          .order('id', { ascending: true })
          .range(from, to)
      ),
      variantIds.length > 0
        ? supabaseAdmin
            .from('product_variants')
            .select('id, product_id, sku')
            .eq('business_id', businessId)
            .in('id', variantIds)
            .then(r => r.data || [], () => [])
        : Promise.resolve([]),
      skus.length > 0
        ? supabaseAdmin
            .from('product_variants')
            .select('id, product_id, sku')
            .eq('business_id', businessId)
            .in('sku', skus)
            .then(r => r.data || [], () => [])
        : Promise.resolve([]),
      productIds.length > 0
        ? supabaseAdmin
            .from('products')
            .select('id, name, sku, category_id')
            .eq('business_id', businessId)
            .in('id', productIds)
            .then(r => r.data || [], () => [])
        : Promise.resolve([]),
      skus.length > 0
        ? supabaseAdmin
            .from('products')
            .select('id, name, sku, category_id')
            .eq('business_id', businessId)
            .in('sku', skus)
            .then(r => r.data || [], () => [])
        : Promise.resolve([]),
      names.length > 0
        ? supabaseAdmin
            .from('products')
            .select('id, name, sku, category_id')
            .eq('business_id', businessId)
            .in('name', names)
            .then(r => r.data || [], () => [])
        : Promise.resolve([]),
    ])

    const allVariantsMap = new Map<string, any>()
    for (const v of [...variantsByIdRes, ...variantsBySkuRes]) {
      if (v?.id) allVariantsMap.set(v.id, v)
    }
    const variants = Array.from(allVariantsMap.values())

    const allProductsMap = new Map<string, any>()
    for (const p of [...prodsByIdRes, ...prodsBySkuRes, ...prodsByNameRes]) {
      if (p?.id) allProductsMap.set(p.id, p)
    }

    // Hydrate parent products discovered via variant matches if not fetched yet
    const missingParentIds = variants
      .map((v: any) => v.product_id)
      .filter((pid: any) => isUuid(pid) && !allProductsMap.has(pid))
    if (missingParentIds.length > 0) {
      const { data: extraProds } = await supabaseAdmin
        .from('products')
        .select('id, name, sku, category_id')
        .eq('business_id', businessId)
        .in('id', Array.from(new Set(missingParentIds)))
      if (Array.isArray(extraProds)) {
        for (const p of extraProds) {
          if (p?.id) allProductsMap.set(p.id, p)
        }
      }
    }

    const targetedLookup = buildLookupFromRows(
      categories,
      Array.from(allProductsMap.values()),
      variants,
      now + CATEGORY_CACHE_TTL_MS
    )

    // Case-insensitive fallback for legacy items with SKU/name casing differences not caught by exact .in()
    const hasUnresolvedLegacyItem = allItems.some(item => {
      if (resolveItemCategory(item, targetedLookup) !== '') return false
      const hasUuid = isUuid(item.product_id) || isUuid(item.id) || isUuid(item.variant_id) || isUuid(item.variation_id)
      if (hasUuid) return false
      const rawSku = typeof item.sku === 'string' ? item.sku.trim() : ''
      const hasSku = Boolean(rawSku && rawSku !== '-' && rawSku.toLowerCase() !== 'custom')
      const hasName = typeof item.name === 'string' && item.name.trim() !== ''
      return hasSku || hasName
    })

    if (hasUnresolvedLegacyItem) {
      return getFullCategoryLookup(businessId, supabaseAdmin)
    }

    return targetedLookup
  } catch (err) {
    console.warn('[Orders Export API] Targeted category lookup fallback:', err)
    return createEmptyLookup()
  }
}

function resolveItemCategory(item: any, lookup: ProductCategoryLookup): string {
  if (!item || typeof item !== 'object') return ''

  if (typeof item.category_name === 'string' && item.category_name.trim() !== '') {
    return item.category_name.trim()
  }

  if (typeof item.category === 'string' && item.category.trim() !== '') {
    return item.category.trim()
  }

  if (item.category && typeof item.category === 'object' && typeof item.category.name === 'string' && item.category.name.trim() !== '') {
    return item.category.name.trim()
  }

  if (Array.isArray(item.categories) && item.categories.length > 0) {
    const names = item.categories
      .map((c: any) => {
        if (typeof c === 'string') return c.trim()
        if (c && typeof c === 'object' && typeof c.name === 'string') return c.name.trim()
        return ''
      })
      .filter(Boolean)
    if (names.length > 0) return names.join(', ')
  }

  if (isUuid(item.category_id)) {
    const found = lookup.categoryNameById.get(item.category_id.trim())
    if (found) return found
  }

  if (isUuid(item.product_id)) {
    const found = lookup.byProductId.get(item.product_id.trim())
    if (found) return found
  }

  if (isUuid(item.id)) {
    const found = lookup.byProductId.get(item.id.trim())
    if (found) return found
  }

  const varId = isUuid(item.variant_id)
    ? item.variant_id.trim()
    : (isUuid(item.variation_id) ? item.variation_id.trim() : '')
  if (varId) {
    const found = lookup.byVariantId.get(varId)
    if (found) return found
  }

  const skuKey = typeof item.sku === 'string' ? item.sku.trim().toLowerCase() : ''
  if (skuKey && skuKey !== '-' && skuKey !== 'custom') {
    const found = lookup.bySku.get(skuKey)
    if (found) return found
  }

  const rawName = typeof item.name === 'string' ? item.name.trim() : ''
  if (rawName) {
    const foundExact = lookup.byName.get(rawName.toLowerCase())
    if (foundExact) return foundExact

    const variantName = typeof item.variant_name === 'string' ? item.variant_name.trim() : ''
    if (variantName) {
      const suffix = ` - ${variantName}`
      if (rawName.toLowerCase().endsWith(suffix.toLowerCase())) {
        const baseName = rawName.slice(0, rawName.length - suffix.length).trim().toLowerCase()
        const foundBase = baseName ? lookup.byName.get(baseName) : undefined
        if (foundBase) return foundBase
      }
    }

    const lastDashIdx = rawName.lastIndexOf(' - ')
    if (lastDashIdx > 0) {
      const baseName = rawName.slice(0, lastDashIdx).trim().toLowerCase()
      const foundBase = baseName ? lookup.byName.get(baseName) : undefined
      if (foundBase) return foundBase
    }
  }

  return ''
}

export async function POST(req: Request) {
  try {
    // 1. Parse request body safely before resolving business context (Zero-Drift)
    const body = await req.json().catch(() => ({}))
    const reqBizId =
      typeof body?.business_id === 'string' && isUuid(body.business_id)
        ? body.business_id.trim()
        : undefined

    // 2. Strict Auth & Business Context (Zero-Tolerance RLS + Explicit Business ID)
    const ctx = await getApiContext({ req, requestedBusinessId: reqBizId })
    if (ctx.error) return ctx.error
    const { businessId, supabaseAdmin } = ctx

    if (!businessId) {
      return NextResponse.json({ error: 'Unit bisnis aktif tidak ditemukan' }, { status: 400 })
    }

    // 3. Fast targeted category enrichment mode (for "Halaman Ini Saja" export)
    if (body?.action === 'enrich_categories') {
      const incomingOrders = Array.isArray(body.orders) ? body.orders : []
      if (incomingOrders.length === 0) {
        return NextResponse.json({ success: true, categoriesByOrderId: {} })
      }

      const lookup = await getTargetedCategoryLookup(incomingOrders, businessId, supabaseAdmin)
      const categoriesByOrderId: Record<string, string[]> = {}
      for (const ord of incomingOrders) {
        if (!ord?.id) continue
        const items = normalizeOrderItems(ord.items_json)
        categoriesByOrderId[String(ord.id)] = items.map((item: any) =>
          resolveItemCategory(item, lookup)
        )
      }

      return NextResponse.json({
        success: true,
        categoriesByOrderId,
      })
    }

    const search: string = typeof body.search === 'string' ? body.search.trim() : ''
    const rules: any[] = Array.isArray(body.rules) ? body.rules : []

    // Validate pagination bounds (max chunk 1000 for high-speed PostgREST streaming)
    const rawLimit = Number(body.limit)
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 1000) : 1000

    const rawOffset = Number(body.offset)
    const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? rawOffset : 0

    // 4. Query orders & load product category lookup in parallel
    const [orderRpcRes, categoryLookup] = await Promise.all([
      supabaseAdmin.rpc('get_order_list', {
        p_business_id: businessId,
        p_search: search || null,
        p_rules: rules,
        p_limit: limit,
        p_offset: offset,
      }),
      getFullCategoryLookup(businessId, supabaseAdmin),
    ])

    const { data, error } = orderRpcRes
    if (error) {
      console.error('[Orders Export API] Error calling get_order_list:', error)
      return NextResponse.json({ error: error.message || 'Gagal mengambil data pesanan' }, { status: 500 })
    }

    const orders = Array.isArray(data) ? data : []

    // 5. Enrich each order item's category_name in O(1) per item (handles legacy array or stringified JSON)
    for (const o of orders) {
      const items = normalizeOrderItems(o?.items_json)
      if (items.length > 0) {
        o.items_json = items.map((item: any) => ({
          ...item,
          category_name: resolveItemCategory(item, categoryLookup),
        }))
      }
    }

    // 6. Resilient creator attribution enrichment (Graceful fallback before/after DB RPC migration)
    const needsEnrichment = orders.some(o => !o.created_by)
    if (needsEnrichment && orders.length > 0) {
      const internalOrders = orders.filter(o =>
        !o.created_by && ['pos', 'invoice', 'manual'].includes(String(o.source_platform || '').toLowerCase())
      )

      if (internalOrders.length > 0) {
        const orderIds = internalOrders.map(o => o.id).filter(Boolean)
        const dbOrders: any[] = []
        const ID_CHUNK_SIZE = 200
        for (let i = 0; i < orderIds.length; i += ID_CHUNK_SIZE) {
          const chunk = orderIds.slice(i, i + ID_CHUNK_SIZE)
          const { data: chunkRows } = await supabaseAdmin
            .from('orders')
            .select('id, user_id, shift_id, pos_shifts(cashier_name), profiles:user_id(full_name, email)')
            .in('id', chunk)
          if (chunkRows && chunkRows.length > 0) {
            dbOrders.push(...chunkRows)
          }
        }

        if (dbOrders.length > 0) {
          const map = new Map<string, any>()
          dbOrders.forEach((d: any) => map.set(d.id, d))

          orders.forEach((o: any) => {
            if (!o.created_by) {
              const matched = map.get(o.id)
              if (matched) {
                const cashier = matched.pos_shifts?.cashier_name
                const profileName = matched.profiles?.full_name || matched.profiles?.email
                if (cashier && cashier.trim()) {
                  o.created_by = cashier.trim()
                } else if (profileName && profileName.trim()) {
                  o.created_by = profileName.trim()
                }
              }
            }
          })
        }
      }

      // Assign system label for integration platforms if still empty
      orders.forEach((o: any) => {
        if (!o.created_by) {
          const plat = String(o.source_platform || '').trim()
          const lower = plat.toLowerCase()
          if (lower && !['manual', 'pos', 'invoice'].includes(lower)) {
            o.created_by = `Sistem (${plat})`
          } else {
            o.created_by = 'Sistem'
          }
        }
      })
    }

    return NextResponse.json({
      success: true,
      orders,
      offset,
      limit,
      count: orders.length,
    })
  } catch (err: any) {
    console.error('[Orders Export API] Unhandled server error:', err)
    return NextResponse.json({ error: err.message || 'Internal server error' }, { status: 500 })
  }
}
