import type { InvoiceLookupData, InvoiceRecord } from './invoiceTypes'

type CacheEntry<T> = { data: T; ts: number }

const listMemCache = new Map<string, CacheEntry<InvoiceRecord[]>>()
const detailMemCache = new Map<string, CacheEntry<InvoiceRecord>>()
const lookupMemCache = new Map<string, CacheEntry<InvoiceLookupData>>()
const productsMemCache = new Map<string, CacheEntry<unknown[]>>()

export type InvoiceListMetaCache = {
  totalCount: number
  summary: {
    overdue: number
    outstanding: number
    draft: number
    paid30Days: number
  }
  facets: {
    channels: string[]
    creators: { id: string; name: string }[]
  }
}
const metaMemCache = new Map<string, CacheEntry<InvoiceListMetaCache>>()

const STORAGE_NS = 'su_invoices_v2_'
const LIST_PREFIX = `${STORAGE_NS}list_`
const DETAIL_PREFIX = `${STORAGE_NS}detail_`
const LOOKUP_PREFIX = `${STORAGE_NS}lookup_`
const PRODUCTS_PREFIX = `${STORAGE_NS}products_`
const META_PREFIX = `${STORAGE_NS}meta_`

const BROADCAST_CHANNEL = 'su_invoices_sync_v1'
const CUSTOM_EVENT = 'shapeup:invoices_updated'

let bc: BroadcastChannel | null = null
if (typeof window !== 'undefined' && typeof BroadcastChannel !== 'undefined') {
  try {
    bc = new BroadcastChannel(BROADCAST_CHANNEL)
  } catch {
    bc = null
  }
}

function broadcastInvoicesSync(businessId: string, invoiceId?: string): void {
  if (typeof window === 'undefined' || !businessId) return
  const payload = { businessId, invoiceId, ts: Date.now() }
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

export function subscribeInvoicesSync(businessId: string, onSync: (invoiceId?: string) => void): () => void {
  if (typeof window === 'undefined' || !businessId) return () => {}

  const onMessage = (ev: MessageEvent<{ businessId?: string; invoiceId?: string }>) => {
    if (ev.data?.businessId !== businessId) return
    const listPrefix = `${LIST_PREFIX}${businessId}_`
    for (const k of listMemCache.keys()) {
      if (k.startsWith(listPrefix)) listMemCache.delete(k)
    }
    onSync(ev.data.invoiceId)
  }

  const onCustom = (ev: Event) => {
    const detail = (ev as CustomEvent<{ businessId?: string; invoiceId?: string }>).detail
    if (detail?.businessId === businessId) onSync(detail.invoiceId)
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

function evictOldestInvoiceStorage(): void {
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
    evictOldestInvoiceStorage()
    try {
      localStorage.setItem(key, serialized)
    } catch {
      /* ignore quota exceeded */
    }
  }
}

export function getCachedInvoiceList(businessId: string, scopeKey = 'all'): InvoiceRecord[] | null {
  if (!businessId) return null
  const key = `${LIST_PREFIX}${businessId}_${scopeKey}`
  const mem = listMemCache.get(key)
  if (mem) return mem.data
  const disk = readStorage<InvoiceRecord[]>(key)
  if (disk?.data) {
    listMemCache.set(key, disk)
    return disk.data
  }
  return null
}

export function setCachedInvoiceList(businessId: string, invoices: InvoiceRecord[], scopeKey = 'all'): void {
  if (!businessId) return
  const key = `${LIST_PREFIX}${businessId}_${scopeKey}`
  const entry = { data: invoices, ts: Date.now() }
  listMemCache.set(key, entry)
  writeStorage(key, entry)
}

export function getCachedInvoiceListMeta(businessId: string): InvoiceListMetaCache | null {
  if (!businessId) return null
  const key = `${META_PREFIX}${businessId}`
  const mem = metaMemCache.get(key)
  if (mem) return mem.data
  const disk = readStorage<InvoiceListMetaCache>(key)
  if (disk?.data) {
    metaMemCache.set(key, disk)
    return disk.data
  }
  return null
}

export function setCachedInvoiceListMeta(businessId: string, meta: InvoiceListMetaCache): void {
  if (!businessId) return
  const key = `${META_PREFIX}${businessId}`
  const entry = { data: meta, ts: Date.now() }
  metaMemCache.set(key, entry)
  writeStorage(key, entry)
}

export function findCachedInvoiceById(businessId: string, invoiceId: string): InvoiceRecord | null {
  if (!businessId || !invoiceId) return null

  const detailKey = `${DETAIL_PREFIX}${businessId}_${invoiceId}`
  const memDetail = detailMemCache.get(detailKey)
  if (memDetail?.data) return memDetail.data

  const listPrefix = `${LIST_PREFIX}${businessId}_`
  for (const [k, v] of listMemCache.entries()) {
    if (!k.startsWith(listPrefix)) continue
    const found = v.data?.find(inv => inv.id === invoiceId)
    if (found) return found
  }

  const diskDetail = readStorage<InvoiceRecord>(detailKey)
  if (diskDetail?.data) {
    detailMemCache.set(detailKey, diskDetail)
    return diskDetail.data
  }

  const cachedAll = getCachedInvoiceList(businessId, 'all')
  const foundInList = cachedAll?.find(inv => inv.id === invoiceId)
  if (foundInList) return foundInList

  return null
}

export function setCachedInvoiceDetail(businessId: string, invoice: InvoiceRecord): void {
  if (!businessId || !invoice?.id) return
  const key = `${DETAIL_PREFIX}${businessId}_${invoice.id}`
  const entry = { data: invoice, ts: Date.now() }
  detailMemCache.set(key, entry)
  writeStorage(key, entry)
}

export function upsertInvoiceInCache(businessId: string, invoice: InvoiceRecord): void {
  if (!businessId || !invoice?.id) return
  setCachedInvoiceDetail(businessId, invoice)

  const listPrefix = `${LIST_PREFIX}${businessId}_`
  for (const [k, v] of listMemCache.entries()) {
    if (!k.startsWith(listPrefix)) continue
    const idx = v.data.findIndex(item => item.id === invoice.id)
    const nextList = idx >= 0
      ? v.data.map((item, i) => (i === idx ? { ...item, ...invoice } : item))
      : [invoice, ...v.data]
    const updatedEntry = { data: nextList, ts: Date.now() }
    listMemCache.set(k, updatedEntry)
    writeStorage(k, updatedEntry)
  }

  broadcastInvoicesSync(businessId, invoice.id)
}

export function invalidateInvoiceCache(businessId: string, invoiceId?: string): void {
  if (!businessId) return
  const listPrefix = `${LIST_PREFIX}${businessId}_`
  for (const k of listMemCache.keys()) {
    if (k.startsWith(listPrefix)) listMemCache.delete(k)
  }
  metaMemCache.delete(`${META_PREFIX}${businessId}`)
  if (invoiceId) {
    detailMemCache.delete(`${DETAIL_PREFIX}${businessId}_${invoiceId}`)
  }
  broadcastInvoicesSync(businessId, invoiceId)
}

export function getCachedInvoiceLookups(businessId: string): InvoiceLookupData | null {
  if (!businessId) return null
  const key = `${LOOKUP_PREFIX}${businessId}`
  const mem = lookupMemCache.get(key)
  if (mem) return mem.data
  const disk = readStorage<InvoiceLookupData>(key)
  if (disk?.data) {
    lookupMemCache.set(key, disk)
    return disk.data
  }
  return null
}

export function setCachedInvoiceLookups(businessId: string, data: InvoiceLookupData): void {
  if (!businessId) return
  const key = `${LOOKUP_PREFIX}${businessId}`
  const entry = { data, ts: Date.now() }
  lookupMemCache.set(key, entry)
  writeStorage(key, entry)
}

export function getCachedInvoiceProducts<T = unknown>(businessId: string): T[] | null {
  if (!businessId) return null
  const key = `${PRODUCTS_PREFIX}${businessId}`
  const mem = productsMemCache.get(key)
  if (mem) return mem.data as T[]

  const disk = readStorage<T[]>(key)
  if (disk?.data) {
    productsMemCache.set(key, disk)
    return disk.data
  }

  // Warm fallback: reuse POS or Purchase product catalog cache if already present in browser
  if (typeof window !== 'undefined') {
    try {
      const posRaw = sessionStorage.getItem(`su_pos_cat_v2_${businessId}`)
      if (posRaw) {
        const parsed = JSON.parse(posRaw)
        const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.products) ? parsed.products : null
        if (list && list.length > 0) return list as T[]
      }
    } catch {
      /* ignore */
    }
    try {
      const purRaw = localStorage.getItem(`su_purchases_v2_products_${businessId}`)
      if (purRaw) {
        const parsed = JSON.parse(purRaw)
        if (Array.isArray(parsed?.data) && parsed.data.length > 0) return parsed.data as T[]
      }
    } catch {
      /* ignore */
    }
  }

  return null
}

export function setCachedInvoiceProducts<T = unknown>(businessId: string, products: T[]): void {
  if (!businessId) return
  const key = `${PRODUCTS_PREFIX}${businessId}`
  const entry = { data: products as unknown[], ts: Date.now() }
  productsMemCache.set(key, entry)
  writeStorage(key, entry)
}

