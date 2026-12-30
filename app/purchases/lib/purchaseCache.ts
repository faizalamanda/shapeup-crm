import { PURCHASE_VIEWS, type Account, type Purchase, type PurchaseReturn, type PurchaseSummary, type Supplier } from './purchaseTypes'
import type { BusinessTaxRate } from '@/lib/taxEngine'

type CacheEntry<T> = { data: T; ts: number }

export type PurchasePaymentCacheRow = {
  id: string
  date: string
  amount: number
  write_off_amount?: number | null
  payment_method_account_id?: string | null
  notes?: string | null
  status?: string | null
}

export type PurchaseLookupCacheData = {
  suppliers: Supplier[]
  accounts: Account[]
  taxes: BusinessTaxRate[]
  countryCode?: string
  isPkp?: boolean
  defaultTaxInclusive?: boolean
}

const listMemCache = new Map<string, CacheEntry<{ data: Purchase[]; totalCount: number }>>()
const detailMemCache = new Map<string, CacheEntry<Purchase>>()
const summaryMemCache = new Map<string, CacheEntry<PurchaseSummary>>()
const lookupMemCache = new Map<string, CacheEntry<PurchaseLookupCacheData>>()
const productsMemCache = new Map<string, CacheEntry<unknown[]>>()
const paymentsMemCache = new Map<string, CacheEntry<PurchasePaymentCacheRow[]>>()
const returnsMemCache = new Map<string, CacheEntry<PurchaseReturn[]>>()

const STORAGE_NS = 'su_purchases_v2_'
const LIST_PREFIX = `${STORAGE_NS}list_`
const DETAIL_PREFIX = `${STORAGE_NS}detail_`
const SUMMARY_PREFIX = `${STORAGE_NS}summary_`
const LOOKUP_PREFIX = `${STORAGE_NS}lookup_`
const PRODUCTS_PREFIX = `${STORAGE_NS}products_`
const PAYMENTS_PREFIX = `${STORAGE_NS}payments_`
const RETURNS_PREFIX = `${STORAGE_NS}returns_`

const BROADCAST_CHANNEL = 'su_purchases_sync_v1'
const CUSTOM_EVENT = 'shapeup:purchases_updated'

let bc: BroadcastChannel | null = null
if (typeof window !== 'undefined' && typeof BroadcastChannel !== 'undefined') {
  try {
    bc = new BroadcastChannel(BROADCAST_CHANNEL)
  } catch {
    bc = null
  }
}

function broadcastPurchasesSync(businessId: string, purchaseId?: string): void {
  if (typeof window === 'undefined' || !businessId) return
  const payload = { businessId, purchaseId, ts: Date.now() }
  try {
    bc?.postMessage(payload)
  } catch {
    /* ignore */
  }
  try {
    window.dispatchEvent(new CustomEvent(CUSTOM_EVENT, { detail: payload }))
  } catch {
    /* ignore */
  }
}

export function subscribePurchasesSync(businessId: string, onSync: (purchaseId?: string) => void): () => void {
  if (typeof window === 'undefined' || !businessId) return () => {}

  const onMessage = (ev: MessageEvent<{ businessId?: string; purchaseId?: string }>) => {
    if (ev.data?.businessId !== businessId) return
    // Clear L1 mem cache so next read picks up fresh L2 localStorage written by the other tab
    const listPrefix = `${LIST_PREFIX}${businessId}_`
    for (const k of listMemCache.keys()) {
      if (k.startsWith(listPrefix)) listMemCache.delete(k)
    }
    summaryMemCache.delete(`${SUMMARY_PREFIX}${businessId}`)
    if (ev.data.purchaseId) {
      paymentsMemCache.delete(`${PAYMENTS_PREFIX}${businessId}_${ev.data.purchaseId}`)
      returnsMemCache.delete(`${RETURNS_PREFIX}${businessId}_${ev.data.purchaseId}`)
    }
    onSync(ev.data.purchaseId)
  }

  const onCustom = (ev: Event) => {
    const detail = (ev as CustomEvent<{ businessId?: string; purchaseId?: string }>).detail
    if (detail?.businessId === businessId) onSync(detail.purchaseId)
  }

  bc?.addEventListener('message', onMessage)
  window.addEventListener(CUSTOM_EVENT, onCustom)
  return () => {
    bc?.removeEventListener('message', onMessage)
    window.removeEventListener(CUSTOM_EVENT, onCustom)
  }
}

function readStorage<T>(key: string): CacheEntry<T> | null {
  if (typeof window === 'undefined') return null
  try {
    const raw = localStorage.getItem(key)
    return raw ? (JSON.parse(raw) as CacheEntry<T>) : null
  } catch {
    return null
  }
}

function evictOldestPurchaseStorage(): void {
  if (typeof window === 'undefined') return
  try {
    const entries: { key: string; ts: number }[] = []
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i)
      if (!k || !k.startsWith(STORAGE_NS)) continue
      try {
        const parsed = JSON.parse(localStorage.getItem(k) || '{}')
        entries.push({ key: k, ts: Number(parsed.ts || 0) })
      } catch {
        entries.push({ key: k, ts: 0 })
      }
    }
    entries.sort((a, b) => a.ts - b.ts)
    const removeCount = Math.max(1, Math.ceil(entries.length / 3))
    for (let i = 0; i < removeCount && i < entries.length; i++) {
      localStorage.removeItem(entries[i].key)
    }
  } catch {
    /* ignore */
  }
}

function writeStorage<T>(key: string, entry: CacheEntry<T>): void {
  if (typeof window === 'undefined') return
  const serialized = JSON.stringify(entry)
  try {
    localStorage.setItem(key, serialized)
  } catch {
    // Quota guard: evict oldest purchase cache entries and retry once
    evictOldestPurchaseStorage()
    try {
      localStorage.setItem(key, serialized)
    } catch {
      /* ignore if still over quota */
    }
  }
}

export function getCachedPurchasesList(businessId: string, cacheKey: string): { data: Purchase[]; totalCount: number } | null {
  if (!businessId) return null
  const fullKey = `${LIST_PREFIX}${businessId}_${cacheKey}`
  const mem = listMemCache.get(fullKey)
  if (mem) return mem.data
  const stored = readStorage<{ data: Purchase[]; totalCount: number }>(fullKey)
  if (stored) {
    listMemCache.set(fullKey, stored)
    return stored.data
  }
  return null
}

export function setCachedPurchasesList(businessId: string, cacheKey: string, data: Purchase[], totalCount: number): void {
  if (!businessId) return
  const fullKey = `${LIST_PREFIX}${businessId}_${cacheKey}`
  const entry = { data: { data, totalCount }, ts: Date.now() }
  listMemCache.set(fullKey, entry)
  writeStorage(fullKey, entry)
}

export function getCachedPurchaseSummary(businessId: string): PurchaseSummary | null {
  if (!businessId) return null
  const key = `${SUMMARY_PREFIX}${businessId}`
  const mem = summaryMemCache.get(key)
  if (mem) return mem.data
  const stored = readStorage<PurchaseSummary>(key)
  if (stored) {
    summaryMemCache.set(key, stored)
    return stored.data
  }
  return null
}

export function setCachedPurchaseSummary(businessId: string, summary: PurchaseSummary): void {
  if (!businessId) return
  const key = `${SUMMARY_PREFIX}${businessId}`
  const entry = { data: summary, ts: Date.now() }
  summaryMemCache.set(key, entry)
  writeStorage(key, entry)
}

export function getCachedPurchaseLookups(businessId: string): PurchaseLookupCacheData | null {
  if (!businessId) return null
  const key = `${LOOKUP_PREFIX}${businessId}`
  const mem = lookupMemCache.get(key)
  if (mem) return mem.data
  const stored = readStorage<PurchaseLookupCacheData>(key)
  if (stored) {
    lookupMemCache.set(key, stored)
    return stored.data
  }
  return null
}

export function setCachedPurchaseLookups(businessId: string, data: PurchaseLookupCacheData): void {
  if (!businessId) return
  const key = `${LOOKUP_PREFIX}${businessId}`
  const entry = { data, ts: Date.now() }
  lookupMemCache.set(key, entry)
  writeStorage(key, entry)
}

/** 0ms purchase detail lookup: checks detailMemCache -> listMemCache -> localStorage detail -> localStorage lists. */
export function findCachedPurchaseById(businessId: string, purchaseId: string): Purchase | null {
  if (!businessId || !purchaseId) return null
  const detailKey = `${DETAIL_PREFIX}${businessId}_${purchaseId}`
  const memDetail = detailMemCache.get(detailKey)
  if (memDetail) return memDetail.data

  const listPrefix = `${LIST_PREFIX}${businessId}_`
  for (const [k, entry] of listMemCache.entries()) {
    if (!k.startsWith(listPrefix)) continue
    const found = entry.data.data.find(p => p.id === purchaseId)
    if (found) {
      detailMemCache.set(detailKey, { data: found, ts: entry.ts })
      return found
    }
  }

  const storedDetail = readStorage<Purchase>(detailKey)
  if (storedDetail) {
    detailMemCache.set(detailKey, storedDetail)
    return storedDetail.data
  }

  if (typeof window !== 'undefined') {
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i)
        if (!k || !k.startsWith(listPrefix)) continue
        const storedList = readStorage<{ data: Purchase[]; totalCount: number }>(k)
        if (storedList) {
          listMemCache.set(k, storedList)
          const found = storedList.data.data.find(p => p.id === purchaseId)
          if (found) {
            detailMemCache.set(detailKey, { data: found, ts: storedList.ts })
            return found
          }
        }
      }
    } catch {
      /* ignore */
    }
  }
  return null
}

export function setCachedPurchaseDetail(businessId: string, purchase: Purchase): void {
  if (!businessId || !purchase?.id) return
  const key = `${DETAIL_PREFIX}${businessId}_${purchase.id}`
  const entry = { data: purchase, ts: Date.now() }
  detailMemCache.set(key, entry)
  writeStorage(key, entry)
}

/** 0ms product catalog cache (L1 RAM -> L2 sessionStorage -> warm POS catalog fallback). */
export function getCachedPurchaseProducts<T>(businessId: string): T[] | null {
  if (!businessId) return null
  const key = `${PRODUCTS_PREFIX}${businessId}`
  const mem = productsMemCache.get(key)
  if (mem) return mem.data as T[]

  if (typeof window !== 'undefined') {
    try {
      const raw = sessionStorage.getItem(key)
      if (raw) {
        const parsed = JSON.parse(raw) as CacheEntry<T[]>
        if (Array.isArray(parsed?.data)) {
          productsMemCache.set(key, parsed)
          return parsed.data
        }
      }
      // Fallback: if POS catalog is already warm in sessionStorage, reuse it at 0ms!
      const posRaw = sessionStorage.getItem(`su_pos_cat_v2_${businessId}`)
      if (posRaw) {
        const posParsed = JSON.parse(posRaw) as { products?: T[] }
        if (Array.isArray(posParsed?.products) && posParsed.products.length > 0) {
          productsMemCache.set(key, { data: posParsed.products, ts: Date.now() })
          return posParsed.products
        }
      }
    } catch {
      /* ignore */
    }
  }
  return null
}

export function setCachedPurchaseProducts<T>(businessId: string, products: T[]): void {
  if (!businessId || !Array.isArray(products)) return
  const key = `${PRODUCTS_PREFIX}${businessId}`
  const entry: CacheEntry<T[]> = { data: products, ts: Date.now() }
  productsMemCache.set(key, entry)
  if (typeof window !== 'undefined') {
    try {
      sessionStorage.setItem(key, JSON.stringify(entry))
    } catch {
      /* ignore sessionStorage quota exceeded; L1 RAM cache remains active */
    }
  }
}

export function getCachedPurchasePayments(businessId: string, purchaseId: string): PurchasePaymentCacheRow[] | null {
  if (!businessId || !purchaseId) return null
  const key = `${PAYMENTS_PREFIX}${businessId}_${purchaseId}`
  const mem = paymentsMemCache.get(key)
  if (mem) return mem.data
  const stored = readStorage<PurchasePaymentCacheRow[]>(key)
  if (stored) {
    paymentsMemCache.set(key, stored)
    return stored.data
  }
  return null
}

export function setCachedPurchasePayments(businessId: string, purchaseId: string, rows: PurchasePaymentCacheRow[]): void {
  if (!businessId || !purchaseId) return
  const key = `${PAYMENTS_PREFIX}${businessId}_${purchaseId}`
  const entry = { data: rows, ts: Date.now() }
  paymentsMemCache.set(key, entry)
  writeStorage(key, entry)
}

export function invalidatePurchasePaymentsCache(businessId: string, purchaseId: string): void {
  if (!businessId || !purchaseId) return
  const key = `${PAYMENTS_PREFIX}${businessId}_${purchaseId}`
  paymentsMemCache.delete(key)
  if (typeof window !== 'undefined') {
    try {
      localStorage.removeItem(key)
    } catch {
      /* ignore */
    }
  }
}

export function getCachedPurchaseReturns(businessId: string, purchaseId: string): PurchaseReturn[] | null {
  if (!businessId || !purchaseId) return null
  const key = `${RETURNS_PREFIX}${businessId}_${purchaseId}`
  const mem = returnsMemCache.get(key)
  if (mem) return mem.data
  const stored = readStorage<PurchaseReturn[]>(key)
  if (stored) {
    returnsMemCache.set(key, stored)
    return stored.data
  }
  return null
}

export function setCachedPurchaseReturns(businessId: string, purchaseId: string, rows: PurchaseReturn[]): void {
  if (!businessId || !purchaseId) return
  const key = `${RETURNS_PREFIX}${businessId}_${purchaseId}`
  const entry = { data: rows, ts: Date.now() }
  returnsMemCache.set(key, entry)
  writeStorage(key, entry)
}

export function invalidatePurchaseReturnsCache(businessId: string, purchaseId: string): void {
  if (!businessId || !purchaseId) return
  const key = `${RETURNS_PREFIX}${businessId}_${purchaseId}`
  returnsMemCache.delete(key)
  if (typeof window !== 'undefined') {
    try {
      localStorage.removeItem(key)
    } catch {
      /* ignore */
    }
  }
}

const KNOWN_VIEW_KEYS = PURCHASE_VIEWS.map(v => v.key).sort((a, b) => b.length - a.length)

function extractViewFromSuffix(suffix: string): string {
  for (const vk of KNOWN_VIEW_KEYS) {
    if (suffix === vk || suffix.startsWith(`${vk}_`)) return vk
  }
  return suffix.split('_')[0] || 'all'
}

/** Optimistically prepend, update, or remove a saved/voided purchase across all cached list views for 0ms navigation. */
export function upsertPurchaseInCache(businessId: string, saved: Purchase, isEdit: boolean): void {
  if (!businessId || !saved?.id) return
  setCachedPurchaseDetail(businessId, saved)
  const prefix = `${LIST_PREFIX}${businessId}_`

  const matchesView = (cacheKey: string): boolean => {
    const view = extractViewFromSuffix(cacheKey.slice(prefix.length))
    const doc = saved.document_status || 'ordered'
    const rec = saved.receipt_status || 'full'
    if (view === 'all') return true
    if (view === 'draft') return doc === 'draft'
    if (view === 'void') return doc === 'void'
    if (view === 'ordered') return doc === 'ordered'
    if (view === 'awaiting_goods') return doc === 'ordered' && rec !== 'full'
    if (view === 'unpaid') return doc === 'ordered' && saved.payment_status !== 'paid'
    if (view === 'completed') return doc === 'ordered' && rec === 'full' && saved.payment_status === 'paid'
    if (view === 'returned') {
      return doc === 'ordered' && Math.max(Number(saved.returned_total_amount || 0), Number(saved.returned_payable_amount || 0)) > 0.01
    }
    return true
  }

  const patchList = (cacheKey: string, entry: CacheEntry<{ data: Purchase[]; totalCount: number }>) => {
    const exists = entry.data.data.some(p => p.id === saved.id)
    const shouldInclude = matchesView(cacheKey)
    let nextData: Purchase[]
    let nextCount = entry.data.totalCount

    if (exists && !shouldInclude) {
      nextData = entry.data.data.filter(p => p.id !== saved.id)
      nextCount = Math.max(0, nextCount - 1)
    } else if (exists) {
      nextData = entry.data.data.map(p => (p.id === saved.id ? { ...p, ...saved } : p))
    } else if (shouldInclude && !isEdit) {
      nextData = [saved, ...entry.data.data]
      nextCount += 1
    } else {
      return entry
    }
    return { data: { data: nextData, totalCount: nextCount }, ts: Date.now() }
  }

  const handledKeys = new Set<string>()
  for (const [k, v] of listMemCache.entries()) {
    if (k.startsWith(prefix)) {
      const updated = patchList(k, v)
      listMemCache.set(k, updated)
      writeStorage(k, updated)
      handledKeys.add(k)
    }
  }

  if (typeof window !== 'undefined') {
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i)
        if (!k || !k.startsWith(prefix) || handledKeys.has(k)) continue
        const stored = readStorage<{ data: Purchase[]; totalCount: number }>(k)
        if (stored) {
          const updated = patchList(k, stored)
          listMemCache.set(k, updated)
          writeStorage(k, updated)
        }
      }
    } catch {
      /* ignore localStorage access errors */
    }
  }

  broadcastPurchasesSync(businessId, saved.id)
}

/** Remove a deleted draft purchase from all cached list views. */
export function removePurchaseFromCache(businessId: string, purchaseId: string): void {
  if (!businessId || !purchaseId) return
  const detailKey = `${DETAIL_PREFIX}${businessId}_${purchaseId}`
  detailMemCache.delete(detailKey)
  if (typeof window !== 'undefined') {
    try {
      localStorage.removeItem(detailKey)
    } catch {
      /* ignore */
    }
  }
  const prefix = `${LIST_PREFIX}${businessId}_`

  const removeFromEntry = (entry: CacheEntry<{ data: Purchase[]; totalCount: number }>) => {
    if (!entry.data.data.some(p => p.id === purchaseId)) return entry
    return {
      data: {
        data: entry.data.data.filter(p => p.id !== purchaseId),
        totalCount: Math.max(0, entry.data.totalCount - 1)
      },
      ts: Date.now()
    }
  }

  const handledKeys = new Set<string>()
  for (const [k, v] of listMemCache.entries()) {
    if (k.startsWith(prefix)) {
      const updated = removeFromEntry(v)
      listMemCache.set(k, updated)
      writeStorage(k, updated)
      handledKeys.add(k)
    }
  }

  if (typeof window !== 'undefined') {
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i)
        if (!k || !k.startsWith(prefix) || handledKeys.has(k)) continue
        const stored = readStorage<{ data: Purchase[]; totalCount: number }>(k)
        if (stored) {
          const updated = removeFromEntry(stored)
          listMemCache.set(k, updated)
          writeStorage(k, updated)
        }
      }
    } catch {
      /* ignore */
    }
  }

  broadcastPurchasesSync(businessId, purchaseId)
}
