'use client'

import type { ProductComboboxItem } from '@/components/ProductSelectCombobox'

export interface ProductAlias {
  id: string
  business_id: string
  product_id: string
  variant_id: string | null
  supplier_id: string | null
  supplier_name?: string | null
  alias_name: string
  alias_sku: string | null
  last_unit_price: number | null
  conversion_factor: number
  vendor_uom: string | null
  notes?: string | null
  created_at?: string
  updated_at?: string
}

const CACHE_PREFIX = 'su_prod_aliases_v1_'
const L1_TTL_MS = 30_000

const l1AliasCache = new Map<string, { data: ProductAlias[]; ts: number }>()
const inFlightAliasFetch = new Map<string, Promise<ProductAlias[]>>()

function readL2Aliases(businessId: string): ProductAlias[] | null {
  if (typeof window === 'undefined' || !businessId) return null
  try {
    const raw = sessionStorage.getItem(`${CACHE_PREFIX}${businessId}`)
    if (!raw) return null
    const parsed = JSON.parse(raw)
    if (Array.isArray(parsed?.data)) return parsed.data
  } catch {}
  return null
}

function writeL2Aliases(businessId: string, data: ProductAlias[]): void {
  if (typeof window === 'undefined' || !businessId) return
  try {
    if (data.length > 2000) return
    sessionStorage.setItem(`${CACHE_PREFIX}${businessId}`, JSON.stringify({ data, ts: Date.now() }))
  } catch {}
}

export function getCachedProductAliases(businessId: string): ProductAlias[] | null {
  if (!businessId) return null
  const l1 = l1AliasCache.get(businessId)
  if (l1) return l1.data
  const l2 = readL2Aliases(businessId)
  if (l2) {
    l1AliasCache.set(businessId, { data: l2, ts: Date.now() })
    return l2
  }
  return null
}

export function invalidateProductAliasCache(businessId?: string): void {
  if (businessId) {
    l1AliasCache.delete(businessId)
    if (typeof window !== 'undefined') {
      try {
        sessionStorage.removeItem(`${CACHE_PREFIX}${businessId}`)
      } catch {}
    }
    return
  }
  l1AliasCache.clear()
  if (typeof window !== 'undefined') {
    try {
      for (let i = sessionStorage.length - 1; i >= 0; i--) {
        const k = sessionStorage.key(i)
        if (k && k.startsWith(CACHE_PREFIX)) sessionStorage.removeItem(k)
      }
    } catch {}
  }
}

export async function fetchProductAliases(
  businessId: string,
  options?: { productId?: string; forceRefresh?: boolean }
): Promise<ProductAlias[]> {
  if (!businessId) return []

  const productId = options?.productId
  const force = Boolean(options?.forceRefresh)

  if (!productId && !force) {
    const l1 = l1AliasCache.get(businessId)
    if (l1 && Date.now() - l1.ts < L1_TTL_MS) {
      return l1.data
    }
  }

  const key = productId ? `${businessId}:${productId}` : businessId
  if (!force && inFlightAliasFetch.has(key)) {
    return inFlightAliasFetch.get(key)!
  }

  const promise = (async () => {
    try {
      const params = new URLSearchParams({ business_id: businessId })
      if (productId) params.set('product_id', productId)

      const res = await fetch(`/api/products/aliases?${params.toString()}`)
      if (!res.ok) return []
      const json = await res.json().catch(() => null)
      const list: ProductAlias[] = Array.isArray(json?.aliases) ? json.aliases : []

      if (!productId) {
        l1AliasCache.set(businessId, { data: list, ts: Date.now() })
        writeL2Aliases(businessId, list)
      }
      return list
    } catch {
      return []
    } finally {
      inFlightAliasFetch.delete(key)
    }
  })()

  inFlightAliasFetch.set(key, promise)
  return promise
}

/**
 * Combines internal product/variant items with matching product_aliases for PurchaseForm's ProductSelectCombobox.
 * When an alias is selected, `item.name` remains the alias name (e.g. "A1") while `item.id` & `item.variant_id`
 * point to the internal master product so stock & WAC always book into the master product.
 */
export function buildPurchaseComboboxItems(
  baseItems: ProductComboboxItem[],
  aliases: ProductAlias[],
  supplierId?: string | null
): ProductComboboxItem[] {
  if (!Array.isArray(aliases) || aliases.length === 0) return baseItems

  const baseMap = new Map<string, ProductComboboxItem>()
  for (const b of baseItems) {
    const key = `${b.id}:${b.variant_id || ''}`
    baseMap.set(key, b)
  }

  // Filter aliases: show aliases matching the selected supplier OR general aliases (supplier_id === null).
  // If no supplier is selected yet, show all aliases.
  const filteredAliases = supplierId
    ? aliases.filter(a => !a.supplier_id || a.supplier_id === supplierId)
    : aliases

  // Prioritize supplier-specific aliases before general aliases
  const sortedAliases = [...filteredAliases].sort((a, b) => {
    const aMatch = supplierId && a.supplier_id === supplierId ? 0 : 1
    const bMatch = supplierId && b.supplier_id === supplierId ? 0 : 1
    if (aMatch !== bMatch) return aMatch - bMatch
    return (a.alias_name || '').localeCompare(b.alias_name || '', 'id', { sensitivity: 'base' })
  })

  const aliasItems: ProductComboboxItem[] = []
  for (const a of sortedAliases) {
    const target =
      baseMap.get(`${a.product_id}:${a.variant_id || ''}`) ||
      baseMap.get(`${a.product_id}:`)
    if (!target) continue

    aliasItems.push({
      id: target.id,
      variant_id: a.variant_id || target.variant_id || null,
      name: a.alias_name,
      price: target.price,
      sku: a.alias_sku || target.sku || null,
      cost_price: a.last_unit_price !== null && a.last_unit_price !== undefined ? Number(a.last_unit_price) : target.cost_price,
      stock_quantity: target.stock_quantity,
      stock_type: target.stock_type,
      is_variant: Boolean(a.variant_id || target.is_variant),
      is_alias: true,
      alias_id: a.id,
      target_product_name: target.name,
      target_product_sku: target.sku || null,
      supplier_name: a.supplier_name || null,
    })
  }

  return [...baseItems, ...aliasItems]
}

