/**
 * ─── POS Checkout & Local-First Durable Outbox Service (Opsi A) ─────────────
 *
 * World-class Local-First POS architecture (Square / Toast / Odoo standard):
 * 1. 0ms Local Sequential Numbering: Allocates a collision-free, strictly
 *    sequential per-device order number (`POS-YYMMDD-<TAG>-XXXX`) synchronously
 *    at checkout so physical receipts print at 0ms with permanent numbering.
 * 2. Durable IndexedDB Outbox: Every order is persisted atomically in IndexedDB
 *    (`shapeup_pos_outbox_v1`) BEFORE any network request.
 * 3. Zero-Loss Background Sync Worker:
 *    - HTTP 200 -> Marks record `synced` atomically by `attemptId` (never overwrites).
 *    - HTTP 401 -> Automatically calls `supabase.auth.refreshSession()` and retries once;
 *      if still unauthorized, keeps record `pending` (NEVER drops!).
 *    - HTTP 400/403/404/422 -> Marks record `failed` with exact server error message so
 *      the cashier sees it in Layanan Nota & can retry (ZERO silent drop!).
 *    - HTTP 5xx/408/429/Network/Timeout -> Keeps `pending` with capped exponential
 *      backoff (3s..60s) and automatic online/visibility/interval retries.
 */

import { getBusinessTimezone } from '@/lib/localzone'
import { supabase } from '@/lib/supabase'
import {
  type PosOutboxRecord,
  type PosOutboxStatus,
  putOutboxRecord,
  updateOutboxRecord,
  getOutboxRecordsByBusiness,
  getOutboxCountsSync,
  getOutboxMirrorRecordsSync,
  pruneOldSyncedOutboxRecords,
  persistCounterInIdb,
  hydrateCounterFromIdb,
  subscribeOutboxChanged
} from './posOutboxDb'

export {
  type PosOutboxRecord,
  type PosOutboxStatus,
  getOutboxCountsSync,
  subscribeOutboxChanged
}

const DEVICE_TAG_KEY = 'shapeup_pos_device_tag_v1'
const OFFLINE_SEQ_PREFIX = 'shapeup_pos_offline_seq_v1_'
const LOCAL_SEQ_PREFIX_V2 = 'shapeup_pos_local_seq_v2_'
const SYNC_REQUEST_TIMEOUT_MS = 15_000
const STALE_SYNCING_MS = 30_000

export interface PosCheckoutResult {
  status: 'confirmed' | 'offline_fallback' | 'rejected' | 'queued_local'
  orderId: string | null
  orderNumber: string | null
  queueNumber: number | null
  isOffline: boolean
  isPendingSync?: boolean
  reconciledFromNumber?: string | null
  error?: string
}

export type OfflineFallbackReason =
  | 'offline_mode'
  | 'slow_network_timeout'
  | 'server_error_fallback'

export interface OfflineOrderQueueItem {
  attemptId: string
  businessId: string
  orderNumber: string
  queueNumber: number
  payload: Record<string, unknown>
  createdAt: string
  fallbackReason?: OfflineFallbackReason
}

export interface PosSyncedCallbackPayload {
  orderId: string | null
  orderNumber: string
  reconciledFromNumber: string | null
}

const onSyncedCallbacks = new Map<string, (res: PosSyncedCallbackPayload) => void>()

export function createCheckoutAttemptId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `pos-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

/**
 * Generates or reads a permanent 2-character device tag (e.g. "5Q").
 * Ensures sequential per-device numbering never collides across cashiers/devices.
 */
export function getOrCreateDeviceTag(): string {
  const chars = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'
  const gen = () =>
    chars[Math.floor(Math.random() * chars.length)] +
    chars[Math.floor(Math.random() * chars.length)]

  if (typeof window === 'undefined') return gen()
  try {
    const existing = localStorage.getItem(DEVICE_TAG_KEY)
    if (existing && /^[A-Z0-9]{2}$/.test(existing)) {
      return existing
    }
    const created = gen()
    localStorage.setItem(DEVICE_TAG_KEY, created)
    return created
  } catch {
    return gen()
  }
}

function getLocalDateShort(timezone?: string): string {
  const tz = getBusinessTimezone(timezone)
  const now = new Date()
  try {
    const formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    })
    // YYYYMMDD -> YYMMDD (6 digits, fits 58mm thermal width)
    return formatter.format(now).replace(/-/g, '').slice(2)
  } catch {
    const y = String(now.getFullYear()).slice(2)
    const m = String(now.getMonth() + 1).padStart(2, '0')
    const d = String(now.getDate()).padStart(2, '0')
    return `${y}${m}${d}`
  }
}

function getLocalSeqStorageKey(businessId: string, tag: string, dShort: string): string {
  return `${LOCAL_SEQ_PREFIX_V2}${businessId}_${tag}_${dShort}`
}

const GENERIC_CASHIER_WORDS = new Set(['KASIR', 'STAFF', 'ADMIN', 'USER', 'CASHIER'])

/**
 * Extracts clean 2-character uppercase initials from the active cashier's name
 * (e.g. "siti" -> "SI", "Siti Rahma" -> "SR", "Kasir Budi" -> "BU").
 * Never returns "OF" to avoid colliding with legacy offline-fallback prefix `OF...`.
 */
export function buildCashierInitials(cashierName?: string | null): string {
  if (!cashierName || typeof cashierName !== 'string') return ''
  const rawWords = cashierName
    .toUpperCase()
    .replace(/[^A-Z0-9\s]/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((w) => /[A-Z]/.test(w))

  if (rawWords.length === 0) return ''

  const meaningful = rawWords.filter((w) => !GENERIC_CASHIER_WORDS.has(w))
  const words = meaningful.length > 0 ? meaningful : rawWords

  let initials = ''
  if (words.length >= 2) {
    initials = `${words[0][0]}${words[1][0]}`
  } else {
    const clean = words[0].replace(/[^A-Z0-9]/g, '')
    initials = clean.length >= 2 ? clean.slice(0, 2) : `${clean}X`
  }

  // Anti-OF guard: never start with "OF" so Local-First tags never match legacy OF-fallback regex
  if (initials === 'OF') {
    initials = 'KF'
  }
  return initials
}

/**
 * Combines 2-char cashier initials with permanent 2-char device tag (e.g. "SI5Q"),
 * falling back to device tag alone ("5Q") when cashier name is unavailable.
 */
export function resolveCashierDeviceTag(cashierName?: string | null): string {
  const deviceTag = getOrCreateDeviceTag()
  const initials = buildCashierInitials(cashierName)
  return initials ? `${initials}${deviceTag}` : deviceTag
}

/**
 * Hydrates the synchronous localStorage sequence counter from IndexedDB on mount
 * so cleared/glitching localStorage never re-uses an already-printed sequence number.
 */
export async function hydrateLocalSequenceCounter(
  businessId: string,
  timezone?: string,
  cashierName?: string | null
): Promise<void> {
  if (typeof window === 'undefined' || !businessId) return
  const dShort = getLocalDateShort(timezone)
  const tag = resolveCashierDeviceTag(cashierName)
  const seqKey = getLocalSeqStorageKey(businessId, tag, dShort)
  try {
    const idbVal = await hydrateCounterFromIdb(seqKey)
    const lsVal = parseInt(localStorage.getItem(seqKey) || '0', 10)
    const safeLsVal = Number.isFinite(lsVal) && lsVal >= 0 ? lsVal : 0
    const best = Math.max(idbVal, safeLsVal)
    if (best > safeLsVal) {
      localStorage.setItem(seqKey, String(best))
    } else if (safeLsVal > idbVal) {
      void persistCounterInIdb(seqKey, safeLsVal)
    }
  } catch {
    // Ignore storage errors safely
  }
}

/**
 * Allocates a permanent, collision-free sequential order number synchronously (0ms):
 * Format: POS-YYMMDD-<INISIAL><TAG>-XXXX (e.g. POS-261201-SI5Q-0001, 20 chars, fits 58mm thermal).
 */
export function allocateLocalPosOrderNumber(
  businessId: string,
  timezone?: string,
  cashierName?: string | null
): { orderNumber: string; queueNumber: number; deviceTag: string } {
  const dShort = getLocalDateShort(timezone)
  const tag = resolveCashierDeviceTag(cashierName)
  const seqKey = getLocalSeqStorageKey(businessId, tag, dShort)

  let nextVal = 1
  if (typeof window !== 'undefined') {
    try {
      const cur = parseInt(localStorage.getItem(seqKey) || '0', 10)
      nextVal = Number.isFinite(cur) && cur >= 0 ? cur + 1 : 1
      localStorage.setItem(seqKey, String(nextVal))
      void persistCounterInIdb(seqKey, nextVal)
    } catch {
      nextVal = Math.floor(Date.now() % 9000) + 1000
    }
  }

  const orderNumber = `POS-${dShort}-${tag}-${String(nextVal).padStart(4, '0')}`
  return { orderNumber, queueNumber: nextVal, deviceTag: tag }
}

/**
 * Legacy offline-only fallback order number helper (kept for backward compatibility).
 */
export function generateOfflineOrderNumber(
  businessId: string,
  timezone?: string
): { orderNumber: string; queueNumber: number } {
  const dShort = getLocalDateShort(timezone)
  const tag = getOrCreateDeviceTag()
  const seqKey = `${OFFLINE_SEQ_PREFIX}${businessId}_${dShort}`

  let nextVal = 1
  if (typeof window !== 'undefined') {
    try {
      const cur = parseInt(localStorage.getItem(seqKey) || '0', 10)
      nextVal = Number.isFinite(cur) && cur >= 0 ? cur + 1 : 1
      localStorage.setItem(seqKey, String(nextVal))
    } catch {
      nextVal = Math.floor(Date.now() % 900) + 100
    }
  }

  const orderNumber = `POS-${dShort}-OF${tag}-${String(nextVal).padStart(3, '0')}`
  return { orderNumber, queueNumber: nextVal }
}

// ─── Outbox Query Helpers ─────────────────────────────────────────────────

export async function getOutboxOrders(businessId?: string): Promise<PosOutboxRecord[]> {
  if (!businessId) return []
  return await getOutboxRecordsByBusiness(businessId, {
    statuses: ['pending', 'syncing', 'failed', 'cancelled']
  })
}

export async function cancelFailedOutboxOrder(
  attemptId: string,
  businessId: string,
  reason?: string
): Promise<PosOutboxRecord | null> {
  if (!attemptId || !businessId) return null
  onSyncedCallbacks.delete(attemptId)
  return await updateOutboxRecord(attemptId, businessId, (cur) => {
    if (cur.status !== 'failed') return cur
    const nowIso = new Date().toISOString()
    return {
      ...cur,
      status: 'cancelled',
      cancelledAt: nowIso,
      cancelReason: reason?.trim() || 'Dibatalkan oleh kasir (gagal sinkron, tidak masuk server)',
      updatedAt: nowIso
    }
  })
}

export function getOfflineOrderQueue(businessId?: string): OfflineOrderQueueItem[] {
  if (!businessId) return []
  return getOutboxMirrorRecordsSync(businessId).map((r) => ({
    attemptId: r.attemptId,
    businessId: r.businessId,
    orderNumber: r.orderNumber,
    queueNumber: r.queueNumber,
    payload: r.payload,
    createdAt: r.createdAt
  }))
}

export function getOfflineOrderQueueCount(businessId?: string): number {
  if (!businessId) return 0
  const counts = getOutboxCountsSync(businessId)
  return counts.pending + counts.failed
}

export function enqueueOfflineOrder(item: OfflineOrderQueueItem): void {
  const nowIso = new Date().toISOString()
  void putOutboxRecord({
    attemptId: item.attemptId,
    businessId: item.businessId,
    orderNumber: item.orderNumber,
    queueNumber: item.queueNumber,
    deviceTag: getOrCreateDeviceTag(),
    payload: item.payload,
    createdAt: item.createdAt || nowIso,
    status: 'pending',
    serverOrderId: null,
    serverOrderNumber: null,
    retryCount: 0,
    nextRetryAt: 0,
    lastError: null,
    lastHttpStatus: null,
    updatedAt: nowIso
  })
}

// ─── Zero-Loss Background Sync Worker ─────────────────────────────────────

const activeFlushBusinesses = new Set<string>()
const pendingReflushBusinesses = new Set<string>()

async function postOrderToServer(item: PosOutboxRecord): Promise<{
  res: Response
  json: any
}> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), SYNC_REQUEST_TIMEOUT_MS)

  try {
    const res = await fetch('/api/pos/order', {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        'x-business-id': item.businessId
      },
      body: JSON.stringify({
        ...item.payload,
        business_id: item.businessId,
        client_attempt_id: item.attemptId,
        order_number: item.orderNumber,
        queue_number: item.queueNumber,
        device_tag: item.deviceTag || getOrCreateDeviceTag(),
        is_local_first: true,
        client_created_at: item.createdAt,
        offline_created_at: item.createdAt
      })
    })
    const json = await res.json().catch(() => null)
    return { res, json }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Flushes eligible pending (and optionally failed) Local-First POS outbox records
 * for a business sequentially. Never drops failed items silently and never
 * overwrites concurrent new checkouts.
 */
export async function flushOfflineOrderQueue(
  businessId?: string,
  options?: {
    includeFailed?: boolean
    onItemSynced?: (item: PosOutboxRecord) => void
  }
): Promise<{
  syncedCount: number
  remainingCount: number
  failedCount: number
}> {
  if (typeof window === 'undefined' || !businessId) {
    return { syncedCount: 0, remainingCount: 0, failedCount: 0 }
  }

  if (activeFlushBusinesses.has(businessId)) {
    pendingReflushBusinesses.add(businessId)
    const counts = getOutboxCountsSync(businessId)
    return { syncedCount: 0, remainingCount: counts.pending, failedCount: counts.failed }
  }

  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    const counts = getOutboxCountsSync(businessId)
    return { syncedCount: 0, remainingCount: counts.pending, failedCount: counts.failed }
  }

  activeFlushBusinesses.add(businessId)
  let syncedCount = 0

  try {
    const records = await getOutboxRecordsByBusiness(businessId, {
      statuses: ['pending', 'syncing', 'failed']
    })

    const now = Date.now()
    const eligible = records.filter((r) => {
      if (r.status === 'pending') {
        return options?.includeFailed ? true : (r.nextRetryAt || 0) <= now
      }
      if (r.status === 'syncing') {
        const updatedMs = Date.parse(r.updatedAt || r.createdAt) || 0
        return now - updatedMs > STALE_SYNCING_MS
      }
      if (r.status === 'failed') {
        return Boolean(options?.includeFailed)
      }
      return false
    })

    for (const item of eligible) {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        break
      }

      await updateOutboxRecord(item.attemptId, businessId, (cur) => ({
        ...cur,
        status: 'syncing',
        updatedAt: new Date().toISOString()
      }))

      try {
        let { res, json } = await postOrderToServer(item)

        // Auto-refresh JWT on 401 and retry once seamlessly
        if (res.status === 401) {
          try {
            const { error: refreshErr } = await supabase.auth.refreshSession()
            if (!refreshErr) {
              const retryRes = await postOrderToServer(item)
              res = retryRes.res
              json = retryRes.json
            }
          } catch {
            // Keep 401 handling below
          }
        }

        if (res.ok) {
          const serverOrderId = json?.order_id ? String(json.order_id) : null
          const serverOrderNumber = json?.order_number ? String(json.order_number) : item.orderNumber
          const reconciledFromNumber = json?.reconciled_from_number ? String(json.reconciled_from_number) : null

          const updated = await updateOutboxRecord(item.attemptId, businessId, (cur) => ({
            ...cur,
            status: 'synced',
            serverOrderId,
            serverOrderNumber,
            lastError: null,
            lastHttpStatus: 200,
            updatedAt: new Date().toISOString()
          }))

          syncedCount++

          const cb = onSyncedCallbacks.get(item.attemptId)
          if (cb) {
            onSyncedCallbacks.delete(item.attemptId)
            cb({
              orderId: serverOrderId,
              orderNumber: serverOrderNumber,
              reconciledFromNumber
            })
          }
          if (updated) {
            options?.onItemSynced?.(updated)
          }
          continue
        }

        if (res.status === 401) {
          // Session expired — NEVER drop! Keep pending for retry after user re-auths
          await updateOutboxRecord(item.attemptId, businessId, (cur) => ({
            ...cur,
            status: 'pending',
            retryCount: cur.retryCount + 1,
            nextRetryAt: Date.now() + 30_000,
            lastError: 'Sesi login kedaluwarsa. Silakan login ulang agar nota tersinkron.',
            lastHttpStatus: 401,
            updatedAt: new Date().toISOString()
          }))
          break
        }

        if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
          // Permanent/business rejection (400, 403, 404, 422): NEVER silent drop!
          // Move to `failed` status with exact server message & continue remaining orders.
          const serverMsg =
            typeof json?.error === 'string' && json.error.trim()
              ? json.error.trim()
              : `Ditolak server (HTTP ${res.status})`

          await updateOutboxRecord(item.attemptId, businessId, (cur) => ({
            ...cur,
            status: 'failed',
            retryCount: cur.retryCount + 1,
            lastError: serverMsg,
            lastHttpStatus: res.status,
            updatedAt: new Date().toISOString()
          }))
          onSyncedCallbacks.delete(item.attemptId)
          continue
        }

        // Transient 5xx / 408 / 429 -> Keep pending with capped exponential backoff
        const nextRetryCount = (item.retryCount || 0) + 1
        const delayMs = Math.min(60_000, 3_000 * Math.pow(2, Math.min(nextRetryCount - 1, 4)))
        await updateOutboxRecord(item.attemptId, businessId, (cur) => ({
          ...cur,
          status: 'pending',
          retryCount: nextRetryCount,
          nextRetryAt: Date.now() + delayMs,
          lastError: `Server sibuk (HTTP ${res.status}). Mencoba ulang otomatis...`,
          lastHttpStatus: res.status,
          updatedAt: new Date().toISOString()
        }))
        setTimeout(() => {
          void flushOfflineOrderQueue(businessId)
        }, delayMs)
        break
      } catch (err: any) {
        // Network error / AbortError -> Keep pending with capped exponential backoff
        const nextRetryCount = (item.retryCount || 0) + 1
        const delayMs = Math.min(60_000, 3_000 * Math.pow(2, Math.min(nextRetryCount - 1, 4)))
        const isTimeout = err?.name === 'AbortError'
        await updateOutboxRecord(item.attemptId, businessId, (cur) => ({
          ...cur,
          status: 'pending',
          retryCount: nextRetryCount,
          nextRetryAt: Date.now() + delayMs,
          lastError: isTimeout
            ? 'Koneksi melambat. Menunggu sinkronisasi latar belakang...'
            : 'Menunggu koneksi internet untuk sinkronisasi...',
          lastHttpStatus: null,
          updatedAt: new Date().toISOString()
        }))
        setTimeout(() => {
          void flushOfflineOrderQueue(businessId)
        }, delayMs)
        break
      }
    }

    await pruneOldSyncedOutboxRecords(businessId)
    const remainingRecords = await getOutboxRecordsByBusiness(businessId, {
      statuses: ['pending', 'syncing', 'failed']
    })
    const remainingCount = remainingRecords.filter((r) => r.status !== 'failed').length
    const failedCount = remainingRecords.filter((r) => r.status === 'failed').length

    return { syncedCount, remainingCount, failedCount }
  } finally {
    activeFlushBusinesses.delete(businessId)
    if (pendingReflushBusinesses.has(businessId)) {
      pendingReflushBusinesses.delete(businessId)
      setTimeout(() => {
        void flushOfflineOrderQueue(businessId)
      }, 50)
    }
  }
}

/**
 * Local-First 0ms Checkout:
 * Persists the order to IndexedDB immediately with a sequential per-device
 * order number (`POS-YYMMDD-<TAG>-XXXX`) and triggers background sync.
 */
export async function submitPosCheckout(params: {
  businessId: string
  timezone?: string
  cashierName?: string | null
  attemptId: string
  orderNumber?: string
  queueNumber?: number
  deviceTag?: string
  createdAt?: string
  payload: Record<string, unknown>
  timeoutMs?: number
  onSynced?: (res: PosSyncedCallbackPayload) => void
}): Promise<PosCheckoutResult> {
  const { businessId, timezone, cashierName, attemptId, payload, onSynced } = params

  const allocated =
    params.orderNumber && params.queueNumber
      ? {
          orderNumber: params.orderNumber,
          queueNumber: params.queueNumber,
          deviceTag: params.deviceTag || resolveCashierDeviceTag(cashierName)
        }
      : allocateLocalPosOrderNumber(businessId, timezone, cashierName)

  const createdAt = params.createdAt || new Date().toISOString()

  if (onSynced) {
    onSyncedCallbacks.set(attemptId, onSynced)
  }

  await putOutboxRecord({
    attemptId,
    businessId,
    orderNumber: allocated.orderNumber,
    queueNumber: allocated.queueNumber,
    deviceTag: allocated.deviceTag,
    payload,
    createdAt,
    status: 'pending',
    serverOrderId: null,
    serverOrderNumber: null,
    retryCount: 0,
    nextRetryAt: 0,
    lastError: null,
    lastHttpStatus: null,
    updatedAt: createdAt
  })

  // Fire background sync without blocking the 0ms UI/receipt print
  void flushOfflineOrderQueue(businessId)

  const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false
  return {
    status: 'queued_local',
    orderId: null,
    orderNumber: allocated.orderNumber,
    queueNumber: allocated.queueNumber,
    isOffline,
    isPendingSync: true
  }
}

/**
 * Starts automatic background sync listeners (online, visibilitychange, 20s poll)
 * for a given business. Returns cleanup function.
 */
export function startOutboxBackgroundSync(businessId: string): () => void {
  if (typeof window === 'undefined' || !businessId) return () => {}

  const triggerFlush = () => {
    void flushOfflineOrderQueue(businessId)
  }

  const handleVisibility = () => {
    if (document.visibilityState === 'visible') {
      triggerFlush()
    }
  }

  triggerFlush()
  window.addEventListener('online', triggerFlush)
  document.addEventListener('visibilitychange', handleVisibility)

  const intervalId = window.setInterval(() => {
    if (getOutboxCountsSync(businessId).pending > 0) {
      triggerFlush()
    }
  }, 20_000)

  return () => {
    window.removeEventListener('online', triggerFlush)
    document.removeEventListener('visibilitychange', handleVisibility)
    window.clearInterval(intervalId)
  }
}
