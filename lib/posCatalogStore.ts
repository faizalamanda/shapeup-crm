"use client"

/**
 * ─── Client-Side Reactive POS Catalog & Category Store ──────────────────────
 *
 * Arsitektur State Katalog Kasir Terpusat (5-Pillar Zero-Latency Architecture):
 * 1. L1 Cache (In-Memory RAM Map per businessId): Akses 0ms saat navigasi POSHub <-> POSWorkspace.
 * 2. L2 Cache (sessionStorage `su_pos_cat_v1_${businessId}`): Akses 0ms saat reload browser.
 * 3. Speculative Background Prefetching: Mengunduh katalog produk saat kasir membuka POSHub.
 * 4. Stale-While-Revalidate (SWR): Menampilkan katalog lokal seketika (0ms), revalidasi di background.
 * 5. Optimistic Local Stock Mutation: Mengurangi stok produk di memori setelah transaksi sukses.
 */

import { useState, useEffect, useCallback, useRef } from 'react'
import { fetchAllSupabaseRows, fetchAllBusinessProducts } from '@/lib/chunkedQueryHelper'
import { WholesaleTier } from '@/lib/pricing/wholesalePricing'
import { parseProductSearchQuery, rankProductsByQuery } from '@/lib/productSearchHelper'

// ─── Types & Constants ───────────────────────────────────────────────────────

export type PosSalesType = 'basic' | 'dine_in' | 'take_away'

export interface PosPriceTiers {
  dine_in?: number | null
  take_away?: number | null
  [key: string]: number | null | undefined
}

export interface PosCatalogItem {
  id: string
  business_id: string
  name: string
  sku?: string | null
  price: number
  cost_price: number
  stock_quantity: number
  stock_type: string
  category_id?: string | null
  type?: string
  unit?: string
  pricing_type?: string
  min_area?: number
  min_price?: number
  min_stock_alert?: number
  external_id?: string | null
  price_tiers?: PosPriceTiers | null
  wholesale_tiers?: WholesaleTier[] | null
  has_variants?: boolean
  prevent_below_hpp?: boolean
  product_variants?: any[]
  product_modifiers?: any[]
  [key: string]: any
}

/**
 * SSOT Price Resolver untuk Produk & Varian di POS:
 * Menghormati pilihan Sales Type ('basic' | 'dine_in' | 'take_away'),
 * dan otomatis fallback ke harga dasar (price) tanpa merusak produk lama
 * yang tidak memiliki price_tiers.
 */
export function resolvePosItemPrice(
  item: { price?: number | null; price_tiers?: PosPriceTiers | null } | null | undefined,
  salesType: PosSalesType = 'basic',
  fallbackBasePrice = 0
): number {
  if (!item) return fallbackBasePrice
  const tiers = item.price_tiers && typeof item.price_tiers === 'object' ? item.price_tiers : null

  if (salesType !== 'basic' && tiers) {
    const tierVal = Number(tiers[salesType])
    if (Number.isFinite(tierVal) && tierVal > 0) {
      return tierVal
    }
  }

  const baseVal = Number(item.price)
  if (Number.isFinite(baseVal) && baseVal > 0) {
    return baseVal
  }

  // Fallback jika base price 0 tetapi punya harga di dine_in / take_away (kasus umum CSV Moka POS)
  if (tiers) {
    const dineInVal = Number(tiers.dine_in)
    if (Number.isFinite(dineInVal) && dineInVal > 0) return dineInVal
    const takeAwayVal = Number(tiers.take_away)
    if (Number.isFinite(takeAwayVal) && takeAwayVal > 0) return takeAwayVal
  }

  return Number.isFinite(baseVal) && baseVal >= 0 ? baseVal : fallbackBasePrice
}

export interface PosCategoryItem {
  id: string
  business_id: string
  name: string
  color?: string
  [key: string]: any
}

interface L1PosCatalogEntry {
  products: PosCatalogItem[]
  categories: PosCategoryItem[]
  ts: number
  catSchemaV?: number
}

const CAT_SCHEMA_VERSION = 2
const L1_STALE_MS = 60_000        // Background recheck after 60s
const L2_TTL_MS = 10 * 60_000     // sessionStorage valid for 10 minutes
const BROADCAST_CHANNEL_NAME = 'shapeup_pos_catalog_sync_v2'
const CUSTOM_EVENT_NAME = 'shapeup:pos_catalog_updated'

export const POS_SLIM_PRODUCT_SELECT_VARIANTS =
  '*, product_variants(*), product_modifiers(*)'

export const POS_SLIM_PRODUCT_SELECT_VARIANTS_ONLY =
  '*, product_variants(*)'

export const POS_SLIM_PRODUCT_SELECT_FALLBACK =
  'id, business_id, name, sku, price, cost_price, stock_quantity, stock_type, category_id, type'

function getL2Key(businessId: string): string {
  return `su_pos_cat_v2_${businessId}`
}

// ─── L1 In-Memory Store & In-Flight Registry ────────────────────────────────

const l1Store = new Map<string, L1PosCatalogEntry>()
const inFlightFetches = new Map<string, Promise<{ products: PosCatalogItem[]; categories: PosCategoryItem[] }>>()
const listeners = new Set<(businessId: string) => void>()

function emitChange(businessId: string) {
  listeners.forEach((listener) => {
    try {
      listener(businessId)
    } catch (e) {
      console.error('[posCatalogStore] Listener error:', e)
    }
  })
}

// ─── L2 SessionStorage Cache Helpers ────────────────────────────────────────

function readL2Cache(businessId: string): L1PosCatalogEntry | null {
  if (typeof window === 'undefined' || !businessId) return null
  try {
    const raw = sessionStorage.getItem(getL2Key(businessId))
    if (!raw) return null
    const parsed = JSON.parse(raw) as L1PosCatalogEntry
    if (!parsed || !Array.isArray(parsed.products) || !Array.isArray(parsed.categories)) return null
    if (Date.now() - parsed.ts > L2_TTL_MS) return null
    return parsed
  } catch {
    return null
  }
}

function needsCategoryRevalidation(entry?: L1PosCatalogEntry | null): boolean {
  if (!entry) return true
  return entry.catSchemaV !== CAT_SCHEMA_VERSION
}

function writeL2Cache(
  businessId: string,
  products: PosCatalogItem[],
  categories: PosCategoryItem[],
  ts = Date.now(),
  catSchemaV?: number
) {
  if (typeof window === 'undefined' || !businessId) return
  try {
    // Quota guard: for very large product catalogs (> 500 items), strip description/extra metadata
    const slimProducts = products.length > 500
      ? products.map((p) => ({
          id: p.id,
          business_id: p.business_id,
          name: p.name,
          sku: p.sku,
          price: p.price,
          price_tiers: p.price_tiers,
          cost_price: p.cost_price,
          stock_quantity: p.stock_quantity,
          stock_type: p.stock_type,
          category_id: p.category_id,
          type: p.type,
          unit: p.unit,
          pricing_type: p.pricing_type,
          min_area: p.min_area,
          min_price: p.min_price,
          has_variants: Boolean((Array.isArray(p.product_variants) && p.product_variants.length > 0) || p.has_variants),
          prevent_below_hpp: p.prevent_below_hpp,
          product_variants: p.product_variants,
          product_modifiers: p.product_modifiers,
        }))
      : products

    sessionStorage.setItem(
      getL2Key(businessId),
      JSON.stringify({ products: slimProducts, categories, ts, catSchemaV })
    )
  } catch {
    // If quota exceeded, silently continue (L1 RAM cache still works 100%)
  }
}

// ─── Global Broadcast Channel Setup ─────────────────────────────────────────

let broadcastChannel: BroadcastChannel | null = null

if (typeof window !== 'undefined' && typeof BroadcastChannel !== 'undefined') {
  try {
    broadcastChannel = new BroadcastChannel(BROADCAST_CHANNEL_NAME)
    broadcastChannel.onmessage = (event) => {
      const data = event.data
      if (data && data.type === 'POS_CATALOG_MUTATION' && data.businessId) {
        if (data.action === 'invalidate') {
          invalidatePosCatalogCache(data.businessId, false)
        } else if (data.action === 'stock_decrement' && Array.isArray(data.soldItems)) {
          applyLocalStockDecrement(data.businessId, data.soldItems, false)
        } else if (data.action === 'upsert_items' && Array.isArray(data.items)) {
          upsertPosCatalogItems(data.businessId, data.items, false)
        }
      }
    }
  } catch {}
}

// ─── Invalidate & Local Stock Mutation ──────────────────────────────────────

export function invalidatePosCatalogCache(businessId?: string, broadcast = true): void {
  if (businessId) {
    l1Store.delete(businessId)
    if (typeof window !== 'undefined') {
      try {
        sessionStorage.removeItem(getL2Key(businessId))
        sessionStorage.removeItem(`su_pos_cat_v1_${businessId}`)
        sessionStorage.removeItem(`su_products_data_${businessId}`)
      } catch {}
    }
    emitChange(businessId)
  } else {
    l1Store.clear()
    if (typeof window !== 'undefined') {
      try {
        for (let i = sessionStorage.length - 1; i >= 0; i--) {
          const k = sessionStorage.key(i)
          if (k && (k.startsWith('su_pos_cat_v1_') || k.startsWith('su_pos_cat_v2_') || k.startsWith('su_products_data_'))) {
            sessionStorage.removeItem(k)
          }
        }
      } catch {}
    }
    listeners.forEach((fn) => fn(''))
  }

  if (broadcast && typeof window !== 'undefined') {
    try {
      broadcastChannel?.postMessage({
        type: 'POS_CATALOG_MUTATION',
        businessId,
        action: 'invalidate'
      })
      window.dispatchEvent(
        new CustomEvent(CUSTOM_EVENT_NAME, {
          detail: { businessId, action: 'invalidate' }
        })
      )
    } catch {}
  }
}

export function upsertPosCatalogItems(
  businessId: string,
  newItems: PosCatalogItem[],
  broadcast = true
): void {
  if (!businessId || !newItems || newItems.length === 0) return

  const entry = l1Store.get(businessId) || readL2Cache(businessId)
  const currentProds = entry?.products || []
  const currentCats = entry?.categories || []

  const itemMap = new Map(currentProds.map((p) => [p.id, p]))
  let hasNew = false

  for (const item of newItems) {
    if (!item?.id) continue
    const existing = itemMap.get(item.id)
    if (!existing || JSON.stringify(existing) !== JSON.stringify(item)) {
      itemMap.set(item.id, {
        ...existing,
        ...item,
        has_variants: Boolean((Array.isArray(item.product_variants) && item.product_variants.length > 0) || item.has_variants)
      })
      hasNew = true
    }
  }

  if (!hasNew) return

  const updatedProducts = Array.from(itemMap.values()).sort((a, b) =>
    (a.name || '').localeCompare(b.name || '')
  )

  const now = Date.now()
  const preservedSchemaV = entry?.catSchemaV
  l1Store.set(businessId, { products: updatedProducts, categories: currentCats, ts: now, catSchemaV: preservedSchemaV })
  writeL2Cache(businessId, updatedProducts, currentCats, now, preservedSchemaV)
  emitChange(businessId)

  if (broadcast && typeof window !== 'undefined') {
    try {
      broadcastChannel?.postMessage({
        type: 'POS_CATALOG_MUTATION',
        businessId,
        action: 'upsert_items',
        items: newItems
      })
      window.dispatchEvent(
        new CustomEvent(CUSTOM_EVENT_NAME, {
          detail: { businessId, action: 'upsert_items', items: newItems }
        })
      )
    } catch {}
  }
}

export function applyLocalStockDecrement(
  businessId: string,
  soldItems: { productId: string; variantId?: string; quantity: number }[],
  broadcast = true
): void {
  if (!businessId || !soldItems || soldItems.length === 0) return

  const entry = l1Store.get(businessId) || readL2Cache(businessId)
  if (!entry) return

  const nextProducts = entry.products.map((p) => {
    const sold = soldItems.find((s) => s.productId === p.id)
    if (!sold) return p

    let updatedProduct = { ...p }

    // If item has variants and variant was sold
    if (sold.variantId && Array.isArray(p.product_variants)) {
      const nextVariants = p.product_variants.map((v: any) => {
        if (v.id === sold.variantId) {
          return {
            ...v,
            stock_quantity: Math.max(0, Number(v.stock_quantity || 0) - sold.quantity)
          }
        }
        return v
      })
      updatedProduct.product_variants = nextVariants
    }

    // Decrement main product physical stock if tracked
    if (p.stock_type === 'tracked') {
      updatedProduct.stock_quantity = Math.max(0, Number(p.stock_quantity || 0) - sold.quantity)
    }

    return updatedProduct
  })

  const now = Date.now()
  l1Store.set(businessId, { products: nextProducts, categories: entry.categories, ts: now, catSchemaV: entry.catSchemaV })
  writeL2Cache(businessId, nextProducts, entry.categories, now, entry.catSchemaV)
  emitChange(businessId)

  if (broadcast && typeof window !== 'undefined') {
    try {
      broadcastChannel?.postMessage({
        type: 'POS_CATALOG_MUTATION',
        businessId,
        action: 'stock_decrement',
        soldItems
      })
      window.dispatchEvent(
        new CustomEvent(CUSTOM_EVENT_NAME, {
          detail: { businessId, action: 'stock_decrement', soldItems }
        })
      )
    } catch {}
  }
}

// ─── Fetcher & Prefetcher ───────────────────────────────────────────────────

async function fetchBusinessCategories(
  supabaseClient: any,
  businessId: string,
  hasCategorizedProducts: boolean,
  previousCategories: PosCategoryItem[] = []
): Promise<{ categories: PosCategoryItem[]; ok: boolean }> {
  let directError: any = null

  // Stage 1: Deterministic chunked query on real schema columns (id, business_id, name)
  try {
    const rows = await fetchAllSupabaseRows<PosCategoryItem>((from, to) =>
      supabaseClient
        .from('categories')
        .select('id, business_id, name')
        .eq('business_id', businessId)
        .order('name', { ascending: true })
        .order('id', { ascending: true })
        .range(from, to)
    )
    if (rows.length > 0 || !hasCategorizedProducts) {
      return { categories: rows, ok: true }
    }
  } catch (err) {
    directError = err
    // Stage 2: Minimal select('id, name') fallback
    try {
      const { data, error } = await supabaseClient
        .from('categories')
        .select('id, name')
        .eq('business_id', businessId)
        .order('name', { ascending: true })
      if (!error && Array.isArray(data)) {
        const mapped: PosCategoryItem[] = data.map((c: any) => ({
          id: c.id,
          business_id: businessId,
          name: c.name
        }))
        if (mapped.length > 0 || !hasCategorizedProducts) {
          return { categories: mapped, ok: true }
        }
      } else if (error) {
        directError = error
      }
    } catch (stage2Err) {
      directError = stage2Err
    }
  }

  // Stage 3: Multi-tenant API fallback (/api/pos/stations with explicit business_id + x-business-id)
  // Triggered only if browser client errored or returned 0 categories despite categorized products
  if (typeof window !== 'undefined' && (directError || hasCategorizedProducts)) {
    try {
      const res = await fetch(`/api/pos/stations?business_id=${encodeURIComponent(businessId)}`, {
        headers: { 'x-business-id': businessId }
      })
      const data = res.ok ? await res.json().catch(() => null) : null
      if (Array.isArray(data?.categories) && data.categories.length > 0) {
        const apiCats: PosCategoryItem[] = data.categories.map((c: any) => ({
          id: c.id,
          business_id: businessId,
          name: c.name
        }))
        return { categories: apiCats, ok: true }
      }
    } catch {
      // Non-blocking fallback
    }
  }

  if (directError) {
    console.warn('[posCatalogStore] Categories fetch error:', directError)
    return { categories: previousCategories, ok: false }
  }

  return { categories: [], ok: true }
}

export async function fetchPosCatalog(
  supabaseClient: any,
  businessId: string,
  options?: { forceRefresh?: boolean }
): Promise<{ products: PosCatalogItem[]; categories: PosCategoryItem[] }> {
  if (!businessId) return { products: [], categories: [] }

  const force = Boolean(options?.forceRefresh)

  if (!force) {
    const l1 = l1Store.get(businessId)
    if (l1 && Date.now() - l1.ts < L1_STALE_MS && !needsCategoryRevalidation(l1)) {
      return { products: l1.products, categories: l1.categories }
    }
  }

  const existingPromise = inFlightFetches.get(businessId)
  if (existingPromise && !force) {
    return existingPromise
  }

  const prevCached = l1Store.get(businessId) || readL2Cache(businessId)
  const prevCats = Array.isArray(prevCached?.categories) ? prevCached.categories : []

  let fetchTask: Promise<{ products: PosCatalogItem[]; categories: PosCategoryItem[] }> | undefined
  fetchTask = (async () => {
    try {
      const [prods, initialCatsRes] = await Promise.all([
        fetchAllBusinessProducts<PosCatalogItem>(supabaseClient, businessId, {
          selectWithVariants: POS_SLIM_PRODUCT_SELECT_VARIANTS,
          selectVariantsOnly: POS_SLIM_PRODUCT_SELECT_VARIANTS_ONLY,
          selectFallback: POS_SLIM_PRODUCT_SELECT_FALLBACK,
        }),
        fetchBusinessCategories(supabaseClient, businessId, false, prevCats)
      ])

      const cleanProducts = (prods || []).map((p: any) => ({
        ...p,
        has_variants: Boolean((Array.isArray(p.product_variants) && p.product_variants.length > 0) || p.has_variants)
      }))

      const hasCategorizedProducts = cleanProducts.some((p) => Boolean(p?.category_id))
      let cleanCategories = initialCatsRes.categories
      let catOk = initialCatsRes.ok

      // If direct client returned empty while products reference category_id, run API fallback
      if (cleanCategories.length === 0 && hasCategorizedProducts) {
        const retryCats = await fetchBusinessCategories(supabaseClient, businessId, true, prevCats)
        cleanCategories = retryCats.categories
        catOk = retryCats.ok
      }

      const now = Date.now()
      const nextSchemaV = catOk ? CAT_SCHEMA_VERSION : undefined
      l1Store.set(businessId, {
        products: cleanProducts,
        categories: cleanCategories,
        ts: now,
        catSchemaV: nextSchemaV
      })
      writeL2Cache(businessId, cleanProducts, cleanCategories, now, nextSchemaV)
      emitChange(businessId)

      return { products: cleanProducts, categories: cleanCategories }
    } catch (err) {
      console.error('[posCatalogStore] Fetch error:', err)

      // Fallback chunked query tanpa relasi jika chunked query dengan varian gagal
      try {
        const [fallbackProds, directCatsRes] = await Promise.all([
          fetchAllSupabaseRows<PosCatalogItem>((from, to) =>
            supabaseClient
              .from('products')
              .select('id, business_id, name, sku, price, cost_price, stock_quantity, stock_type, category_id, type, prevent_below_hpp')
              .eq('business_id', businessId)
              .is('archived_at', null)
              .order('name', { ascending: true })
              .order('id', { ascending: true })
              .range(from, to)
          ),
          fetchBusinessCategories(supabaseClient, businessId, false, prevCats)
        ])

        if (fallbackProds && Array.isArray(fallbackProds) && fallbackProds.length > 0) {
          const cleanFallback = fallbackProds.map((p: any) => ({
            ...p,
            has_variants: Boolean((Array.isArray(p.product_variants) && p.product_variants.length > 0) || p.has_variants)
          }))
          const hasCatProds = cleanFallback.some((p) => Boolean(p?.category_id))
          let fallbackCats = directCatsRes.categories
          let catOk = directCatsRes.ok
          if (fallbackCats.length === 0 && hasCatProds) {
            const retryCats = await fetchBusinessCategories(supabaseClient, businessId, true, prevCats)
            fallbackCats = retryCats.categories
            catOk = retryCats.ok
          }
          const now = Date.now()
          const nextSchemaV = catOk ? CAT_SCHEMA_VERSION : undefined
          l1Store.set(businessId, {
            products: cleanFallback,
            categories: fallbackCats,
            ts: now,
            catSchemaV: nextSchemaV
          })
          writeL2Cache(businessId, cleanFallback, fallbackCats, now, nextSchemaV)
          emitChange(businessId)
          return { products: cleanFallback, categories: fallbackCats }
        }
      } catch (legacyErr) {
        console.warn('[posCatalogStore] Emergency chunked fallback failed:', legacyErr)
      }

      const fallback = l1Store.get(businessId) || readL2Cache(businessId)
      return {
        products: Array.isArray(fallback?.products) ? fallback.products : [],
        categories: Array.isArray(fallback?.categories) ? fallback.categories : []
      }
    } finally {
      if (inFlightFetches.get(businessId) === fetchTask) {
        inFlightFetches.delete(businessId)
      }
    }
  })()

  inFlightFetches.set(businessId, fetchTask)
  return fetchTask
}

/**
 * Live Server Search Fallback untuk POS:
 * Mencari produk dan varian langsung ke server database berdasarkan nama atau SKU,
 * lalu secara otomatis menggabungkan (upsert) hasilnya ke L1 RAM & L2 Cache.
 */
export async function searchPosCatalogServer(
  supabaseClient: any,
  businessId: string,
  query: string
): Promise<PosCatalogItem[]> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return []

  const parsed = parseProductSearchQuery(query)
  if (!businessId || !parsed.clean) return []
  const cleanQ = parsed.postgrestSafe
  if (!cleanQ) return []

  try {
    // 1. Split Name (priority) & SKU (secondary) queries so partial SKU matches
    // never truncate Name matches before BM25F ranking.
    const firstToken = (parsed.tokens[0] || cleanQ).replace(/[,()]/g, '')
    const nameQuery = supabaseClient
      .from('products')
      .select('*')
      .eq('business_id', businessId)
      .is('archived_at', null)
      .ilike('name', `%${firstToken}%`)
      .order('name', { ascending: true })
      .limit(120)

    const skuQuery = parsed.skuActive
      ? supabaseClient
          .from('products')
          .select('*')
          .eq('business_id', businessId)
          .is('archived_at', null)
          .ilike('sku', `%${cleanQ}%`)
          .order('name', { ascending: true })
          .limit(60)
      : Promise.resolve({ data: [] as any[] })

    const varOrFilter = parsed.skuActive
      ? `name.ilike.%${cleanQ}%,sku.ilike.%${cleanQ}%`
      : `name.ilike.%${firstToken}%`

    const varQuery = supabaseClient
      .from('product_variants')
      .select('*')
      .eq('business_id', businessId)
      .or(varOrFilter)
      .limit(120)

    const [nameRes, skuRes, varRes] = await Promise.all([nameQuery, skuQuery, varQuery])

    const prodMap = new Map<string, any>()
    for (const p of nameRes?.data || []) {
      if (p?.id && !prodMap.has(p.id)) prodMap.set(p.id, p)
    }
    for (const p of skuRes?.data || []) {
      if (p?.id && !prodMap.has(p.id)) prodMap.set(p.id, p)
    }
    let prods: any[] = Array.from(prodMap.values())

    // 2. Hydrate parent products from matched variants & fetch all variants for matched products
    try {
      const matchedVars = varRes?.data || []
      const parentIds = Array.from(
        new Set(
          matchedVars
            .map((v: any) => v.product_id)
            .filter((id: string) => id && !prodMap.has(id))
        )
      )

      if (parentIds.length > 0) {
        const { data: extraProds } = await supabaseClient
          .from('products')
          .select('*')
          .eq('business_id', businessId)
          .is('archived_at', null)
          .in('id', parentIds)
        for (const p of extraProds || []) {
          if (p?.id && !prodMap.has(p.id)) {
            prodMap.set(p.id, p)
          }
        }
        prods = Array.from(prodMap.values())
      }

      // Hydrate variants for all matched products via direct indexed query
      const allFoundIds = prods.map((p: any) => p.id).filter(Boolean)
      if (allFoundIds.length > 0) {
        const { data: allVars } = await supabaseClient
          .from('product_variants')
          .select('*')
          .eq('business_id', businessId)
          .in('product_id', allFoundIds)
        const vMap = new Map<string, any[]>()
        for (const v of allVars || []) {
          if (!vMap.has(v.product_id)) vMap.set(v.product_id, [])
          vMap.get(v.product_id)!.push(v)
        }
        prods = prods.map((p: any) => ({
          ...p,
          product_variants: vMap.get(p.id) || []
        }))
      }
    } catch {}

    const ranked = rankProductsByQuery(prods, query)

    const cleanFound: PosCatalogItem[] = ranked.map((p: any) => ({
      ...p,
      has_variants: Boolean((Array.isArray(p.product_variants) && p.product_variants.length > 0) || p.has_variants)
    }))

    if (cleanFound.length > 0) {
      upsertPosCatalogItems(businessId, cleanFound, true)
    }

    return cleanFound
  } catch (err) {
    console.warn('[posCatalogStore] searchPosCatalogServer error:', err)
    return []
  }
}

/**
 * Panggil fungsi ini di POSHub saat kasir melihat sesi shift.
 * Menjamin saat kasir menekan "Buka Register Kasir", katalog sudah 100% siap di memori RAM (0ms).
 */
export function prefetchPosCatalog(supabaseClient: any, businessId: string): void {
  if (!businessId) return
  const l1 = l1Store.get(businessId)
  if (l1 && Date.now() - l1.ts < L1_STALE_MS && !needsCategoryRevalidation(l1)) {
    return // Already fresh in memory
  }
  fetchPosCatalog(supabaseClient, businessId).catch(() => {})
}

// ─── React Hook: usePosCatalog ──────────────────────────────────────────────

export function usePosCatalog(
  supabaseClient: any,
  businessId?: string | null,
  options?: { enabled?: boolean }
) {
  const resolvedBid = (businessId || '').trim()
  const enabled = options?.enabled !== false

  const [state, setState] = useState<{
    products: PosCatalogItem[]
    categories: PosCategoryItem[]
    loading: boolean
    isSyncing: boolean
    lastSyncedAt: number | null
  }>(() => {
    if (!resolvedBid) {
      return { products: [], categories: [], loading: false, isSyncing: false, lastSyncedAt: null }
    }
    const l1 = l1Store.get(resolvedBid)
    if (l1) {
      return {
        products: l1.products,
        categories: l1.categories,
        loading: false,
        isSyncing: false,
        lastSyncedAt: l1.ts
      }
    }
    const l2 = readL2Cache(resolvedBid)
    if (l2) {
      l1Store.set(resolvedBid, l2)
      return {
        products: l2.products,
        categories: l2.categories,
        loading: false,
        isSyncing: false,
        lastSyncedAt: l2.ts
      }
    }
    return { products: [], categories: [], loading: true, isSyncing: false, lastSyncedAt: null }
  })

  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    if (!resolvedBid || !enabled) return

    const syncInBackground = () => {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return
      if (mountedRef.current) {
        setState((prev) => ({ ...prev, isSyncing: true }))
      }
      fetchPosCatalog(supabaseClient, resolvedBid, { forceRefresh: true })
        .then((fresh) => {
          if (mountedRef.current) {
            const latestTs = l1Store.get(resolvedBid)?.ts || Date.now()
            setState({
              products: fresh.products,
              categories: fresh.categories,
              loading: false,
              isSyncing: false,
              lastSyncedAt: latestTs
            })
          }
        })
        .catch(() => {
          if (mountedRef.current) {
            setState((prev) => ({ ...prev, isSyncing: false, loading: false }))
          }
        })
    }

    // Immediately hydrate from L1 or L2 if available
    const l1 = l1Store.get(resolvedBid) || readL2Cache(resolvedBid)
    if (l1) {
      l1Store.set(resolvedBid, l1)
      setState((prev) => ({
        ...prev,
        products: l1.products,
        categories: l1.categories,
        loading: false,
        lastSyncedAt: l1.ts
      }))
    }

    const handleStoreChange = (changedBid: string) => {
      if (!mountedRef.current) return
      if (!changedBid || changedBid === resolvedBid) {
        const latest = l1Store.get(resolvedBid)
        if (latest) {
          setState((prev) => ({
            ...prev,
            products: latest.products,
            categories: latest.categories,
            loading: false,
            lastSyncedAt: latest.ts
          }))
        } else {
          // Cache was invalidated from another tab/modal -> immediately refetch in background
          syncInBackground()
        }
      }
    }

    listeners.add(handleStoreChange)

    // Check if stale, empty, or missing categories from legacy cache on mount/business change
    const needsCatHeal = Boolean(l1 && needsCategoryRevalidation(l1))
    const isStale = !l1 || Date.now() - l1.ts >= L1_STALE_MS || needsCatHeal
    if (isStale) {
      if (!l1) {
        setState({
          products: [],
          categories: [],
          loading: true,
          isSyncing: false,
          lastSyncedAt: null
        })
      } else {
        setState((prev) => ({ ...prev, isSyncing: true }))
      }

      fetchPosCatalog(supabaseClient, resolvedBid)
        .then((fresh) => {
          if (mountedRef.current) {
            const latestTs = l1Store.get(resolvedBid)?.ts || Date.now()
            setState({
              products: fresh.products,
              categories: fresh.categories,
              loading: false,
              isSyncing: false,
              lastSyncedAt: latestTs
            })
          }
        })
        .catch(() => {
          if (mountedRef.current) {
            setState((prev) => ({ ...prev, isSyncing: false, loading: false }))
          }
        })
    }

    // Lifecycle revalidation: visibilitychange, focus, online + 3-minute active polling
    const revalidateIfStale = () => {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return
      const current = l1Store.get(resolvedBid)
      if (!current || Date.now() - current.ts >= L1_STALE_MS || needsCategoryRevalidation(current)) {
        syncInBackground()
      }
    }

    const handleVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        revalidateIfStale()
      }
    }

    const handleWindowFocus = () => {
      revalidateIfStale()
    }

    const handleOnline = () => {
      revalidateIfStale()
    }

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange)
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('focus', handleWindowFocus)
      window.addEventListener('online', handleOnline)
    }

    const intervalId = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return
      if (typeof navigator !== 'undefined' && navigator.onLine === false) return
      syncInBackground()
    }, 180_000)

    return () => {
      listeners.delete(handleStoreChange)
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityChange)
      }
      if (typeof window !== 'undefined') {
        window.removeEventListener('focus', handleWindowFocus)
        window.removeEventListener('online', handleOnline)
      }
      clearInterval(intervalId)
    }
  }, [resolvedBid, enabled, supabaseClient])

  const refresh = useCallback(async () => {
    if (!resolvedBid) return { products: [], categories: [] }
    setState((prev) => ({ ...prev, isSyncing: true }))
    try {
      const fresh = await fetchPosCatalog(supabaseClient, resolvedBid, { forceRefresh: true })
      if (mountedRef.current) {
        const latestTs = l1Store.get(resolvedBid)?.ts || Date.now()
        setState({
          products: fresh.products,
          categories: fresh.categories,
          loading: false,
          isSyncing: false,
          lastSyncedAt: latestTs
        })
      }
      return fresh
    } finally {
      if (mountedRef.current) {
        setState((prev) => ({ ...prev, isSyncing: false, loading: false }))
      }
    }
  }, [resolvedBid, supabaseClient])

  const updateLocalStock = useCallback(
    (soldItems: { productId: string; variantId?: string; quantity: number }[]) => {
      applyLocalStockDecrement(resolvedBid, soldItems)
    },
    [resolvedBid]
  )

  const searchServer = useCallback(
    async (q: string) => {
      if (!resolvedBid || !q.trim()) return []
      return await searchPosCatalogServer(supabaseClient, resolvedBid, q)
    },
    [resolvedBid, supabaseClient]
  )

  return {
    products: Array.isArray(state.products) ? state.products : [],
    categories: Array.isArray(state.categories) ? state.categories : [],
    loading: state.loading,
    isSyncing: state.isSyncing,
    lastSyncedAt: state.lastSyncedAt,
    refresh,
    updateLocalStock,
    searchServer
  }
}
