/**
 * ─── Native IndexedDB Durable Outbox Store for POS (Opsi A) ────────────────
 *
 * Zero-dependency, crash-safe local persistence layer for Local-First POS:
 * - Object Store `outbox` (keyPath: `attemptId`, indexes: `by_business`, `by_status`)
 * - Object Store `counters` (keyPath: `key`) for daily per-device sequential counters
 * - Synchronous `localStorage` mirror (`shapeup_pos_outbox_mirror_v1_<bizId>`) for
 *   0ms badge counts and private-browsing fallback if IndexedDB is unavailable.
 * - Automatic one-time migration from legacy `shapeup_pos_offline_queue_v1_<bizId>`.
 */

export type PosOutboxStatus = 'pending' | 'syncing' | 'synced' | 'failed' | 'cancelled'

export interface PosOutboxRecord {
  attemptId: string
  businessId: string
  orderNumber: string
  queueNumber: number
  deviceTag: string
  payload: Record<string, unknown>
  createdAt: string
  status: PosOutboxStatus
  serverOrderId: string | null
  serverOrderNumber: string | null
  retryCount: number
  nextRetryAt: number
  lastError: string | null
  lastHttpStatus: number | null
  updatedAt: string
  cancelledAt?: string | null
  cancelReason?: string | null
}

const DB_NAME = 'shapeup_pos_outbox_v1'
const DB_VERSION = 1
const OUTBOX_STORE = 'outbox'
const COUNTERS_STORE = 'counters'

const LEGACY_QUEUE_PREFIX = 'shapeup_pos_offline_queue_v1_'
const MIRROR_PREFIX = 'shapeup_pos_outbox_mirror_v1_'
const OUTBOX_EVENT_NAME = 'shapeup:pos-outbox-changed'
const BROADCAST_CHANNEL_NAME = 'shapeup_pos_outbox_sync_v1'

let dbPromise: Promise<IDBDatabase | null> | null = null
const migratedBusinesses = new Set<string>()
let sharedBc: BroadcastChannel | null = null

function getBroadcastChannel(): BroadcastChannel | null {
  if (typeof window === 'undefined' || typeof BroadcastChannel === 'undefined') return null
  if (!sharedBc) {
    try {
      sharedBc = new BroadcastChannel(BROADCAST_CHANNEL_NAME)
    } catch {
      return null
    }
  }
  return sharedBc
}

export function emitOutboxChanged(businessId: string): void {
  if (typeof window === 'undefined' || !businessId) return
  try {
    window.dispatchEvent(new CustomEvent(OUTBOX_EVENT_NAME, { detail: { businessId } }))
  } catch {
    // Ignore event dispatch errors
  }
  try {
    getBroadcastChannel()?.postMessage({ businessId, ts: Date.now() })
  } catch {
    // Ignore BroadcastChannel errors
  }
}

export function subscribeOutboxChanged(businessId: string, listener: () => void): () => void {
  if (typeof window === 'undefined' || !businessId) return () => {}

  const handleWindowEvent = (e: Event) => {
    const detail = (e as CustomEvent<{ businessId?: string }>)?.detail
    if (!detail?.businessId || detail.businessId === businessId) {
      listener()
    }
  }

  let bc: BroadcastChannel | null = null
  const handleBcMessage = (e: MessageEvent<{ businessId?: string }>) => {
    if (!e.data?.businessId || e.data.businessId === businessId) {
      listener()
    }
  }

  window.addEventListener(OUTBOX_EVENT_NAME, handleWindowEvent)
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      bc = new BroadcastChannel(BROADCAST_CHANNEL_NAME)
      bc.addEventListener('message', handleBcMessage)
    }
  } catch {
    bc = null
  }

  return () => {
    window.removeEventListener(OUTBOX_EVENT_NAME, handleWindowEvent)
    if (bc) {
      try {
        bc.removeEventListener('message', handleBcMessage)
        bc.close()
      } catch {
        // Ignore cleanup errors
      }
    }
  }
}

function openOutboxDb(): Promise<IDBDatabase | null> {
  if (typeof window === 'undefined' || typeof indexedDB === 'undefined') {
    return Promise.resolve(null)
  }
  if (dbPromise) return dbPromise

  dbPromise = new Promise<IDBDatabase | null>((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION)
      req.onupgradeneeded = () => {
        const db = req.result
        if (!db.objectStoreNames.contains(OUTBOX_STORE)) {
          const store = db.createObjectStore(OUTBOX_STORE, { keyPath: 'attemptId' })
          store.createIndex('by_business', 'businessId', { unique: false })
          store.createIndex('by_status', 'status', { unique: false })
        }
        if (!db.objectStoreNames.contains(COUNTERS_STORE)) {
          db.createObjectStore(COUNTERS_STORE, { keyPath: 'key' })
        }
      }
      req.onsuccess = () => {
        const db = req.result
        db.onversionchange = () => {
          db.close()
          dbPromise = null
        }
        resolve(db)
      }
      req.onerror = () => {
        dbPromise = null
        resolve(null)
      }
      req.onblocked = () => {
        resolve(null)
      }
    } catch {
      dbPromise = null
      resolve(null)
    }
  })

  return dbPromise
}

// ─── LocalStorage Mirror Helpers (Sync Counts + Private Browsing Fallback) ─

function readMirror(businessId: string): PosOutboxRecord[] {
  if (typeof window === 'undefined' || !businessId) return []
  try {
    const raw = localStorage.getItem(`${MIRROR_PREFIX}${businessId}`)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function writeMirror(businessId: string, records: PosOutboxRecord[]): void {
  if (typeof window === 'undefined' || !businessId) return
  try {
    const active = records.filter((r) => r.status !== 'synced')
    if (active.length === 0) {
      localStorage.removeItem(`${MIRROR_PREFIX}${businessId}`)
    } else {
      localStorage.setItem(`${MIRROR_PREFIX}${businessId}`, JSON.stringify(active))
    }
  } catch {
    // Ignore storage quota errors
  }
}

function upsertMirrorRecord(record: PosOutboxRecord): void {
  if (typeof window === 'undefined' || !record.businessId) return
  const cur = readMirror(record.businessId)
  const next = cur.filter((r) => r.attemptId !== record.attemptId)
  if (record.status !== 'synced') {
    next.push(record)
  }
  writeMirror(record.businessId, next)
}

export function getOutboxCountsSync(businessId?: string): { pending: number; failed: number } {
  if (typeof window === 'undefined' || !businessId) return { pending: 0, failed: 0 }
  const active = readMirror(businessId)
  let pending = 0
  let failed = 0
  for (const r of active) {
    if (r.status === 'failed') failed++
    else if (r.status === 'pending' || r.status === 'syncing') pending++
  }

  // Include any un-migrated legacy localStorage items in pending count before first IDB read
  try {
    const legacyRaw = localStorage.getItem(`${LEGACY_QUEUE_PREFIX}${businessId}`)
    if (legacyRaw) {
      const legacyParsed = JSON.parse(legacyRaw)
      if (Array.isArray(legacyParsed) && legacyParsed.length > 0) {
        const knownIds = new Set(active.map((r) => r.attemptId))
        for (const item of legacyParsed) {
          if (item?.attemptId && !knownIds.has(item.attemptId)) {
            pending++
          }
        }
      }
    }
  } catch {
    // Ignore legacy read errors
  }

  return { pending, failed }
}

export function getOutboxMirrorRecordsSync(businessId?: string): PosOutboxRecord[] {
  if (!businessId) return []
  return readMirror(businessId).filter((r) => r.status !== 'synced' && r.status !== 'cancelled')
}

// ─── Legacy LocalStorage Queue Migration ──────────────────────────────────

async function migrateLegacyQueueIfNeeded(businessId: string, db: IDBDatabase | null): Promise<void> {
  if (typeof window === 'undefined' || !businessId || migratedBusinesses.has(businessId)) return
  migratedBusinesses.add(businessId)

  const legacyKey = `${LEGACY_QUEUE_PREFIX}${businessId}`
  let legacyItems: any[] = []
  try {
    const raw = localStorage.getItem(legacyKey)
    if (!raw) return
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed) || parsed.length === 0) {
      localStorage.removeItem(legacyKey)
      return
    }
    legacyItems = parsed
  } catch {
    return
  }

  const nowIso = new Date().toISOString()
  for (const item of legacyItems) {
    if (!item?.attemptId || !item?.orderNumber) continue
    const record: PosOutboxRecord = {
      attemptId: String(item.attemptId),
      businessId,
      orderNumber: String(item.orderNumber),
      queueNumber: Number(item.queueNumber) || 1,
      deviceTag: String(item.deviceTag || ''),
      payload: (item.payload && typeof item.payload === 'object' ? item.payload : {}) as Record<string, unknown>,
      createdAt: typeof item.createdAt === 'string' ? item.createdAt : nowIso,
      status: 'pending',
      serverOrderId: null,
      serverOrderNumber: null,
      retryCount: 0,
      nextRetryAt: 0,
      lastError: null,
      lastHttpStatus: null,
      updatedAt: nowIso
    }

    upsertMirrorRecord(record)
    if (db) {
      await new Promise<void>((resolve) => {
        try {
          const tx = db.transaction(OUTBOX_STORE, 'readwrite')
          const store = tx.objectStore(OUTBOX_STORE)
          const getReq = store.get(record.attemptId)
          getReq.onsuccess = () => {
            if (!getReq.result) {
              store.put(record)
            }
          }
          tx.oncomplete = () => resolve()
          tx.onerror = () => resolve()
        } catch {
          resolve()
        }
      })
    }
  }

  try {
    localStorage.removeItem(legacyKey)
  } catch {
    // Ignore storage removal errors
  }
}

// ─── Public Outbox CRUD API ───────────────────────────────────────────────

export async function putOutboxRecord(record: PosOutboxRecord): Promise<void> {
  upsertMirrorRecord(record)
  const db = await openOutboxDb()
  if (db) {
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(OUTBOX_STORE, 'readwrite')
        tx.objectStore(OUTBOX_STORE).put(record)
        tx.oncomplete = () => resolve()
        tx.onerror = () => resolve()
      } catch {
        resolve()
      }
    })
  }
  emitOutboxChanged(record.businessId)
}

export async function updateOutboxRecord(
  attemptId: string,
  businessId: string,
  updater: (cur: PosOutboxRecord) => PosOutboxRecord
): Promise<PosOutboxRecord | null> {
  const db = await openOutboxDb()
  let updated: PosOutboxRecord | null = null

  if (db) {
    updated = await new Promise<PosOutboxRecord | null>((resolve) => {
      try {
        const tx = db.transaction(OUTBOX_STORE, 'readwrite')
        const store = tx.objectStore(OUTBOX_STORE)
        const req = store.get(attemptId)
        req.onsuccess = () => {
          const cur = req.result as PosOutboxRecord | undefined
          if (!cur) {
            resolve(null)
            return
          }
          const next = updater(cur)
          store.put(next)
          updated = next
        }
        tx.oncomplete = () => resolve(updated)
        tx.onerror = () => resolve(null)
      } catch {
        resolve(null)
      }
    })
  } else {
    const curList = readMirror(businessId)
    const cur = curList.find((r) => r.attemptId === attemptId)
    if (cur) {
      updated = updater(cur)
    }
  }

  if (updated) {
    upsertMirrorRecord(updated)
    emitOutboxChanged(businessId)
  }
  return updated
}

export async function getOutboxRecordsByBusiness(
  businessId: string,
  options?: { statuses?: PosOutboxStatus[] }
): Promise<PosOutboxRecord[]> {
  if (!businessId) return []
  const db = await openOutboxDb()
  await migrateLegacyQueueIfNeeded(businessId, db)

  let records: PosOutboxRecord[] = []

  if (db) {
    records = await new Promise<PosOutboxRecord[]>((resolve) => {
      try {
        const tx = db.transaction(OUTBOX_STORE, 'readonly')
        const idx = tx.objectStore(OUTBOX_STORE).index('by_business')
        const req = idx.getAll(businessId)
        req.onsuccess = () => {
          resolve(Array.isArray(req.result) ? (req.result as PosOutboxRecord[]) : [])
        }
        req.onerror = () => resolve(readMirror(businessId))
      } catch {
        resolve(readMirror(businessId))
      }
    })
    // Reconcile mirror with authoritative IDB active records
    writeMirror(businessId, records)
  } else {
    records = readMirror(businessId)
  }

  const allowedStatuses = options?.statuses ? new Set(options.statuses) : null
  const filtered = allowedStatuses ? records.filter((r) => allowedStatuses.has(r.status)) : records

  return filtered.sort((a, b) => {
    const ta = Date.parse(a.createdAt) || 0
    const tb = Date.parse(b.createdAt) || 0
    return ta - tb
  })
}

export async function pruneOldSyncedOutboxRecords(
  businessId: string,
  maxAgeMs = 86_400_000
): Promise<void> {
  if (!businessId) return
  const db = await openOutboxDb()
  if (!db) return

  const cutoff = Date.now() - maxAgeMs
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(OUTBOX_STORE, 'readwrite')
      const store = tx.objectStore(OUTBOX_STORE)
      const idx = store.index('by_business')
      const req = idx.getAll(businessId)
      req.onsuccess = () => {
        const rows = Array.isArray(req.result) ? (req.result as PosOutboxRecord[]) : []
        for (const r of rows) {
          if (r.status === 'synced') {
            const updatedMs = Date.parse(r.updatedAt || r.createdAt) || 0
            if (updatedMs > 0 && updatedMs < cutoff) {
              store.delete(r.attemptId)
            }
          }
        }
      }
      tx.oncomplete = () => resolve()
      tx.onerror = () => resolve()
    } catch {
      resolve()
    }
  })
}

// ─── Durable Sequence Counter Persistence in IndexedDB ──────────────────────

export async function persistCounterInIdb(key: string, lastSeq: number): Promise<void> {
  const db = await openOutboxDb()
  if (!db || !key) return
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(COUNTERS_STORE, 'readwrite')
      const store = tx.objectStore(COUNTERS_STORE)
      const getReq = store.get(key)
      getReq.onsuccess = () => {
        const curVal = Number(getReq.result?.lastSeq || 0)
        if (lastSeq > curVal) {
          store.put({ key, lastSeq, updatedAt: new Date().toISOString() })
        }
      }
      tx.oncomplete = () => resolve()
      tx.onerror = () => resolve()
    } catch {
      resolve()
    }
  })
}

export async function hydrateCounterFromIdb(key: string): Promise<number> {
  const db = await openOutboxDb()
  if (!db || !key) return 0
  return await new Promise<number>((resolve) => {
    try {
      const tx = db.transaction(COUNTERS_STORE, 'readonly')
      const req = tx.objectStore(COUNTERS_STORE).get(key)
      req.onsuccess = () => resolve(Number(req.result?.lastSeq || 0))
      req.onerror = () => resolve(0)
    } catch {
      resolve(0)
    }
  })
}

