import type { Account, Purchase, PurchaseSummary, Supplier } from './purchaseTypes'
import type { BusinessTaxRate } from '@/lib/taxEngine'

type CacheEntry<T> = { data: T; ts: number }

const listMemCache = new Map<string, CacheEntry<{ data: Purchase[]; totalCount: number }>>()
const summaryMemCache = new Map<string, CacheEntry<PurchaseSummary>>()
const lookupMemCache = new Map<string, CacheEntry<{ suppliers: Supplier[]; accounts: Account[]; taxes: BusinessTaxRate[] }>>()

const LIST_PREFIX = 'su_purchases_list_v1_'
const SUMMARY_PREFIX = 'su_purchases_summary_v1_'
const LOOKUP_PREFIX = 'su_purchases_lookup_v1_'

function readStorage<T>(key: string): CacheEntry<T> | null {
  if (typeof window === 'undefined') return null
  try {
    const raw = sessionStorage.getItem(key)
    return raw ? (JSON.parse(raw) as CacheEntry<T>) : null
  } catch {
    return null
  }
}

function writeStorage<T>(key: string, entry: CacheEntry<T>): void {
  if (typeof window === 'undefined') return
  try {
    sessionStorage.setItem(key, JSON.stringify(entry))
  } catch {
    /* ignore storage quota errors */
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

export function getCachedPurchaseLookups(businessId: string): { suppliers: Supplier[]; accounts: Account[]; taxes: BusinessTaxRate[] } | null {
  if (!businessId) return null
  const key = `${LOOKUP_PREFIX}${businessId}`
  const mem = lookupMemCache.get(key)
  if (mem) return mem.data
  const stored = readStorage<{ suppliers: Supplier[]; accounts: Account[]; taxes: BusinessTaxRate[] }>(key)
  if (stored) {
    lookupMemCache.set(key, stored)
    return stored.data
  }
  return null
}

export function setCachedPurchaseLookups(
  businessId: string,
  data: { suppliers: Supplier[]; accounts: Account[]; taxes: BusinessTaxRate[] }
): void {
  if (!businessId) return
  const key = `${LOOKUP_PREFIX}${businessId}`
  const entry = { data, ts: Date.now() }
  lookupMemCache.set(key, entry)
  writeStorage(key, entry)
}

/** Optimistically prepend or update a saved purchase across cached list views for 0ms return navigation. */
export function upsertPurchaseInCache(businessId: string, saved: Purchase, isEdit: boolean): void {
  if (!businessId || !saved?.id) return
  const prefix = `${LIST_PREFIX}${businessId}_`

  const matchesView = (cacheKey: string): boolean => {
    const view = cacheKey.slice(prefix.length).split('_')[0] || 'all'
    const doc = saved.document_status || 'ordered'
    const rec = saved.receipt_status || 'full'
    if (view === 'all') return true
    if (view === 'draft') return doc === 'draft'
    if (view === 'void') return doc === 'void'
    if (view === 'ordered') return doc === 'ordered'
    if (view === 'awaiting_goods') return doc === 'ordered' && rec !== 'full'
    if (view === 'unpaid') return doc === 'ordered' && saved.payment_status !== 'paid'
    if (view === 'completed') return doc === 'ordered' && rec === 'full' && saved.payment_status === 'paid'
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
      for (let i = 0; i < sessionStorage.length; i++) {
        const k = sessionStorage.key(i)
        if (!k || !k.startsWith(prefix) || handledKeys.has(k)) continue
        const stored = readStorage<{ data: Purchase[]; totalCount: number }>(k)
        if (stored) {
          const updated = patchList(k, stored)
          listMemCache.set(k, updated)
          writeStorage(k, updated)
        }
      }
    } catch {
      /* ignore sessionStorage access errors */
    }
  }
}

