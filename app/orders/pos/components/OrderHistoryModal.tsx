"use client"

import { useState, useEffect, useMemo, useCallback, useRef } from 'react'
import { FullScreenModal } from '@/components/ui/FullScreenModal'
import { supabase } from '@/lib/supabase'
import { fetchAllSupabaseRows } from '@/lib/chunkedQueryHelper'
import { formatDisplayDate, DEFAULT_TIMEZONE } from '@/lib/timeUtils'
import { extractPosOrderNumberAudit, matchesPosOrderNumberSearch } from '@/lib/pos/orderNumberHelper'
import {
  getOutboxOrders,
  flushOfflineOrderQueue,
  cancelFailedOutboxOrder,
  subscribeOutboxChanged,
  type PosOutboxRecord
} from '@/lib/pos/posCheckoutService'

const ORDER_HISTORY_CACHE_PREFIX = 'su_pos_order_history_'
const LEGACY_OF_NUMBER_RE = /^POS-\d{6,8}-OF[A-Z0-9]+-\d+$/i
const POS_ORDER_SELECT = `
  id, 
  business_id,
  customer_id,
  order_number, 
  order_date,
  created_at, 
  grand_total, 
  amount_paid,
  returned_total,
  exchanged_in_total,
  discount_amount,
  payment_status,
  return_status,
  total_qty, 
  status, 
  payment_method,
  items_json,
  raw_source_data,
  customer:customers(name, phone)
`

function mapServerOrderRow(o: any, businessId: string): POSOrderHistoryItem {
  const grandTotal = Number(o.grand_total) || 0
  const isCompleted = o.status === 'completed'
  const amountPaid = Number(o.amount_paid ?? (isCompleted ? grandTotal : 0))
  const pStatus: 'paid' | 'partial' | 'unpaid' =
    o.payment_status || (amountPaid >= grandTotal - 0.01 ? 'paid' : amountPaid > 0 ? 'partial' : 'unpaid')

  return {
    id: o.id,
    business_id: o.business_id || businessId,
    customer_id: o.customer_id || null,
    order_number: o.order_number,
    created_at: o.created_at,
    order_date: o.order_date,
    grand_total: grandTotal,
    amount_paid: amountPaid,
    payment_status: pStatus,
    return_status: o.return_status || null,
    total_qty: Number(o.total_qty) || 0,
    status: o.status,
    payment_method: o.payment_method || 'Cash',
    items_json: o.items_json,
    raw_source_data: o.raw_source_data,
    customer: Array.isArray(o.customer) ? o.customer[0] : o.customer
  }
}

function readOrderHistoryCache(businessId: string): POSOrderHistoryItem[] {
  if (typeof window === 'undefined' || !businessId) return []
  try {
    const raw = sessionStorage.getItem(`${ORDER_HISTORY_CACHE_PREFIX}${businessId}`)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function writeOrderHistoryCache(businessId: string, orders: POSOrderHistoryItem[]): void {
  if (typeof window === 'undefined' || !businessId) return
  try {
    sessionStorage.setItem(`${ORDER_HISTORY_CACHE_PREFIX}${businessId}`, JSON.stringify(orders))
  } catch {
    // Ignore storage quota errors
  }
}

function mapOutboxRecordToHistoryItem(item: PosOutboxRecord): POSOrderHistoryItem {
  const payload = (item.payload || {}) as Record<string, any>
  const items = Array.isArray(payload.items) ? payload.items : []
  const grandTotal = Number(payload.grand_total) || 0
  const amountPaid = Number(payload.amount_paid ?? grandTotal) || 0
  const paymentStatus: 'paid' | 'partial' | 'unpaid' =
    amountPaid >= grandTotal - 0.01 ? 'paid' : amountPaid > 0 ? 'partial' : 'unpaid'
  const totalQty = items.reduce((sum: number, it: any) => sum + (Number(it?.quantity) || 0), 0)
  const payments = Array.isArray(payload.payments) ? payload.payments : []
  const payMethod =
    payload.payment_method === 'cash'
      ? 'Cash'
      : payments.length > 1
      ? 'Split Payment'
      : 'Bank/QRIS'
  const isLegacyOf = LEGACY_OF_NUMBER_RE.test(item.orderNumber)
  const isCancelledOutbox = item.status === 'cancelled'

  return {
    id: `offline-${item.attemptId}`,
    attemptId: item.attemptId,
    business_id: item.businessId,
    customer_id:
      typeof payload.customer_id === 'string' && payload.customer_id !== 'guest'
        ? payload.customer_id
        : null,
    order_number: item.orderNumber,
    created_at: item.createdAt,
    order_date: item.createdAt,
    grand_total: grandTotal,
    amount_paid: isCancelledOutbox ? 0 : amountPaid,
    payment_status: isCancelledOutbox ? 'unpaid' : paymentStatus,
    total_qty: totalQty,
    status: isCancelledOutbox ? 'cancelled' : 'completed',
    payment_method: payMethod,
    items_json: items,
    raw_source_data: {
      client_attempt_id: item.attemptId,
      printed_order_number: item.orderNumber,
      is_local_first: !isLegacyOf,
      is_offline_fallback: isLegacyOf || undefined,
      offline_created_at: item.createdAt,
      queue_number: item.queueNumber
    },
    customer: {
      name:
        typeof payload.customer_name === 'string' && payload.customer_name.trim()
          ? payload.customer_name.trim()
          : 'Pelanggan Tamu',
      phone: null
    },
    isPendingOfflineSync: !isCancelledOutbox,
    outboxStatus: isCancelledOutbox
      ? 'cancelled'
      : item.status === 'failed'
      ? 'failed'
      : item.status === 'syncing'
      ? 'syncing'
      : 'pending',
    syncError: item.lastError || null,
    cancelReason: item.cancelReason || null
  }
}

type CustomerInfo = {
  name?: string | null
  phone?: string | null
}

export type POSOrderHistoryItem = {
  id: string
  attemptId?: string
  business_id?: string
  customer_id?: string | null
  order_number: string
  created_at: string
  order_date?: string
  grand_total: number
  amount_paid?: number
  payment_status?: 'paid' | 'partial' | 'unpaid'
  return_status?: string | null
  total_qty: number
  status: string
  payment_method: string
  customer?: CustomerInfo
  items_json?: any[]
  raw_source_data?: any
  isPendingOfflineSync?: boolean
  outboxStatus?: 'pending' | 'syncing' | 'failed' | 'cancelled'
  syncError?: string | null
  cancelReason?: string | null
}

type OrderHistoryModalProps = {
  isOpen: boolean
  onClose: () => void
  businessId: string
  timezone?: string
  patchedOrder?: (Partial<POSOrderHistoryItem> & { id: string; _needsSingleRowRefresh?: boolean; _patchSeq?: number }) | null
  onSelectOrder?: (order: POSOrderHistoryItem) => void
  onRefundCompleted?: () => void
}

export default function OrderHistoryModal({
  isOpen,
  onClose,
  businessId,
  timezone = DEFAULT_TIMEZONE,
  patchedOrder,
  onSelectOrder,
  onRefundCompleted
}: OrderHistoryModalProps) {
  const [orders, setOrders] = useState<POSOrderHistoryItem[]>([])
  const [serverSearchOrders, setServerSearchOrders] = useState<POSOrderHistoryItem[]>([])
  const [searchingServer, setSearchingServer] = useState(false)
  const [loading, setLoading] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [tabFilter, setTabFilter] = useState<'all' | 'unpaid' | 'paid' | 'replaced'>('all')
  const [processingRefundId, setProcessingRefundId] = useState<string | null>(null)
  const [isOfflineFallbackView, setIsOfflineFallbackView] = useState(false)
  const [syncingOffline, setSyncingOffline] = useState(false)
  const [cancellingAttemptId, setCancellingAttemptId] = useState<string | null>(null)
  const searchRequestSeqRef = useRef(0)

  const fetchOrders = useCallback(async (silent = false) => {
    if (!businessId) return
    if (!silent) setLoading(true)
    let serverOrders: POSOrderHistoryItem[] = []
    let usedOfflineCache = false

    try {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        throw new Error('Browser offline')
      }

      // 1. Parallel fetch: 100 latest POS/shift orders + ALL active unpaid/partial orders (bypass 100 & 1000 row limits)
      const [recentRes, unpaidRows] = await Promise.all([
        supabase
          .from('orders')
          .select(POS_ORDER_SELECT)
          .eq('business_id', businessId)
          .or('source_platform.eq.POS,shift_id.not.is.null')
          .order('created_at', { ascending: false })
          .limit(100),
        fetchAllSupabaseRows((from, to) =>
          supabase
            .from('orders')
            .select(POS_ORDER_SELECT)
            .eq('business_id', businessId)
            .or('source_platform.eq.POS,shift_id.not.is.null')
            .neq('status', 'cancelled')
            .or('payment_status.in.(unpaid,partial),payment_status.is.null')
            .order('created_at', { ascending: false })
            .order('id', { ascending: true })
            .range(from, to)
        )
      ])

      if (recentRes.error) throw recentRes.error

      const mergedServerMap = new Map<string, POSOrderHistoryItem>()
      for (const row of recentRes.data || []) {
        const mapped = mapServerOrderRow(row, businessId)
        mergedServerMap.set(mapped.id, mapped)
      }
      for (const row of unpaidRows || []) {
        if (!mergedServerMap.has(row.id)) {
          const mapped = mapServerOrderRow(row, businessId)
          mergedServerMap.set(mapped.id, mapped)
        }
      }

      serverOrders = Array.from(mergedServerMap.values())
      writeOrderHistoryCache(businessId, serverOrders)
    } catch (err: any) {
      console.warn('Error fetching POS orders, falling back to local cache:', err?.message || err)
      serverOrders = readOrderHistoryCache(businessId)
      usedOfflineCache = true
    } finally {
      // Merge pending & failed Local-First orders from IndexedDB outbox
      const outboxQueue = await getOutboxOrders(businessId)
      const knownAttemptIds = new Set<string>()
      const knownOrderNumbers = new Set<string>()

      for (const ord of serverOrders) {
        if (ord.order_number) knownOrderNumbers.add(String(ord.order_number).toUpperCase())
        const raw = ord.raw_source_data && typeof ord.raw_source_data === 'object' ? ord.raw_source_data : {}
        if (typeof raw.client_attempt_id === 'string' && raw.client_attempt_id) {
          knownAttemptIds.add(raw.client_attempt_id)
        }
        if (typeof raw.reconciled_from_number === 'string' && raw.reconciled_from_number) {
          knownOrderNumbers.add(raw.reconciled_from_number.toUpperCase())
        }
        if (typeof raw.printed_order_number === 'string' && raw.printed_order_number) {
          knownOrderNumbers.add(raw.printed_order_number.toUpperCase())
        }
      }

      const outboxItems = outboxQueue
        .filter(
          (q) =>
            !knownAttemptIds.has(q.attemptId) &&
            !knownOrderNumbers.has(String(q.orderNumber || '').toUpperCase())
        )
        .map(mapOutboxRecordToHistoryItem)

      const merged = [...outboxItems, ...serverOrders].sort((a, b) => {
        const ta = new Date(a.order_date || a.created_at).getTime() || 0
        const tb = new Date(b.order_date || b.created_at).getTime() || 0
        return tb - ta
      })

      setOrders(merged)
      setIsOfflineFallbackView(usedOfflineCache)
      setLoading(false)
    }
  }, [businessId])

  const handleSyncOfflineOrders = useCallback(async () => {
    if (!businessId || syncingOffline) return
    setSyncingOffline(true)
    try {
      await flushOfflineOrderQueue(businessId, { includeFailed: true })
      await fetchOrders(true)
    } finally {
      setSyncingOffline(false)
    }
  }, [businessId, syncingOffline, fetchOrders])

  const handleCancelFailedOrder = useCallback(
    async (attemptId: string, orderNumber: string) => {
      if (!businessId || !attemptId || cancellingAttemptId) return
      const confirmed = window.confirm(
        `Batalkan nota gagal sinkron #${orderNumber}?\n\n• Nota ini belum pernah tercatat di server, stok, maupun jurnal akuntansi.\n• Data nota TIDAK dihapus dan tetap tersimpan di riwayat lokal berstatus "Dibatalkan".\n• Peringatan gagal sinkron akan hilang dan nota tidak akan dikirim ulang ke server.`
      )
      if (!confirmed) return

      setCancellingAttemptId(attemptId)
      try {
        await cancelFailedOutboxOrder(attemptId, businessId)
        await fetchOrders(true)
      } finally {
        setCancellingAttemptId(null)
      }
    },
    [businessId, cancellingAttemptId, fetchOrders]
  )

  useEffect(() => {
    if (isOpen && businessId) {
      const cached = readOrderHistoryCache(businessId)
      if (cached.length > 0) {
        setOrders(cached)
        setLoading(false)
        void fetchOrders(true)
      } else {
        void fetchOrders(false)
      }
      const unsub = subscribeOutboxChanged(businessId, () => {
        void fetchOrders(true)
      })
      return () => unsub()
    }
  }, [isOpen, businessId, fetchOrders])

  // Debounced server-side search fallback for historical orders outside the latest 100
  useEffect(() => {
    if (!isOpen || !businessId) return
    const q = searchQuery.trim()
    if (q.length < 2) {
      setServerSearchOrders([])
      setSearchingServer(false)
      return
    }
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return

    const reqSeq = ++searchRequestSeqRef.current
    const timer = setTimeout(() => {
      void (async () => {
        setSearchingServer(true)
        try {
          const safeQ = q.replace(/[,()]/g, ' ').trim()
          if (!safeQ) {
            if (searchRequestSeqRef.current === reqSeq) setServerSearchOrders([])
            return
          }

          // Match customer IDs first so searching by customer name/phone also finds older orders
          const { data: matchedCustomers } = await supabase
            .from('customers')
            .select('id')
            .eq('business_id', businessId)
            .or(`name.ilike.%${safeQ}%,phone.ilike.%${safeQ}%`)
            .limit(20)

          const custIds = (matchedCustomers || []).map((c: any) => c.id).filter(Boolean)
          const orClauses = [
            `order_number.ilike.%${safeQ}%`,
            `raw_source_data->>printed_order_number.ilike.%${safeQ}%`,
            `raw_source_data->>reconciled_from_number.ilike.%${safeQ}%`
          ]
          if (custIds.length > 0) {
            orClauses.push(`customer_id.in.(${custIds.join(',')})`)
          }

          const { data, error } = await supabase
            .from('orders')
            .select(POS_ORDER_SELECT)
            .eq('business_id', businessId)
            .or('source_platform.eq.POS,shift_id.not.is.null')
            .or(orClauses.join(','))
            .order('created_at', { ascending: false })
            .limit(50)

          if (!error && searchRequestSeqRef.current === reqSeq) {
            setServerSearchOrders((data || []).map((row: any) => mapServerOrderRow(row, businessId)))
          }
        } catch {
          // Silent fallback to local orders
        } finally {
          if (searchRequestSeqRef.current === reqSeq) {
            setSearchingServer(false)
          }
        }
      })()
    }, 300)

    return () => clearTimeout(timer)
  }, [isOpen, businessId, searchQuery])

  useEffect(() => {
    if (!isOpen || !businessId || !patchedOrder?.id) return
    const targetId = patchedOrder.id

    if (patchedOrder._needsSingleRowRefresh) {
      let cancelled = false
      void (async () => {
        try {
          const { data: row, error } = await supabase
            .from('orders')
            .select(POS_ORDER_SELECT)
            .eq('business_id', businessId)
            .eq('id', targetId)
            .maybeSingle()

          if (cancelled || error || !row) return

          const mappedRow = mapServerOrderRow(row, businessId)

          setOrders((prev) => {
            const next = prev.map((o) => (o.id === targetId ? mappedRow : o))
            writeOrderHistoryCache(businessId, next.filter((o) => !o.isPendingOfflineSync && !o.outboxStatus))
            return next
          })
        } catch {
          // Silent non-blocking fallback
        }
      })()
      return () => {
        cancelled = true
      }
    }

    const { _needsSingleRowRefresh: _r, _patchSeq: _s, ...cleanPatch } = patchedOrder
    setOrders((prev) => {
      const next = prev.map((o) => (o.id === targetId ? { ...o, ...cleanPatch } : o))
      writeOrderHistoryCache(businessId, next.filter((o) => !o.isPendingOfflineSync && !o.outboxStatus))
      return next
    })
  }, [isOpen, businessId, patchedOrder])

  const formatIDR = (val: number) => {
    return new Intl.NumberFormat('id-ID', {
      style: 'currency',
      currency: 'IDR',
      maximumFractionDigits: 0
    }).format(val || 0)
  }

  // Filtered orders by Search Query and Tab Filter (Supports Dual-Identifier Search: Official + Offline Number + Server Search Fallback)
  const filteredOrders = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    const sourcePool = (() => {
      if (!q || serverSearchOrders.length === 0) return orders
      const seen = new Set(orders.map((o) => o.id))
      const extras = serverSearchOrders.filter((o) => !seen.has(o.id))
      if (extras.length === 0) return orders
      return [...orders, ...extras].sort((a, b) => {
        const ta = new Date(a.order_date || a.created_at).getTime() || 0
        const tb = new Date(b.order_date || b.created_at).getTime() || 0
        return tb - ta
      })
    })()

    return sourcePool.filter((o) => {
      const numAudit = extractPosOrderNumberAudit(o)

      // 1. Tab status filter
      const isCancelledRow = o.status === 'cancelled' || (o.return_status === 'full' && o.grand_total <= 0.01)
      if (tabFilter === 'unpaid') {
        if (o.payment_status === 'paid' || isCancelledRow) return false
      } else if (tabFilter === 'paid') {
        if (o.payment_status !== 'paid' || isCancelledRow) return false
      } else if (tabFilter === 'replaced') {
        if (!numAudit.isReplaced && !numAudit.isOfflineFallback) return false
      }

      // 2. Search query filter (matches official order_number, replaced offline receipt number, customer name & phone)
      if (!q) return true
      const matchNo = matchesPosOrderNumberSearch(o, q)
      const custName = o.customer?.name?.toLowerCase() || ''
      const custPhone = o.customer?.phone?.toLowerCase() || ''
      return matchNo || custName.includes(q) || custPhone.includes(q)
    })
  }, [orders, serverSearchOrders, searchQuery, tabFilter])

  // Count metrics for tabs
  const unpaidCount = useMemo(() => {
    return orders.filter(
      (o) =>
        o.payment_status !== 'paid' &&
        o.status !== 'cancelled' &&
        !(o.return_status === 'full' && o.grand_total <= 0.01)
    ).length
  }, [orders])

  const replacedCount = useMemo(() => {
    return orders.filter((o) => {
      const audit = extractPosOrderNumberAudit(o)
      return audit.isReplaced || audit.isOfflineFallback
    }).length
  }, [orders])

  const pendingOfflineCount = useMemo(() => {
    return orders.filter(
      (o) => o.isPendingOfflineSync && o.outboxStatus !== 'failed' && o.outboxStatus !== 'cancelled'
    ).length
  }, [orders])

  const failedSyncCount = useMemo(() => {
    return orders.filter((o) => o.outboxStatus === 'failed').length
  }, [orders])

  const handleRefund = async (orderId: string, orderNumber: string) => {
    const confirm = window.confirm(
      `Apakah Anda yakin ingin membatalkan & refund pesanan #${orderNumber}?\n\n• Jurnal akuntansi pembalikan akan dibuat otomatis.\n• Stok barang fisik akan dikembalikan ke gudang.\n• Kas tunai akan dipotong dari laci shift kasir aktif.`
    )
    if (!confirm) return

    setProcessingRefundId(orderId)
    try {
      const res = await fetch('/api/pos/refund', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-business-id': businessId
        },
        body: JSON.stringify({
          business_id: businessId,
          order_id: orderId,
          refund_reason: 'Refund langsung dari Pusat Layanan Nota POS'
        })
      })

      const json = await res.json()
      if (!res.ok) {
        throw new Error(json.error || 'Gagal memproses refund')
      }

      alert(`Pesanan #${orderNumber} berhasil dibatalkan & direfund!`)
      fetchOrders()
      if (onRefundCompleted) onRefundCompleted()
    } catch (err: any) {
      console.error('Refund error:', err)
      alert('Gagal refund order: ' + err.message)
    } finally {
      setProcessingRefundId(null)
    }
  }

  // Header Title Component
  const modalTitle = (
    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 w-full pr-2">
      <div className="space-y-1">
        <div className="flex items-center gap-2">
          <span className="text-[10px] font-black tracking-widest uppercase bg-indigo-50 text-indigo-700 px-2.5 py-0.5 rounded-full border border-indigo-200">
            Post-Purchase Service Hub
          </span>
          {unpaidCount > 0 && (
            <span className="inline-flex items-center gap-1.5 text-[10px] font-black bg-rose-600 text-white px-2.5 py-0.5 rounded-full shadow-xs">
              <span className="w-1.5 h-1.5 rounded-full bg-white animate-ping" />
              {unpaidCount} Tagihan Piutang
            </span>
          )}
        </div>
        <h2 className="text-base sm:text-lg font-black text-slate-900 uppercase tracking-tight">
          Pusat Layanan Nota & Transaksi POS
        </h2>
        <p className="text-xs text-slate-500 font-medium">
          Pelunasan Piutang Kasir • Tukar Barang (Exchange) • Pengembalian Dana (Refund)
        </p>
      </div>
    </div>
  )

  // Footer Component
  const modalFooter = (
    <div className="flex flex-col sm:flex-row justify-between items-center gap-3 w-full">
      <div className="flex items-center gap-2 text-xs text-slate-500">
        <span>Menampilkan <strong className="text-slate-800">{filteredOrders.length}</strong> transaksi POS</span>
        {unpaidCount > 0 && (
          <span className="px-2.5 py-0.5 rounded-md text-[10px] font-black bg-rose-50 text-rose-700 border border-rose-200">
            {unpaidCount} tagihan belum lunas
          </span>
        )}
      </div>
      <button
        type="button"
        onClick={onClose}
        className="w-full sm:w-auto px-5 py-2.5 border border-slate-300 rounded-xl text-xs font-black uppercase tracking-wider text-slate-700 hover:bg-slate-100 transition active:scale-95"
      >
        Tutup
      </button>
    </div>
  )

  return (
    <FullScreenModal
      isOpen={isOpen}
      onClose={onClose}
      desktopSize="xl"
      title={modalTitle}
      footer={modalFooter}
    >
      <div className="space-y-4">
        {/* Toolbar: Search & Segmented Filter Tabs */}
        <div className="flex flex-col md:flex-row items-stretch md:items-center justify-between gap-3 p-3 bg-slate-50 border border-slate-200/80 rounded-2xl">
          {/* Filter Tabs */}
          <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar">
            <button
              type="button"
              onClick={() => setTabFilter('all')}
              className={`px-3 py-1.5 text-xs font-black rounded-xl transition ${
                tabFilter === 'all'
                  ? 'bg-slate-900 text-white shadow-xs'
                  : 'bg-white border border-slate-200 text-slate-600 hover:bg-slate-100'
              }`}
            >
              Semua ({orders.length})
            </button>
            <button
              type="button"
              onClick={() => setTabFilter('unpaid')}
              className={`px-3 py-1.5 text-xs font-black rounded-xl transition flex items-center gap-1.5 ${
                tabFilter === 'unpaid'
                  ? 'bg-rose-600 text-white shadow-xs'
                  : 'bg-white border border-rose-200 text-rose-700 hover:bg-rose-50'
              }`}
            >
              <span>Belum Lunas</span>
              <span className={`px-1.5 py-0.2 rounded-full text-[10px] ${
                tabFilter === 'unpaid' ? 'bg-rose-800 text-white' : 'bg-rose-100 text-rose-800 font-bold'
              }`}>
                {unpaidCount}
              </span>
            </button>
            <button
              type="button"
              onClick={() => setTabFilter('paid')}
              className={`px-3 py-1.5 text-xs font-black rounded-xl transition ${
                tabFilter === 'paid'
                  ? 'bg-emerald-700 text-white shadow-xs'
                  : 'bg-white border border-slate-200 text-slate-600 hover:bg-slate-100'
              }`}
            >
              ✓ Lunas
            </button>
            <button
              type="button"
              onClick={() => setTabFilter('replaced')}
              className={`px-3 py-1.5 text-xs font-black rounded-xl transition flex items-center gap-1.5 ${
                tabFilter === 'replaced'
                  ? 'bg-amber-600 text-white shadow-xs'
                  : 'bg-white border border-amber-300 text-amber-800 hover:bg-amber-50'
              }`}
              title="Filter khusus nota yang nomornya diganti/direkonsiliasi saat offline atau jaringan lambat"
            >
              <span>🔄 No. Nota Diganti / Offline</span>
              <span className={`px-1.5 py-0.2 rounded-full text-[10px] ${
                tabFilter === 'replaced' ? 'bg-amber-800 text-white' : 'bg-amber-100 text-amber-900 font-bold'
              }`}>
                {replacedCount}
              </span>
            </button>
          </div>

          {/* Search Input */}
          <div className="relative min-w-[280px]">
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="🔍 Cari No. Order / Struk Offline (OF...) / Pelanggan..."
              className="w-full pl-3.5 pr-8 py-2 text-xs bg-white border border-slate-300 rounded-xl focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 text-xs font-bold"
              >
                ✕
              </button>
            )}
          </div>
        </div>

        {/* Failed Sync Alert Banner (Zero Silent Drop) */}
        {failedSyncCount > 0 && (
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 px-4 py-3 rounded-2xl bg-rose-50 border border-rose-300 text-rose-950 text-xs">
            <div className="flex items-start sm:items-center gap-2">
              <span className="text-base leading-none">⚠️</span>
              <div>
                <p className="font-extrabold">
                  {failedSyncCount} nota gagal tersinkron ke server (data tetap aman tersimpan di perangkat ini).
                </p>
                <p className="text-[11px] text-rose-800">
                  Periksa alasan penolakan pada baris nota terkait (misal shift kasir belum dibuka / validasi stok), lalu klik sinkronkan ulang.
                </p>
              </div>
            </div>
            <button
              type="button"
              disabled={syncingOffline}
              onClick={handleSyncOfflineOrders}
              className="px-3 py-1.5 rounded-xl bg-rose-600 hover:bg-rose-700 text-white font-black text-xs transition shrink-0 disabled:opacity-50"
            >
              {syncingOffline ? 'Menyinkronkan...' : '🔄 Coba Sinkronkan Ulang'}
            </button>
          </div>
        )}

        {/* Offline / Pending Sync Banner */}
        {(isOfflineFallbackView || pendingOfflineCount > 0) && (
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 px-4 py-3 rounded-2xl bg-amber-50 border border-amber-300/80 text-amber-950 text-xs">
            <div className="flex items-start sm:items-center gap-2">
              <span className="text-base leading-none">⚡</span>
              <div>
                <p className="font-extrabold">
                  {pendingOfflineCount > 0
                    ? `${pendingOfflineCount} transaksi lokal sedang menunggu sinkronisasi ke server.`
                    : 'Mode Offline / Jaringan Lambat — Menampilkan riwayat transaksi tersimpan lokal.'}
                </p>
                <p className="text-[11px] text-amber-800">
                  Nomor nota sudah permanen (urut per perangkat) dan data aman tersimpan di IndexedDB perangkat ini.
                </p>
              </div>
            </div>
            {pendingOfflineCount > 0 && (
              <button
                type="button"
                disabled={syncingOffline}
                onClick={handleSyncOfflineOrders}
                className="px-3 py-1.5 rounded-xl bg-amber-600 hover:bg-amber-700 text-white font-black text-xs transition shrink-0 disabled:opacity-50"
              >
                {syncingOffline ? 'Menyinkronkan...' : '🔄 Sinkronkan Sekarang'}
              </button>
            )}
          </div>
        )}

        {/* Loading State */}
        {loading ? (
          <div className="flex flex-col items-center justify-center py-16 space-y-3">
            <div className="w-9 h-9 border-4 border-indigo-600 border-t-transparent rounded-full animate-spin"></div>
            <p className="text-xs font-bold text-slate-500">Memuat riwayat transaksi POS...</p>
          </div>
        ) : filteredOrders.length === 0 ? (
          <div className="flex flex-col items-center justify-center py-16 text-center p-8 border border-dashed border-slate-300 rounded-3xl bg-white">
            <span className="text-4xl mb-2">📄</span>
            <p className="text-sm font-black text-slate-800">Tidak Ada Transaksi Ditemukan</p>
            <p className="text-xs text-slate-500 mt-1 max-w-sm">
              {searchQuery
                ? `Tidak ada pesanan yang sesuai dengan kata kunci "${searchQuery}".`
                : tabFilter === 'unpaid'
                ? 'Semua pesanan POS telah lunas sepenuhnya (Saldo piutang Rp 0).'
                : 'Belum ada transaksi POS yang tercatat.'}
            </p>
          </div>
        ) : (
          <>
            {/* ─── DESKTOP TABLE VIEW (hidden md:block) ─────────────────────────── */}
            <div className="hidden md:block overflow-x-auto border border-slate-200/90 rounded-2xl bg-white shadow-xs">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="bg-slate-50/90 border-b border-slate-200 text-slate-500 font-extrabold uppercase tracking-wider text-[10px]">
                    <th className="px-4 py-3.5">No. Order</th>
                    <th className="px-4 py-3.5">Waktu Transaksi</th>
                    <th className="px-4 py-3.5">Pelanggan</th>
                    <th className="px-4 py-3.5 text-right">Total Tagihan</th>
                    <th className="px-4 py-3.5">Status Pembayaran</th>
                    <th className="px-4 py-3.5 text-center">Metode</th>
                    <th className="px-4 py-3.5 text-center">Status</th>
                    <th className="px-4 py-3.5 text-right min-w-[210px]">Pusat Layanan (Aksi)</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 font-medium text-slate-800">
                  {filteredOrders.map((order) => {
                    const grandTotal = order.grand_total
                    const isFullReturned = order.return_status === 'full' && grandTotal <= 0.01
                    const isCompleted = order.status === 'completed' && !isFullReturned
                    const isCancelled = order.status === 'cancelled' || isFullReturned
                    const amountPaid = order.amount_paid || 0
                    const outstanding = Math.max(0, grandTotal - amountPaid)
                    const isPaid = !isCancelled && order.payment_status === 'paid' && outstanding <= 0.01
                    const numAudit = extractPosOrderNumberAudit(order)

                    return (
                      <tr 
                        key={order.id} 
                        className={`hover:bg-indigo-50/30 transition-colors ${
                          !isPaid && !isCancelled ? 'bg-rose-50/15' : ''
                        }`}
                      >
                        {/* No Order + Keterangan Pergantian Nomor Offline/Jaringan Lambat */}
                        <td className="px-4 py-3.5">
                          <div className="font-mono font-black text-slate-900">
                            #{order.order_number}
                          </div>
                          {order.outboxStatus === 'failed' ? (
                            <div className="mt-1 space-y-1">
                              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-rose-50 border border-rose-300 text-rose-900 text-[10px] font-bold">
                                <span>❌</span>
                                <span>Gagal Sinkron</span>
                              </span>
                              {order.syncError && (
                                <span className="block text-[10px] text-rose-700 font-semibold max-w-[230px] leading-snug">
                                  {order.syncError}
                                </span>
                              )}
                            </div>
                          ) : order.outboxStatus === 'cancelled' ? (
                            <div className="mt-1 space-y-0.5">
                              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-slate-100 border border-slate-300 text-slate-700 text-[10px] font-bold">
                                <span>🚫</span>
                                <span>Dibatalkan (Lokal)</span>
                              </span>
                              <span className="block text-[10px] text-slate-500 font-medium max-w-[230px] leading-snug">
                                {order.cancelReason || 'Tidak masuk server / jurnal'}
                              </span>
                            </div>
                          ) : order.isPendingOfflineSync ? (
                            <div className="mt-1 flex items-center gap-1 flex-wrap">
                              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-amber-50 border border-amber-300 text-amber-900 text-[10px] font-bold">
                                <span>⏳</span>
                                <span>Menunggu Sinkronisasi</span>
                              </span>
                            </div>
                          ) : null}
                          {!order.isPendingOfflineSync && !order.outboxStatus && numAudit.isReplaced && numAudit.replacedFromNumber && (
                            <div className="mt-1 space-y-0.5">
                              <span
                                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-amber-50 border border-amber-300 text-amber-900 text-[10px] font-bold font-mono"
                                title={`Nomor struk awal diganti ke #${order.order_number} karena ${numAudit.reasonLabel || 'Rekonsiliasi Offline'}`}
                              >
                                <span>🔄</span>
                                <span>Struk Awal: #{numAudit.replacedFromNumber}</span>
                              </span>
                              {numAudit.reasonLabel && (
                                <span className="block text-[10px] text-amber-700 font-semibold">
                                  Ket: {numAudit.reasonLabel}
                                </span>
                              )}
                            </div>
                          )}
                          {!order.isPendingOfflineSync && !order.outboxStatus && !numAudit.isReplaced && numAudit.isOfflineFallback && (
                            <div className="mt-1 flex items-center gap-1 flex-wrap">
                              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-amber-50 border border-amber-300 text-amber-900 text-[10px] font-bold">
                                <span>⚡</span>
                                <span>{numAudit.reasonLabel || 'Nota Offline'}</span>
                              </span>
                            </div>
                          )}
                        </td>

                        {/* Waktu */}
                        <td className="px-4 py-3.5 text-slate-500 text-[11px] whitespace-nowrap">
                          {formatDisplayDate(order.order_date || order.created_at, 'datetime', timezone)}
                        </td>

                        {/* Customer */}
                        <td className="px-4 py-3.5">
                          <p className="font-extrabold text-slate-900">
                            👤 {order.customer?.name || 'Pelanggan Tamu'}
                          </p>
                          {order.customer?.phone && order.customer?.phone !== '0' && (
                            <p className="text-[10px] text-slate-400 font-mono">
                              📞 +{order.customer?.phone}
                            </p>
                          )}
                        </td>

                        {/* Total Tagihan */}
                        <td className="px-4 py-3.5 text-right font-black text-slate-900 font-mono whitespace-nowrap">
                          {formatIDR(grandTotal)}
                        </td>

                        {/* Status Pembayaran & Sisa */}
                        <td className="px-4 py-3.5">
                          {isPaid ? (
                            <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-[10px] font-black bg-emerald-50 border border-emerald-200 text-emerald-800 uppercase tracking-wider">
                              <span>✓</span> Lunas
                            </span>
                          ) : isCancelled ? (
                            <span className="inline-flex items-center px-2 py-0.5 rounded-lg text-[10px] font-bold bg-slate-100 text-slate-500 border border-slate-200 uppercase">
                              Dibatalkan
                            </span>
                          ) : (
                            <div className="space-y-0.5">
                              <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-lg text-[10px] font-black bg-rose-50 border border-rose-200 text-rose-700 uppercase tracking-wider">
                                <span className="w-1.5 h-1.5 rounded-full bg-rose-500 shrink-0" />
                                {amountPaid > 0 ? 'Cicilan / DP' : 'Belum Bayar'}
                              </span>
                              <div className="text-[10px] text-rose-700 font-black font-mono">
                                Sisa: {formatIDR(outstanding)}
                              </div>
                            </div>
                          )}
                        </td>

                        {/* Metode Bayar */}
                        <td className="px-4 py-3.5 text-center">
                          <span className="px-2 py-0.5 rounded-md text-[10px] font-bold bg-slate-100 border border-slate-200 text-slate-700 uppercase tracking-wider">
                            {order.payment_method}
                          </span>
                        </td>

                        {/* Status Order */}
                        <td className="px-4 py-3.5 text-center">
                          {isCompleted ? (
                            <span className="px-2 py-0.5 rounded-md text-[10px] font-bold bg-emerald-50 border border-emerald-200 text-emerald-700 uppercase">
                              Selesai
                            </span>
                          ) : isCancelled ? (
                            isFullReturned ? (
                              <span className="px-2 py-0.5 rounded-md text-[10px] font-bold bg-rose-50 border border-rose-200 text-rose-700 uppercase">
                                Diretur Penuh
                              </span>
                            ) : order.outboxStatus === 'cancelled' ? (
                              <span className="px-2 py-0.5 rounded-md text-[10px] font-bold bg-slate-100 border border-slate-200 text-slate-600 uppercase">
                                Dibatalkan
                              </span>
                            ) : (
                              <span className="px-2 py-0.5 rounded-md text-[10px] font-bold bg-rose-50 border border-rose-200 text-rose-700 uppercase">
                                Direfund
                              </span>
                            )
                          ) : (
                            <span className="px-2 py-0.5 rounded-md text-[10px] font-bold bg-blue-50 border border-blue-200 text-blue-700 uppercase">
                              {order.status}
                            </span>
                          )}
                        </td>

                        {/* ─── DESKTOP ACTION COLUMN (Aesthetic & Segmented) ─── */}
                        <td className="px-4 py-3.5 text-right whitespace-nowrap">
                          {order.outboxStatus === 'failed' ? (
                            <div className="flex items-center justify-end gap-1.5">
                              <button
                                type="button"
                                disabled={syncingOffline || cancellingAttemptId === order.attemptId}
                                onClick={handleSyncOfflineOrders}
                                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-rose-600 hover:bg-rose-700 text-white font-black text-[11px] shadow-xs transition active:scale-95 disabled:opacity-50 cursor-pointer"
                                title={order.syncError || 'Coba sinkronkan ulang ke server'}
                              >
                                <span>🔄</span>
                                <span>{syncingOffline ? 'Mengirim...' : 'Coba Ulang'}</span>
                              </button>
                              <button
                                type="button"
                                disabled={syncingOffline || cancellingAttemptId === order.attemptId}
                                onClick={() =>
                                  order.attemptId &&
                                  handleCancelFailedOrder(order.attemptId, order.order_number)
                                }
                                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 border border-slate-300 font-bold text-[11px] transition active:scale-95 disabled:opacity-50 cursor-pointer"
                                title="Batalkan nota gagal sinkron ini (tetap tersimpan di riwayat lokal)"
                              >
                                <span>{cancellingAttemptId === order.attemptId ? '...' : 'Batalkan'}</span>
                              </button>
                            </div>
                          ) : order.outboxStatus === 'cancelled' ? (
                            <span className="inline-flex items-center px-3 py-1.5 rounded-xl bg-slate-100 border border-slate-200 text-slate-500 font-bold text-[11px]">
                              Dibatalkan (Lokal)
                            </span>
                          ) : order.isPendingOfflineSync ? (
                            <span
                              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-amber-50 border border-amber-200 text-amber-800 font-bold text-[11px]"
                              title="Menunggu sinkronisasi ke server sebelum layanan pelunasan/tukar/refund tersedia"
                            >
                              ⏳ Menunggu Sync
                            </span>
                          ) : !isPaid && !isCancelled ? (
                            /* Case 1: Tagihan Piutang (Action: Pelunasan Utama) */
                            <div className="flex items-center justify-end gap-1.5">
                              <button
                                type="button"
                                onClick={() => onSelectOrder?.(order)}
                                className="inline-flex items-center gap-2 px-3.5 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-black text-xs shadow-xs hover:shadow-md transition-all active:scale-95 group cursor-pointer"
                                title="Pelunasan Sisa Tagihan Nota"
                              >
                                <svg className="w-3.5 h-3.5 text-emerald-200" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                  <rect x="2" y="5" width="20" height="14" rx="2" strokeWidth="2.5"/>
                                  <line x1="2" y1="10" x2="22" y2="10" strokeWidth="2.5"/>
                                </svg>
                                <span>Lunasi</span>
                                <span className="bg-emerald-950/40 text-emerald-100 text-[10px] px-2 py-0.5 rounded-md font-mono font-bold">
                                  {formatIDR(outstanding)}
                                </span>
                              </button>
                              <button
                                type="button"
                                onClick={() => onSelectOrder?.(order)}
                                className="p-1.5 rounded-xl border border-slate-200 text-slate-400 hover:text-indigo-600 hover:bg-indigo-50 hover:border-indigo-200 transition active:scale-95"
                                title="Lihat Rincian Nota"
                              >
                                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"/>
                                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z"/>
                                </svg>
                              </button>
                            </div>
                          ) : isPaid && isCompleted ? (
                            /* Case 2: Lunas & Selesai (Action: Layanan Tukar, Refund, Detail) */
                            <div className="flex items-center justify-end gap-1.5">
                              <button
                                type="button"
                                onClick={() => onSelectOrder?.(order)}
                                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-slate-900 hover:bg-indigo-600 text-white font-extrabold text-xs shadow-xs hover:shadow-md transition-all active:scale-95 group"
                              >
                                <svg className="w-3.5 h-3.5 text-indigo-300 group-hover:rotate-180 transition-transform duration-300" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M8 7h12m0 0l-4-4m4 4l-4 4m0 6H4m0 0l4 4m-4-4l4-4"/>
                                </svg>
                                <span>Layanan & Tukar</span>
                              </button>
                              <button
                                type="button"
                                disabled={processingRefundId === order.id}
                                onClick={() => handleRefund(order.id, order.order_number)}
                                className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200/80 font-bold text-xs transition active:scale-95 disabled:opacity-50"
                                title="Refund Pesanan Kasir"
                              >
                                <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M3 10h10a5 5 0 015 5v2a5 5 0 01-5 5H6m-3-12l4-4m-4 4l4 4"/>
                                </svg>
                                <span>{processingRefundId === order.id ? '...' : 'Refund'}</span>
                              </button>
                              <button
                                type="button"
                                onClick={() => onSelectOrder?.(order)}
                                className="p-1.5 rounded-xl border border-slate-200 text-slate-400 hover:text-indigo-600 hover:bg-indigo-50 hover:border-indigo-200 transition active:scale-95"
                                title="Lihat Rincian Nota"
                              >
                                <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M15 12a3 3 0 11-6 0 3 3 0 016 0z"/>
                                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M2.458 12C3.732 7.943 7.523 5 12 5c4.478 0 8.268 2.943 9.542 7-1.274 4.057-5.064 7-9.542 7-4.477 0-8.268-2.943-9.542-7z"/>
                                </svg>
                              </button>
                            </div>
                          ) : (
                            /* Case 3: Batal / Direfund */
                            <div className="flex items-center justify-end">
                              <button
                                type="button"
                                onClick={() => onSelectOrder?.(order)}
                                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold text-xs transition active:scale-95"
                              >
                                <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z"/>
                                </svg>
                                <span>Rincian Nota</span>
                              </button>
                            </div>
                          )}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>

            {/* ─── MOBILE CARD VIEW (block md:hidden) ───────────────────────────── */}
            <div className="block md:hidden space-y-3">
              {filteredOrders.map((order) => {
                const grandTotal = order.grand_total
                const isFullReturned = order.return_status === 'full' && grandTotal <= 0.01
                const isCompleted = order.status === 'completed' && !isFullReturned
                const isCancelled = order.status === 'cancelled' || isFullReturned
                const amountPaid = order.amount_paid || 0
                const outstanding = Math.max(0, grandTotal - amountPaid)
                const isPaid = !isCancelled && order.payment_status === 'paid' && outstanding <= 0.01
                const numAudit = extractPosOrderNumberAudit(order)

                return (
                  <div
                    key={order.id}
                    className={`p-4 bg-white border rounded-2xl shadow-xs space-y-3 transition ${
                      !isPaid && !isCancelled
                        ? 'border-rose-200 bg-rose-50/15'
                        : 'border-slate-200'
                    }`}
                  >
                    {/* Top Row: Order Number & Status */}
                    <div className="flex items-start justify-between gap-2">
                      <div className="space-y-1">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span className="font-mono font-black text-slate-900 text-xs">
                            #{order.order_number}
                          </span>
                          <span className="text-[10px] text-slate-400">
                            {formatDisplayDate(order.order_date || order.created_at, 'datetime', timezone)}
                          </span>
                        </div>
                        {order.outboxStatus === 'failed' ? (
                          <div className="space-y-1">
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-rose-50 border border-rose-300 text-rose-900 text-[10px] font-bold">
                              <span>❌</span>
                              <span>Gagal Sinkron</span>
                            </span>
                            {order.syncError && (
                              <p className="text-[10px] text-rose-700 font-semibold leading-snug">
                                {order.syncError}
                              </p>
                            )}
                          </div>
                        ) : order.outboxStatus === 'cancelled' ? (
                          <div className="space-y-0.5">
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-slate-100 border border-slate-300 text-slate-700 text-[10px] font-bold">
                              <span>🚫</span>
                              <span>Dibatalkan (Lokal)</span>
                            </span>
                            <p className="text-[10px] text-slate-500 font-medium leading-snug">
                              {order.cancelReason || 'Tidak masuk server / jurnal'}
                            </p>
                          </div>
                        ) : order.isPendingOfflineSync ? (
                          <div className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-amber-50 border border-amber-300 text-amber-900 text-[10px] font-bold">
                            <span>⏳</span>
                            <span>Menunggu Sinkronisasi</span>
                          </div>
                        ) : null}
                        {!order.isPendingOfflineSync && !order.outboxStatus && numAudit.isReplaced && numAudit.replacedFromNumber && (
                          <div className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-amber-50 border border-amber-300 text-amber-900 text-[10px] font-bold">
                            <span>🔄</span>
                            <span>Diganti dari: <strong className="font-mono">#{numAudit.replacedFromNumber}</strong> ({numAudit.reasonLabel || 'Offline'})</span>
                          </div>
                        )}
                        {!order.isPendingOfflineSync && !order.outboxStatus && !numAudit.isReplaced && numAudit.isOfflineFallback && (
                          <div className="flex items-center gap-1 flex-wrap">
                            <div className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-amber-50 border border-amber-300 text-amber-900 text-[10px] font-bold">
                              <span>⚡</span>
                              <span>{numAudit.reasonLabel || 'Nota Offline'}</span>
                            </div>
                          </div>
                        )}
                      </div>
                      {isPaid ? (
                        <span className="px-2 py-0.5 rounded-full text-[10px] font-black bg-emerald-50 text-emerald-800 border border-emerald-200">
                          ✓ Lunas
                        </span>
                      ) : isCancelled ? (
                        <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-slate-100 text-slate-500">
                          {isFullReturned
                            ? 'Diretur Penuh'
                            : order.outboxStatus === 'cancelled'
                            ? 'Dibatalkan'
                            : 'Direfund'}
                        </span>
                      ) : (
                        <span className="px-2.5 py-0.5 rounded-full text-[10px] font-black bg-rose-50 text-rose-700 border border-rose-200 flex items-center gap-1">
                          <span className="w-1.5 h-1.5 rounded-full bg-rose-500" />
                          Sisa: {formatIDR(outstanding)}
                        </span>
                      )}
                    </div>

                    {/* Middle Row: Customer & Total */}
                    <div className="flex items-start justify-between text-xs pt-1 border-t border-slate-100">
                      <div>
                        <p className="font-bold text-slate-800">👤 {order.customer?.name || 'Pelanggan Tamu'}</p>
                        {order.customer?.phone && order.customer?.phone !== '0' && (
                          <p className="text-[10px] text-slate-400 font-mono">📞 +{order.customer.phone}</p>
                        )}
                      </div>
                      <div className="text-right">
                        <p className="font-black text-slate-900 text-sm font-mono">{formatIDR(grandTotal)}</p>
                        <span className="text-[10px] uppercase font-bold text-slate-400">{order.payment_method}</span>
                      </div>
                    </div>

                    {/* Bottom Action Strip (Thumb-Friendly Touch Targets) */}
                    <div className="pt-2 border-t border-slate-100 flex items-center gap-2">
                      {order.outboxStatus === 'failed' ? (
                        <div className="w-full flex items-center gap-2">
                          <button
                            type="button"
                            disabled={syncingOffline || cancellingAttemptId === order.attemptId}
                            onClick={handleSyncOfflineOrders}
                            className="flex-1 py-2.5 px-3 bg-rose-600 active:bg-rose-700 text-white rounded-xl font-black text-xs shadow-xs flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
                          >
                            <span>🔄</span>
                            <span>{syncingOffline ? 'Mengirim Ulang...' : 'Coba Sinkronkan Ulang'}</span>
                          </button>
                          <button
                            type="button"
                            disabled={syncingOffline || cancellingAttemptId === order.attemptId}
                            onClick={() =>
                              order.attemptId &&
                              handleCancelFailedOrder(order.attemptId, order.order_number)
                            }
                            className="py-2.5 px-3.5 bg-slate-100 active:bg-slate-200 text-slate-700 border border-slate-300 rounded-xl font-bold text-xs cursor-pointer disabled:opacity-50"
                          >
                            {cancellingAttemptId === order.attemptId ? '...' : 'Batalkan'}
                          </button>
                        </div>
                      ) : order.outboxStatus === 'cancelled' ? (
                        <div className="w-full py-2 px-3 bg-slate-100 border border-slate-200 text-slate-600 rounded-xl font-bold text-xs text-center">
                          Nota dibatalkan lokal (tidak masuk server/jurnal)
                        </div>
                      ) : order.isPendingOfflineSync ? (
                        <div className="w-full py-2 px-3 bg-amber-50 border border-amber-200 text-amber-800 rounded-xl font-bold text-xs text-center">
                          ⏳ Menunggu Sinkronisasi Server
                        </div>
                      ) : !isPaid && !isCancelled ? (
                        <button
                          type="button"
                          onClick={() => onSelectOrder?.(order)}
                          className="w-full py-2.5 px-3 bg-emerald-600 active:bg-emerald-700 text-white rounded-xl font-black text-xs shadow-xs flex items-center justify-center gap-2 cursor-pointer"
                        >
                          <svg className="w-4 h-4 text-emerald-200" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                            <rect x="2" y="5" width="20" height="14" rx="2" strokeWidth="2.5"/>
                            <line x1="2" y1="10" x2="22" y2="10" strokeWidth="2.5"/>
                          </svg>
                          <span>Lunasi Sisa Tagihan</span>
                          <span className="bg-emerald-950/40 text-emerald-100 text-[10px] px-2 py-0.5 rounded-md font-mono font-bold">
                            {formatIDR(outstanding)}
                          </span>
                        </button>
                      ) : isPaid && isCompleted ? (
                        <>
                          <button
                            type="button"
                            onClick={() => onSelectOrder?.(order)}
                            className="flex-1 py-2 px-3 bg-slate-900 active:bg-indigo-600 text-white rounded-xl font-black text-xs flex items-center justify-center gap-1.5 shadow-xs"
                          >
                            <svg className="w-3.5 h-3.5 text-indigo-300" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M8 7h12m0 0l-4-4m4 4l-4 4m0 6H4m0 0l4 4m-4-4l4-4"/>
                            </svg>
                            <span>Layanan & Tukar</span>
                          </button>
                          <button
                            type="button"
                            disabled={processingRefundId === order.id}
                            onClick={() => handleRefund(order.id, order.order_number)}
                            className="py-2 px-3 bg-rose-50 text-rose-700 border border-rose-200 rounded-xl font-bold text-xs"
                          >
                            {processingRefundId === order.id ? '...' : '↩️ Refund'}
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          onClick={() => onSelectOrder?.(order)}
                          className="w-full py-2 bg-slate-100 text-slate-700 rounded-xl font-bold text-xs flex items-center justify-center gap-1.5"
                        >
                          <svg className="w-3.5 h-3.5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z"/>
                          </svg>
                          <span>Lihat Rincian Nota</span>
                        </button>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>
          </>
        )}
      </div>
    </FullScreenModal>
  )
}
