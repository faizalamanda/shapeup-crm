import { findCachedPurchaseById, upsertPurchaseInCache } from '@/app/purchases/lib/purchaseCache'
import type {
  PaymentStatusView,
  PurchasePaymentBatchItem,
  PurchasePaymentSummary,
  UnpaidVendorGroup
} from './paymentTypes'

type CacheEntry<T> = { data: T; ts: number }

const listMemCache = new Map<string, CacheEntry<{ data: PurchasePaymentBatchItem[]; totalCount: number; canVoid?: boolean }>>()
const summaryMemCache = new Map<string, CacheEntry<PurchasePaymentSummary>>()
const unpaidVendorsMemCache = new Map<string, CacheEntry<{ vendors: UnpaidVendorGroup[]; today: string }>>()

const STORAGE_NS = 'su_purchase_payments_v1_'
const LIST_PREFIX = `${STORAGE_NS}list_`
const SUMMARY_PREFIX = `${STORAGE_NS}summary_`
const UNPAID_PREFIX = `${STORAGE_NS}unpaid_`

const BROADCAST_CHANNEL = 'su_purchase_payments_sync_v1'
const CUSTOM_EVENT = 'shapeup:purchase_payments_updated'

let bc: BroadcastChannel | null = null
if (typeof window !== 'undefined' && typeof BroadcastChannel !== 'undefined') {
  try {
    bc = new BroadcastChannel(BROADCAST_CHANNEL)
  } catch {
    bc = null
  }
}

function broadcastPaymentsSync(businessId: string): void {
  if (typeof window === 'undefined' || !businessId) return
  const payload = { businessId, ts: Date.now() }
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

export function subscribePurchasePaymentsSync(businessId: string, onSync: () => void): () => void {
  if (typeof window === 'undefined' || !businessId) return () => {}

  const onMessage = (ev: MessageEvent<{ businessId?: string }>) => {
    if (ev.data?.businessId !== businessId) return
    const listPrefix = `${LIST_PREFIX}${businessId}_`
    for (const k of listMemCache.keys()) {
      if (k.startsWith(listPrefix)) listMemCache.delete(k)
    }
    summaryMemCache.delete(`${SUMMARY_PREFIX}${businessId}`)
    unpaidVendorsMemCache.delete(`${UNPAID_PREFIX}${businessId}`)
    onSync()
  }

  const onCustom = (ev: Event) => {
    const detail = (ev as CustomEvent<{ businessId?: string }>).detail
    if (detail?.businessId === businessId) onSync()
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

function evictOldestPaymentStorage(): void {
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
    evictOldestPaymentStorage()
    try {
      localStorage.setItem(key, serialized)
    } catch {
      /* ignore if over quota */
    }
  }
}

export function getCachedPaymentsList(
  businessId: string,
  cacheKey: string
): { data: PurchasePaymentBatchItem[]; totalCount: number; canVoid?: boolean } | null {
  if (!businessId) return null
  const fullKey = `${LIST_PREFIX}${businessId}_${cacheKey}`
  const mem = listMemCache.get(fullKey)
  if (mem) return mem.data
  const stored = readStorage<{ data: PurchasePaymentBatchItem[]; totalCount: number; canVoid?: boolean }>(fullKey)
  if (stored) {
    listMemCache.set(fullKey, stored)
    return stored.data
  }
  return null
}

export function setCachedPaymentsList(
  businessId: string,
  cacheKey: string,
  data: PurchasePaymentBatchItem[],
  totalCount: number,
  canVoid?: boolean
): void {
  if (!businessId) return
  const fullKey = `${LIST_PREFIX}${businessId}_${cacheKey}`
  const entry = { data: { data, totalCount, canVoid }, ts: Date.now() }
  listMemCache.set(fullKey, entry)
  writeStorage(fullKey, entry)
}

export function getCachedPaymentSummary(businessId: string): PurchasePaymentSummary | null {
  if (!businessId) return null
  const key = `${SUMMARY_PREFIX}${businessId}`
  const mem = summaryMemCache.get(key)
  if (mem) return mem.data
  const stored = readStorage<PurchasePaymentSummary>(key)
  if (stored) {
    summaryMemCache.set(key, stored)
    return stored.data
  }
  return null
}

export function setCachedPaymentSummary(businessId: string, summary: PurchasePaymentSummary): void {
  if (!businessId) return
  const key = `${SUMMARY_PREFIX}${businessId}`
  const entry = { data: summary, ts: Date.now() }
  summaryMemCache.set(key, entry)
  writeStorage(key, entry)
}

export function getCachedUnpaidVendors(
  businessId: string
): { vendors: UnpaidVendorGroup[]; today: string } | null {
  if (!businessId) return null
  const key = `${UNPAID_PREFIX}${businessId}`
  const mem = unpaidVendorsMemCache.get(key)
  if (mem) return mem.data
  const stored = readStorage<{ vendors: UnpaidVendorGroup[]; today: string }>(key)
  if (stored) {
    unpaidVendorsMemCache.set(key, stored)
    return stored.data
  }
  return null
}

export function setCachedUnpaidVendors(
  businessId: string,
  vendors: UnpaidVendorGroup[],
  today: string
): void {
  if (!businessId) return
  const key = `${UNPAID_PREFIX}${businessId}`
  const entry = { data: { vendors, today }, ts: Date.now() }
  unpaidVendorsMemCache.set(key, entry)
  writeStorage(key, entry)
}

function extractViewFromKey(suffix: string): PaymentStatusView {
  const first = suffix.split('_')[0]
  if (first === 'posted' || first === 'partial_void' || first === 'void' || first === 'credit') {
    return first
  }
  return 'all'
}

function matchesStatusView(item: PurchasePaymentBatchItem, view: PaymentStatusView): boolean {
  if (view === 'all') return true
  if (view === 'credit') return item.is_supplier_credit
  return item.status === view
}

/**
 * 0ms View-Aware Optimistic Upsert:
 * Prepends or updates a payment batch across all cached list views, patches KPI summary,
 * invalidates unpaid vendors cache, and syncs affected purchases in purchaseCache.ts.
 */
export function upsertPaymentBatchInCache(
  businessId: string,
  saved: PurchasePaymentBatchItem,
  updatedPurchases?: { id: string; amount_paid: number; payment_status: 'unpaid' | 'partial' | 'paid'; remaining?: number }[]
): void {
  if (!businessId || !saved?.id) return
  const prefix = `${LIST_PREFIX}${businessId}_`

  const patchEntry = (
    fullKey: string,
    entry: CacheEntry<{ data: PurchasePaymentBatchItem[]; totalCount: number; canVoid?: boolean }>
  ) => {
    const view = extractViewFromKey(fullKey.slice(prefix.length))
    const exists = entry.data.data.some(x => x.id === saved.id)
    const shouldInclude = matchesStatusView(saved, view)
    let nextData = entry.data.data
    let nextCount = entry.data.totalCount

    if (exists && !shouldInclude) {
      nextData = nextData.filter(x => x.id !== saved.id)
      nextCount = Math.max(0, nextCount - 1)
    } else if (exists) {
      nextData = nextData.map(x => (x.id === saved.id ? { ...x, ...saved } : x))
    } else if (shouldInclude) {
      nextData = [saved, ...nextData]
      nextCount += 1
    } else {
      return entry
    }
    return { data: { ...entry.data, data: nextData, totalCount: nextCount }, ts: Date.now() }
  }

  const handled = new Set<string>()
  for (const [k, v] of listMemCache.entries()) {
    if (k.startsWith(prefix)) {
      const updated = patchEntry(k, v)
      listMemCache.set(k, updated)
      writeStorage(k, updated)
      handled.add(k)
    }
  }

  if (typeof window !== 'undefined') {
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i)
        if (!k || !k.startsWith(prefix) || handled.has(k)) continue
        const stored = readStorage<{ data: PurchasePaymentBatchItem[]; totalCount: number; canVoid?: boolean }>(k)
        if (stored) {
          const updated = patchEntry(k, stored)
          listMemCache.set(k, updated)
          writeStorage(k, updated)
        }
      }
    } catch {
      /* ignore */
    }
  }

  // Clear unpaid vendors cache so Tab 2 reflects latest balances immediately on next view
  const unpaidKey = `${UNPAID_PREFIX}${businessId}`
  unpaidVendorsMemCache.delete(unpaidKey)
  if (typeof window !== 'undefined') {
    try {
      localStorage.removeItem(unpaidKey)
    } catch {
      /* ignore */
    }
  }

  // Cross-module 0ms sync into /purchases cache
  if (Array.isArray(updatedPurchases) && updatedPurchases.length > 0) {
    for (const up of updatedPurchases) {
      const cachedPur = findCachedPurchaseById(businessId, up.id)
      if (cachedPur) {
        upsertPurchaseInCache(
          businessId,
          {
            ...cachedPur,
            amount_paid: up.amount_paid,
            payment_status: up.payment_status,
            gl_payable_balance: typeof up.remaining === 'number' ? up.remaining : cachedPur.gl_payable_balance
          },
          true
        )
      }
    }
  }

  broadcastPaymentsSync(businessId)
}
