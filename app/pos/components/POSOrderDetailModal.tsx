"use client"

import { useState, useEffect, useMemo, useCallback } from 'react'
import { FullScreenModal } from '@/components/ui/FullScreenModal'
import { formatDisplayDate } from '@/lib/timeUtils'
import { ReceiptData, ReceiptLoyaltyInfo, CustomerOtherDebtItem } from '@/lib/pos/printerAdapter'
import ReceiptPreviewModal from './ReceiptPreviewModal'
import KitchenTicketPreviewModal from './KitchenTicketPreviewModal'
import { getStoredReceiptSettings } from './ReceiptSettingsModal'
import { getStoredKitchenSettings } from '@/lib/pos/kitchenSettings'
import { buildKitchenTicketsFromItems, KitchenTicketData } from '@/lib/pos/kitchenTicketBuilder'
import { buildReceiptDataFromOrder } from '@/lib/pos/receiptDataBuilder'
import { extractPosOrderNumberAudit } from '@/lib/pos/orderNumberHelper'
import CashPaymentModal, { type PaymentResult } from './CashPaymentModal'
import POSReturnModal from './POSReturnModal'
import { supabase } from '@/lib/supabase'
import { useUserContext } from '@/components/UserContext'
import { resolvePosMode } from '@/lib/pos/posMode'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID_RE.test(v)

type PatchedOrderPayload = {
  id: string
  amount_paid?: number
  payment_status?: 'paid' | 'partial' | 'unpaid'
  status?: string
  _needsSingleRowRefresh?: boolean
}

type Props = {
  isOpen: boolean
  onClose: () => void
  order: any | null
  businessId?: string
  timezone?: string
  businessName?: string
  cashierName?: string
  currentShiftId?: string | null
  onRefundSuccess?: (patchedOrder?: PatchedOrderPayload) => void
  onOrderUpdated?: (patchedOrder?: PatchedOrderPayload) => void
}

interface PaymentRecord {
  id: string
  date: string
  amount: number
  payment_method: string
  payment_method_account_id?: string | null
  payment_kind: 'payment' | 'refund' | 'void'
  cash_received: number
  change_amount: number
  reference_number?: string | null
  notes?: string | null
  created_at: string
  voided_payment_id?: string | null
  account?: { name?: string | null; code?: string | null } | null
}

export default function POSOrderDetailModal({
  isOpen,
  onClose,
  order,
  businessId,
  timezone,
  businessName = 'ShapeUp Store',
  cashierName = 'Kasir',
  currentShiftId = null,
  onRefundSuccess,
  onOrderUpdated
}: Props) {
  // ─── 1. ALL HOOKS UNCONDITIONALLY AT TOP (ZERO REACT HOOKS VIOLATIONS) ──────
  const { activeBusiness } = useUserContext()
  const posMode = useMemo(() => resolvePosMode(activeBusiness), [activeBusiness])
  const [currentOrder, setCurrentOrder] = useState<any | null>(order)
  const effectiveBusinessId = businessId || currentOrder?.business_id || activeBusiness?.id
  const [payments, setPayments] = useState<PaymentRecord[]>([])
  const [loadingPayments, setLoadingPayments] = useState(false)
  const [paymentError, setPaymentError] = useState<string | null>(null)
  const [orderLoyaltyInfo, setOrderLoyaltyInfo] = useState<ReceiptLoyaltyInfo | null>(null)

  const [isReceiptPreviewOpen, setIsReceiptPreviewOpen] = useState(false)
  const [receiptData, setReceiptData] = useState<ReceiptData | null>(null)
  const [receiptMode, setReceiptMode] = useState<'settlement' | 'full'>('full')
  const [showReceiptModeToggle, setShowReceiptModeToggle] = useState(false)
  const [otherUnpaidOrders, setOtherUnpaidOrders] = useState<CustomerOtherDebtItem[]>([])
  const [kitchenTickets, setKitchenTickets] = useState<KitchenTicketData[]>([])
  const [isKitchenModalOpen, setIsKitchenModalOpen] = useState(false)
  const [processingRefund, setProcessingRefund] = useState(false)
  const [refundError, setRefundError] = useState<string | null>(null)

  // Universal Payment Modal State for Paying Remaining Balance
  const [isPayModalOpen, setIsPayModalOpen] = useState(false)
  const [isReturnModalOpen, setIsReturnModalOpen] = useState(false)
  const [storeCreditBalance, setStoreCreditBalance] = useState<number>(0)
  const [redeemingStoreCredit, setRedeemingStoreCredit] = useState(false)

  // Void Individual Payment State
  const [processingVoidId, setProcessingVoidId] = useState<string | null>(null)

  // Sync prop changes into currentOrder
  useEffect(() => {
    setCurrentOrder(order)
    setIsPayModalOpen(false)
    setIsReturnModalOpen(false)
    setIsReceiptPreviewOpen(false)
    setShowReceiptModeToggle(false)
    setRefundError(null)
  }, [order])

  const orderId = currentOrder?.id

  // Fetch payments from order_payments table (with account label resolution)
  const fetchPayments = useCallback(async (targetOrderId: string): Promise<PaymentRecord[]> => {
    if (!targetOrderId) return []
    if (!isUuid(targetOrderId)) {
      const rawPayments = currentOrder?.raw_source_data?.payments || []
      const mapped: PaymentRecord[] = Array.isArray(rawPayments)
        ? rawPayments.map((rp: any, idx: number) => ({
            id: `raw-${idx}`,
            date: currentOrder?.order_date || currentOrder?.created_at || new Date().toISOString(),
            amount: Number(rp.amount || currentOrder?.grand_total || 0),
            payment_method: String(rp.method || currentOrder?.payment_method || 'cash').toLowerCase(),
            payment_kind: 'payment',
            cash_received: Number(rp.cash_received || rp.amount || 0),
            change_amount: Number(rp.change_amount || 0),
            reference_number: rp.reference_number || null,
            notes: rp.notes || null,
            created_at: currentOrder?.created_at || new Date().toISOString(),
            account: rp.account_name ? { name: rp.account_name } : null
          }))
        : []
      setPayments(mapped)
      return mapped
    }
    setLoadingPayments(true)
    setPaymentError(null)
    try {
      let rows: PaymentRecord[] = []
      const { data, error } = await supabase
        .from('order_payments')
        .select(`
          id,
          date,
          amount,
          payment_method,
          payment_method_account_id,
          payment_kind,
          cash_received,
          change_amount,
          reference_number,
          notes,
          created_at,
          voided_payment_id,
          account:accounts!payment_method_account_id(name, code)
        `)
        .eq('order_id', targetOrderId)
        .order('created_at', { ascending: true })

      if (error) {
        // Fallback query without nested join in case PostgREST FK hint differs
        const { data: plainData, error: plainErr } = await supabase
          .from('order_payments')
          .select(`
            id,
            date,
            amount,
            payment_method,
            payment_method_account_id,
            payment_kind,
            cash_received,
            change_amount,
            reference_number,
            notes,
            created_at,
            voided_payment_id
          `)
          .eq('order_id', targetOrderId)
          .order('created_at', { ascending: true })

        if (plainErr) {
          console.warn('Fetch order_payments warning:', plainErr.message)
          const rawPayments = currentOrder?.raw_source_data?.payments || []
          if (rawPayments.length > 0) {
            const mapped: PaymentRecord[] = rawPayments.map((rp: any, idx: number) => ({
              id: `raw-${idx}`,
              date: currentOrder.order_date || currentOrder.created_at,
              amount: Number(rp.amount || currentOrder.grand_total || 0),
              payment_method: String(rp.method || currentOrder.payment_method || 'cash').toLowerCase(),
              payment_kind: 'payment',
              cash_received: Number(rp.cash_received || rp.amount || 0),
              change_amount: Number(rp.change_amount || 0),
              reference_number: rp.reference_number || null,
              notes: rp.notes || null,
              created_at: currentOrder.created_at,
              account: rp.account_name ? { name: rp.account_name } : null
            }))
            setPayments(mapped)
            return mapped
          }
          setPaymentError(plainErr.message)
          return []
        }

        const plainRows = (plainData as PaymentRecord[]) || []
        const accIds = Array.from(
          new Set(plainRows.map((r) => r.payment_method_account_id).filter((id): id is string => Boolean(id)))
        )
        const accMap = new Map<string, { name?: string | null; code?: string | null }>()
        if (accIds.length > 0) {
          const { data: accRows } = await supabase
            .from('accounts')
            .select('id, name, code')
            .in('id', accIds)
          for (const a of accRows || []) {
            accMap.set(a.id, { name: a.name, code: a.code })
          }
        }
        rows = plainRows.map((r) => ({
          ...r,
          account: r.payment_method_account_id ? accMap.get(r.payment_method_account_id) || null : null
        }))
      } else {
        rows = ((data as any[]) || []).map((r) => ({
          ...r,
          account: Array.isArray(r.account) ? r.account[0] || null : r.account || null
        }))
      }

      if (rows.length === 0 && currentOrder?.raw_source_data?.payments) {
        const rawList = currentOrder.raw_source_data.payments
        const mapped: PaymentRecord[] = rawList.map((rp: any, idx: number) => ({
          id: `raw-${idx}`,
          date: currentOrder.order_date || currentOrder.created_at,
          amount: Number(rp.amount || currentOrder.grand_total || 0),
          payment_method: String(rp.method || currentOrder.payment_method || 'cash').toLowerCase(),
          payment_kind: 'payment',
          cash_received: Number(rp.cash_received || rp.amount || 0),
          change_amount: Number(rp.change_amount || 0),
          reference_number: rp.reference_number || null,
          notes: rp.notes || null,
          created_at: currentOrder.created_at,
          account: rp.account_name ? { name: rp.account_name } : null
        }))
        setPayments(mapped)
        return mapped
      }

      setPayments(rows)
      return rows
    } catch (err: any) {
      console.error('Fetch order payments error:', err)
      setPaymentError(err.message || 'Gagal memuat rincian pembayaran.')
      return []
    } finally {
      setLoadingPayments(false)
    }
  }, [currentOrder?.raw_source_data, currentOrder?.order_date, currentOrder?.created_at, currentOrder?.grand_total, currentOrder?.payment_method])

  const fetchOtherUnpaidOrders = useCallback(
    async (targetBizId?: string, targetCustId?: string | null, excludeOrderId?: string): Promise<CustomerOtherDebtItem[]> => {
      if (!isUuid(targetBizId) || !isUuid(targetCustId) || !isUuid(excludeOrderId)) {
        setOtherUnpaidOrders([])
        return []
      }
      try {
        const res = await fetch(
          `/api/pos/customer-receivables?customer_id=${encodeURIComponent(targetCustId)}&business_id=${encodeURIComponent(targetBizId)}`,
          { headers: { 'x-business-id': targetBizId } }
        )
        const data = res.ok ? await res.json().catch(() => null) : null
        if (!data?.success || !Array.isArray(data.unpaidOrders)) {
          setOtherUnpaidOrders([])
          return []
        }
        const mapped: CustomerOtherDebtItem[] = data.unpaidOrders
          .filter((o: any) => o.id !== excludeOrderId && Number(o.remaining_balance || 0) > 0.01)
          .map((o: any) => ({
            orderNumber: o.order_number,
            remainingBalance: Number(o.remaining_balance || 0),
            date: o.order_date
          }))
        setOtherUnpaidOrders(mapped)
        return mapped
      } catch {
        setOtherUnpaidOrders([])
        return []
      }
    },
    []
  )

  const fetchStoreCreditBalance = useCallback(
    async (targetBizId?: string, targetCustId?: string | null, custNameRaw?: string | null) => {
      const lowerName = String(custNameRaw || '').trim().toLowerCase()
      const isGuest =
        !isUuid(targetBizId) ||
        !isUuid(targetCustId) ||
        lowerName === 'umum' ||
        lowerName === 'pelanggan umum' ||
        lowerName.includes('walk-in') ||
        lowerName.includes('guest')

      if (isGuest) {
        setStoreCreditBalance(0)
        return
      }
      try {
        const { data } = await supabase
          .from('customer_store_credits')
          .select('balance')
          .eq('business_id', targetBizId)
          .eq('customer_id', targetCustId)
          .maybeSingle()
        setStoreCreditBalance(Math.max(0, Number(data?.balance || 0)))
      } catch {
        setStoreCreditBalance(0)
      }
    },
    []
  )

  useEffect(() => {
    if (isOpen && orderId) {
      void fetchPayments(orderId)
      void fetchOtherUnpaidOrders(effectiveBusinessId, currentOrder?.customer_id, orderId)
      void fetchStoreCreditBalance(
        effectiveBusinessId,
        currentOrder?.customer_id,
        currentOrder?.customer?.name || currentOrder?.customer_name
      )
      // Check loyalty points ledger (non-blocking)
      const targetCustomerId = currentOrder?.customer_id
      const targetOrderId = orderId
      if (isUuid(targetCustomerId) && isUuid(targetOrderId)) {
        async function fetchOrderLoyalty() {
          try {
            const { data } = await supabase
              .from('loyalty_point_ledger')
              .select('points, balance_after')
              .eq('order_id', targetOrderId)
              .eq('type', 'earned')
              .maybeSingle()

            if (data) {
              setOrderLoyaltyInfo({
                tierName: 'Member',
                tierBadge: '🎖️',
                pointsEarned: data.points,
                currentBalance: data.balance_after
              })
            } else {
              setOrderLoyaltyInfo(null)
            }
          } catch {
            setOrderLoyaltyInfo(null)
          }
        }
        fetchOrderLoyalty()
      } else {
        setOrderLoyaltyInfo(null)
      }
    } else {
      setPayments([])
      setOtherUnpaidOrders([])
      setOrderLoyaltyInfo(null)
      setStoreCreditBalance(0)
    }
  }, [
    isOpen,
    orderId,
    effectiveBusinessId,
    currentOrder?.customer_id,
    currentOrder?.customer?.name,
    currentOrder?.customer_name,
    fetchPayments,
    fetchOtherUnpaidOrders,
    fetchStoreCreditBalance
  ])

  // Set of voided payment IDs to identify cancelled lines
  const voidedPaymentIds = useMemo(() => {
    return new Set(
      payments
        .filter((p) => p.payment_kind === 'void' && p.voided_payment_id)
        .map((p) => p.voided_payment_id as string)
    )
  }, [payments])

  // Robust parsing for items_json (can be array, JSON string, or null)
  const parsedItems = useMemo(() => {
    if (!currentOrder?.items_json) return []
    if (Array.isArray(currentOrder.items_json)) return currentOrder.items_json
    if (typeof currentOrder.items_json === 'string') {
      try {
        const parsed = JSON.parse(currentOrder.items_json)
        return Array.isArray(parsed) ? parsed : []
      } catch {
        return []
      }
    }
    return []
  }, [currentOrder?.items_json])

  // Robust parsing for customer (can be object, array, or null)
  const customerInfo = useMemo(() => {
    if (!currentOrder?.customer) {
      return { name: 'Pelanggan Walk-in', phone: null }
    }
    if (Array.isArray(currentOrder.customer)) {
      const first = currentOrder.customer[0]
      return {
        name: first?.name || 'Pelanggan Walk-in',
        phone: first?.phone && first.phone !== '0' ? first.phone : null
      }
    }
    return {
      name: currentOrder.customer.name || 'Pelanggan Walk-in',
      phone: currentOrder.customer.phone && currentOrder.customer.phone !== '0' ? currentOrder.customer.phone : null
    }
  }, [currentOrder?.customer])

  // ─── COMPUTED FINANCIAL VALUES ──────────────────────────────────────────────
  const formatIDR = (val: number) => {
    return new Intl.NumberFormat('id-ID', {
      style: 'currency',
      currency: 'IDR',
      maximumFractionDigits: 0
    }).format(val || 0)
  }

  const isCompleted = currentOrder?.status === 'completed'
  const isCancelled = currentOrder?.status === 'cancelled'

  const grandTotal = Number(currentOrder?.grand_total || 0)
  const amountPaid = Number(currentOrder?.amount_paid ?? (isCompleted ? grandTotal : 0))
  const isFullReturned = currentOrder?.return_status === 'full' && grandTotal <= 0.01
  const outstanding = Math.max(0, grandTotal - amountPaid)
  const isPaid = isCompleted && !isFullReturned && outstanding <= 0.01
  const isPartial = isCompleted && !isFullReturned && outstanding > 0.01 && amountPaid > 0

  const raw = currentOrder?.raw_source_data || {}
  const cashReceivedFallback = Number(raw.cash_received || 0)
  const changeAmountFallback = Number(raw.change_amount || 0)
  const numberAudit = useMemo(() => extractPosOrderNumberAudit(currentOrder), [currentOrder])

  const buildCurrentReceipt = useCallback(
    (
      mode: 'settlement' | 'full',
      overrideOrder?: any,
      overridePayments?: PaymentRecord[],
      overrideOtherDebts?: CustomerOtherDebtItem[]
    ): ReceiptData | null => {
      const targetOrd = overrideOrder || currentOrder
      if (!targetOrd) return null
      const ordOutstanding = Math.max(
        0,
        Number(targetOrd.grand_total || 0) -
          Number(targetOrd.amount_paid ?? (targetOrd.status === 'completed' ? targetOrd.grand_total : 0))
      )
      const isSettled = targetOrd.payment_status === 'paid' || ordOutstanding <= 0.01
      return buildReceiptDataFromOrder(targetOrd, {
        businessName,
        cashierName,
        timezone,
        payments: overridePayments ?? payments,
        loyaltyInfo: orderLoyaltyInfo || undefined,
        otherUnpaidOrders: overrideOtherDebts ?? otherUnpaidOrders,
        receiptTitle:
          mode === 'settlement'
            ? isSettled
              ? 'BUKTI PELUNASAN PIUTANG'
              : 'BUKTI PEMBAYARAN CICILAN'
            : undefined,
        hideItemsSection: mode === 'settlement'
      })
    },
    [currentOrder, businessName, cashierName, timezone, payments, orderLoyaltyInfo, otherUnpaidOrders]
  )

  // ─── HANDLER: PRINT RECEIPT ─────────────────────────────────────────────────
  const handleOpenReceipt = () => {
    if (!currentOrder) return
    const rData = buildCurrentReceipt('full')
    if (!rData) return

    setReceiptMode('full')
    setShowReceiptModeToggle(payments.length > 0)
    setReceiptData(rData)
    setIsReceiptPreviewOpen(true)
  }

  // ─── HANDLER: PRINT KITCHEN CHIT ─────────────────────────────────────────────
  const handleOpenKitchenTicket = () => {
    if (!currentOrder) return

    let rawItems: any[] = []
    if (Array.isArray(currentOrder.items)) rawItems = currentOrder.items
    else if (Array.isArray(currentOrder.items_json)) rawItems = currentOrder.items_json
    else if (Array.isArray(currentOrder.line_items)) rawItems = currentOrder.line_items

    const kSettings = getStoredKitchenSettings()
    const tickets = buildKitchenTicketsFromItems(
      rawItems,
      {
        orderNumber: currentOrder.order_number,
        customerName: currentOrder.customer?.name || currentOrder.customer_name || 'Pelanggan',
        orderNote: currentOrder.order_note || currentOrder.customer_note || currentOrder.notes,
        queueNumber: currentOrder.queue_number,
        createdAt: currentOrder.created_at
      },
      {
        businessName,
        settings: kSettings,
        cashierName,
        isReprint: true,
        ticketKind: 'NEW'
      }
    )

    if (tickets.length === 0) {
      alert('Tidak ada item menu untuk dicetak ke dapur.')
      return
    }

    setKitchenTickets(tickets)
    setIsKitchenModalOpen(true)
  }

  // ─── HANDLER: REFUND / VOID ORDER ───────────────────────────────────────────
  const handleRefund = async () => {
    if (!currentOrder) return
    const hasPaidAmount = amountPaid > 0.01
    const confirmed = window.confirm(
      hasPaidAmount
        ? `Apakah Anda yakin ingin membatalkan & refund pesanan #${currentOrder.order_number}?\n\n• Stok barang akan dikembalikan ke gudang.\n• Jurnal akuntansi pembalikan akan dibuat otomatis.\n• Pembayaran tunai/bank akan disesuaikan di laci kasir.`
        : `Apakah Anda yakin ingin membatalkan (Void) pesanan #${currentOrder.order_number}?\n\n• Status pesanan akan diubah menjadi Dibatalkan.\n• Stok barang akan dikembalikan ke gudang.\n• Jurnal akuntansi pembalikan akan dibuat otomatis.`
    )
    if (!confirmed) return

    setProcessingRefund(true)
    setRefundError(null)

    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' }
      if (effectiveBusinessId) headers['x-business-id'] = effectiveBusinessId
      const res = await fetch('/api/pos/refund', {
        method: 'POST',
        headers,
        body: JSON.stringify({ order_id: currentOrder.id, business_id: effectiveBusinessId || undefined })
      })

      const data = await res.json()
      if (!res.ok) {
        throw new Error(data.error || 'Gagal memproses pembatalan pesanan')
      }

      alert(
        hasPaidAmount
          ? `Pesanan #${currentOrder.order_number} berhasil dibatalkan dan direfund!`
          : `Pesanan #${currentOrder.order_number} berhasil dibatalkan (Void)!`
      )
      if (onRefundSuccess) {
        onRefundSuccess({
          id: currentOrder.id,
          status: 'cancelled',
          amount_paid: 0,
          payment_status: 'unpaid'
        })
      }
      onClose()
    } catch (err: any) {
      console.error('Refund order error:', err)
      setRefundError(err.message || 'Terjadi kesalahan saat memproses pembatalan.')
    } finally {
      setProcessingRefund(false)
    }
  }

  // ─── HANDLER: PAY REMAINING BALANCE ─────────────────────────────────────────
  const handleConfirmPayRemaining = async (paymentResult: PaymentResult) => {
    if (!currentOrder) return
    try {
      let updatedOrder = { ...currentOrder }
      for (const item of paymentResult.payments) {
        const headers: Record<string, string> = { 'Content-Type': 'application/json' }
        if (effectiveBusinessId) headers['x-business-id'] = effectiveBusinessId
        const res = await fetch('/api/pos/order/pay', {
          method: 'POST',
          headers,
          body: JSON.stringify({
            order_id: currentOrder.id,
            business_id: effectiveBusinessId || undefined,
            amount: item.amount,
            payment_method: item.method,
            payment_method_account_id: item.payment_method_account_id || item.account_id || null,
            cash_received: item.cash_received || item.amount,
            change_amount: item.change_amount || 0,
            reference_number: item.reference_number || null,
            notes: item.notes || `Pelunasan #${currentOrder.order_number}`
          })
        })

        const data = await res.json()
        if (!res.ok) {
          throw new Error(data.error || 'Gagal memproses pembayaran')
        }

        updatedOrder = {
          ...updatedOrder,
          amount_paid: data.amount_paid,
          payment_status: data.payment_status
        }
        setCurrentOrder(updatedOrder)
      }

      setIsPayModalOpen(false)

      const [freshPayments, freshOtherDebts] = await Promise.all([
        currentOrder?.id ? fetchPayments(currentOrder.id) : Promise.resolve([]),
        fetchOtherUnpaidOrders(effectiveBusinessId, currentOrder?.customer_id, currentOrder?.id)
      ])

      const fallbackNewPayments: PaymentRecord[] = paymentResult.payments.map((item, idx) => ({
        id: `settled-${Date.now()}-${idx}`,
        date: new Date().toISOString(),
        amount: Number(item.amount || 0),
        payment_method: String(item.method || 'cash').toLowerCase(),
        payment_method_account_id: item.payment_method_account_id || item.account_id || null,
        payment_kind: 'payment',
        cash_received: Number(item.cash_received || item.amount || 0),
        change_amount: Number(item.change_amount || 0),
        reference_number: item.reference_number || null,
        notes: item.notes || null,
        created_at: new Date().toISOString(),
        account: item.account_name ? { name: item.account_name } : null
      }))
      const effectiveFreshPayments =
        freshPayments.length > 0 ? freshPayments : [...payments, ...fallbackNewPayments]

      const settlementReceipt = buildCurrentReceipt('settlement', updatedOrder, effectiveFreshPayments, freshOtherDebts)
      if (settlementReceipt) {
        setReceiptMode('settlement')
        setShowReceiptModeToggle(true)
        setReceiptData(settlementReceipt)
        setIsReceiptPreviewOpen(true)
      }

      if (onOrderUpdated) {
        onOrderUpdated({
          id: updatedOrder.id,
          amount_paid: updatedOrder.amount_paid,
          payment_status: updatedOrder.payment_status
        })
      }
    } catch (err: any) {
      console.error('Pay remaining error:', err)
      alert(`⚠️ Gagal mencatat pembayaran: ${err.message}`)
    }
  }

  // ─── HANDLER: VOID INDIVIDUAL PAYMENT LINE ──────────────────────────────────
  const handleVoidPayment = async (paymentItem: PaymentRecord) => {
    const reason = window.prompt(
      `Batalkan (VOID) Pembayaran ini sebesar ${formatIDR(paymentItem.amount)}?\n\nMasukkan alasan pembatalan:`,
      'Salah input tender'
    )
    if (reason === null) return

    setProcessingVoidId(paymentItem.id)
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' }
      if (effectiveBusinessId) headers['x-business-id'] = effectiveBusinessId
      const res = await fetch('/api/pos/order/payment-void', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          payment_id: paymentItem.id,
          business_id: effectiveBusinessId || undefined,
          void_reason: reason.trim() || 'Pembatalan Kasir'
        })
      })

      const data = await res.json()
      if (!res.ok) {
        throw new Error(data.error || 'Gagal membatalkan pembayaran (void)')
      }

      alert(data.message || 'Pembayaran berhasil dibatalkan (void)!')

      setCurrentOrder((prev: any) => ({
        ...prev,
        amount_paid: data.amount_paid,
        payment_status: data.payment_status
      }))

      if (currentOrder?.id) {
        await Promise.all([
          fetchPayments(currentOrder.id),
          fetchStoreCreditBalance(
            effectiveBusinessId,
            currentOrder?.customer_id,
            currentOrder?.customer?.name || currentOrder?.customer_name
          )
        ])
      }

      if (onOrderUpdated) {
        onOrderUpdated({
          id: currentOrder.id,
          amount_paid: data.amount_paid,
          payment_status: data.payment_status
        })
      }
    } catch (err: any) {
      console.error('Void error:', err)
      alert('⚠️ Gagal membatalkan pembayaran: ' + err.message)
    } finally {
      setProcessingVoidId(null)
    }
  }

  // ─── HANDLER: REDEEM CUSTOMER STORE CREDIT (1-CLICK AR OFFSET) ─────────────
  const handleRedeemStoreCredit = async () => {
    if (!currentOrder || !isUuid(currentOrder.id) || storeCreditBalance <= 0 || outstanding <= 0.01) return
    const applyAmt = Math.min(storeCreditBalance, outstanding)
    setRedeemingStoreCredit(true)
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' }
      if (effectiveBusinessId) headers['x-business-id'] = effectiveBusinessId

      const res = await fetch('/api/pos/order/pay', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          business_id: effectiveBusinessId || undefined,
          order_id: currentOrder.id,
          amount: applyAmt,
          payment_method: 'store_credit',
          notes: `Potong Tagihan #${currentOrder.order_number} dari Saldo Kredit Pelanggan`
        })
      })
      const data = await res.json().catch(() => null)
      if (!res.ok) {
        throw new Error(data?.error || 'Gagal menggunakan Saldo Kredit Pelanggan.')
      }

      const updatedOrder = {
        ...currentOrder,
        amount_paid: data.amount_paid,
        payment_status: data.payment_status
      }
      setCurrentOrder(updatedOrder)
      setStoreCreditBalance((prev) => Math.max(0, prev - applyAmt))

      await Promise.all([
        fetchPayments(currentOrder.id),
        fetchOtherUnpaidOrders(effectiveBusinessId, currentOrder?.customer_id, currentOrder.id)
      ])

      if (onOrderUpdated) {
        onOrderUpdated({
          id: updatedOrder.id,
          amount_paid: updatedOrder.amount_paid,
          payment_status: updatedOrder.payment_status
        })
      }
    } catch (err: any) {
      alert('⚠️ ' + (err.message || 'Gagal memotong tagihan dengan Saldo Kredit.'))
    } finally {
      setRedeemingStoreCredit(false)
    }
  }

  const renderPaymentMethodLabel = (method: string) => {
    const lower = String(method).toLowerCase()
    if (lower === 'store_credit' || lower.includes('saldo kredit')) {
      return '🪙 Saldo Kredit Pelanggan'
    }
    switch (lower) {
      case 'cash':
        return '💵 Tunai (Cash)'
      case 'bank':
        return '🏦 Transfer Bank'
      case 'qris':
        return '📱 QRIS / E-Wallet'
      case 'card':
        return '💳 Kartu Debit / Kredit'
      default:
        return String(method).toUpperCase()
    }
  }

  return (
    <>
      {/* ─── STANDAR SHAPEUP CRM: FullScreenModal ───────────────────────────── */}
      <FullScreenModal
        isOpen={isOpen && Boolean(currentOrder)}
        onClose={onClose}
        title={
          <div className="flex items-center gap-2 flex-wrap">
            <span>Nota #{currentOrder?.order_number || ''}</span>
            {numberAudit.isReplaced && numberAudit.replacedFromNumber && (
              <span className="text-[10px] font-black px-2.5 py-0.5 rounded-full bg-amber-100 text-amber-900 border border-amber-300 font-mono">
                🔄 Diganti dari #{numberAudit.replacedFromNumber}
              </span>
            )}
            {!numberAudit.isReplaced && numberAudit.isOfflineFallback && (
              <span className="text-[10px] font-black uppercase px-2.5 py-0.5 rounded-full bg-amber-100 text-amber-900 border border-amber-300">
                ⚡ {numberAudit.reasonLabel || 'Nota Offline'}
              </span>
            )}
            {isCancelled || isFullReturned ? (
              <span className="text-[10px] font-black uppercase px-2.5 py-0.5 rounded-full bg-rose-100 text-rose-800 border border-rose-200">
                {currentOrder?.return_status === 'full' ? 'Diretur Penuh' : 'Dibatalkan / Direfund'}
              </span>
            ) : isPaid ? (
              <span className="text-[10px] font-black uppercase px-2.5 py-0.5 rounded-full bg-emerald-100 text-emerald-800 border border-emerald-200">
                Lunas
              </span>
            ) : isPartial ? (
              <span className="text-[10px] font-black uppercase px-2.5 py-0.5 rounded-full bg-rose-50 text-rose-700 border border-rose-200 flex items-center gap-1">
                <span className="w-1.5 h-1.5 rounded-full bg-rose-500" />
                Cicilan / DP
              </span>
            ) : (
              <span className="text-[10px] font-black uppercase px-2.5 py-0.5 rounded-full bg-rose-100 text-rose-800 border border-rose-200">
                Belum Dibayar
              </span>
            )}
          </div>
        }
        description={currentOrder?.created_at ? `Waktu Transaksi: ${formatDisplayDate(currentOrder.created_at, 'datetime', timezone)}` : undefined}
        desktopSize="lg"
        footer={
          <div className="flex items-center justify-between w-full flex-wrap gap-2">
            <div className="flex items-center gap-2 flex-wrap">
              {isCompleted && !isCancelled && currentOrder?.return_status !== 'full' && (
                <>
                  <button
                    type="button"
                    onClick={() => setIsReturnModalOpen(true)}
                    className="px-3.5 py-2 bg-indigo-50 hover:bg-indigo-100 text-indigo-700 font-bold rounded-xl text-xs border border-indigo-200 transition flex items-center gap-1.5 shadow-2xs cursor-pointer"
                    title="Retur pengembalian dana atau tukar barang untuk pesanan ini"
                  >
                    <span>↩️ Retur / Tukar Barang</span>
                  </button>
                  <button
                    type="button"
                    disabled={processingRefund}
                    onClick={handleRefund}
                    className="px-3.5 py-2 bg-rose-50 hover:bg-rose-100 text-rose-700 font-bold rounded-xl text-xs border border-rose-200 transition flex items-center gap-1.5 shadow-2xs disabled:opacity-50 cursor-pointer"
                    title={amountPaid > 0.01 ? 'Batalkan & refund seluruh pesanan ini' : 'Batalkan (Void) seluruh pesanan ini'}
                  >
                    <span>🚫</span>
                    <span>
                      {processingRefund
                        ? 'Memproses...'
                        : amountPaid > 0.01
                        ? 'Batalkan & Refund'
                        : 'Batalkan (Void)'}
                    </span>
                  </button>
                </>
              )}
            </div>

            <div className="flex items-center gap-2">
              {posMode.enableProductionTickets && (
                <button
                  type="button"
                  onClick={handleOpenKitchenTicket}
                  className="px-3.5 py-2 bg-amber-50 hover:bg-amber-100 text-amber-900 font-bold rounded-xl text-xs border border-amber-200 transition flex items-center gap-1.5 cursor-pointer"
                  title="Cetak ulang nota dapur untuk pesanan ini"
                >
                  <span>🍳 Nota Dapur</span>
                </button>
              )}
              <button
                type="button"
                onClick={handleOpenReceipt}
                className="px-4 py-2 bg-indigo-50 hover:bg-indigo-100 text-indigo-700 font-bold rounded-xl text-xs border border-indigo-200 transition flex items-center gap-1.5 cursor-pointer"
                title="Cetak ulang struk nota ini ke printer thermal"
              >
                <span>🖨️ Cetak Struk</span>
              </button>
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2 border border-slate-300 bg-white hover:bg-slate-100 text-slate-700 font-extrabold rounded-xl text-xs transition"
              >
                Tutup
              </button>
            </div>
          </div>
        }
      >
        {currentOrder ? (
          <div className="space-y-5 text-xs">
            {refundError && (
              <div className="p-3 bg-rose-50 text-rose-700 border border-rose-200 rounded-xl font-medium">
                ⚠️ {refundError}
              </div>
            )}

            {/* Banner Audit Pergantian Nomor Nota (Opsi A: Dual-Identifier Offline/Slow Network Audit) */}
            {(numberAudit.isReplaced || numberAudit.isOfflineFallback) && (
              <div className="p-3.5 bg-amber-50/90 border border-amber-200 rounded-2xl space-y-2">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div className="flex items-center gap-2">
                    <span className="text-sm leading-none">🔄</span>
                    <span className="text-[11px] font-black uppercase tracking-wider text-amber-950">
                      Keterangan Rekonsiliasi Nomor Nota ({numberAudit.reasonLabel || 'Offline / Jaringan Lambat'})
                    </span>
                  </div>
                  <span className="px-2 py-0.5 rounded-md bg-amber-200/80 text-amber-950 font-black text-[10px] uppercase">
                    Tersinkronisasi ke Buku Besar
                  </span>
                </div>

                {numberAudit.isReplaced && numberAudit.replacedFromNumber ? (
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-1">
                    <div className="p-2.5 rounded-xl bg-white border border-amber-200/80">
                      <span className="text-[10px] font-bold text-slate-400 uppercase block">
                        Nomor Struk Awal (Sebelum Diganti)
                      </span>
                      <span className="font-mono font-black text-amber-900 text-xs sm:text-sm block mt-0.5">
                        #{numberAudit.replacedFromNumber}
                      </span>
                      <span className="text-[10px] text-slate-500 block mt-0.5">
                        Tercetak di kertas struk saat jaringan lambat / offline
                      </span>
                    </div>

                    <div className="p-2.5 rounded-xl bg-white border border-emerald-200/90">
                      <span className="text-[10px] font-bold text-slate-400 uppercase block">
                        Nomor Nota Resmi (Buku Besar DB)
                      </span>
                      <span className="font-mono font-black text-emerald-800 text-xs sm:text-sm block mt-0.5">
                        #{numberAudit.authoritativeNumber}
                      </span>
                      <span className="text-[10px] text-slate-500 block mt-0.5">
                        Nomor urut akuntansi setelah sinkronisasi server
                      </span>
                    </div>
                  </div>
                ) : (
                  <p className="text-xs text-amber-900 font-medium">
                    Transaksi ini diproses menggunakan penomoran partisi perangkat saat kasir dalam kondisi mode offline / jaringan lambat.
                  </p>
                )}

                {(numberAudit.offlineCreatedAt || numberAudit.reconciledAt) && (
                  <div className="flex items-center gap-3 flex-wrap text-[10px] text-amber-800/90 font-medium pt-0.5">
                    {numberAudit.offlineCreatedAt && (
                      <span>
                        ⏱️ Waktu Kasir: <strong>{formatDisplayDate(numberAudit.offlineCreatedAt, 'datetime', timezone)}</strong>
                      </span>
                    )}
                    {numberAudit.reconciledAt && (
                      <span>
                        • ☁️ Waktu Sinkronisasi DB: <strong>{formatDisplayDate(numberAudit.reconciledAt, 'datetime', timezone)}</strong>
                      </span>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* Banner Status Sisa Tagihan */}
            {isCompleted && !isCancelled && !isFullReturned && outstanding > 0.01 && (
              <div className="p-4 bg-slate-900 text-white rounded-2xl flex flex-col sm:flex-row sm:items-center justify-between gap-3 shadow-md border border-slate-800">
                <div className="space-y-1">
                  <div className="flex items-center gap-2 flex-wrap">
                    <span className="px-2.5 py-0.5 rounded-md bg-rose-500/20 text-rose-300 border border-rose-500/30 font-black text-[10px] uppercase tracking-wider flex items-center gap-1.5">
                      <span className="w-1.5 h-1.5 rounded-full bg-rose-400 animate-ping" />
                      Tagihan Belum Lunas
                    </span>
                    <span className="text-white font-black font-mono text-sm">
                      Sisa: {formatIDR(outstanding)}
                    </span>
                  </div>
                  <p className="text-slate-400 text-xs">
                    Total Belanja <strong className="text-slate-200 font-mono">{formatIDR(grandTotal)}</strong>, baru diterima <strong className="text-slate-200 font-mono">{formatIDR(amountPaid)}</strong>.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setIsPayModalOpen(true)}
                  className="px-4 py-2.5 bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-black rounded-xl text-xs transition shadow-md flex items-center justify-center gap-2 active:scale-95 self-start sm:self-auto shrink-0 cursor-pointer"
                  title="Buka popup pelunasan sisa tagihan kasir"
                >
                  <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <rect x="2" y="5" width="20" height="14" rx="2" strokeWidth="2.5"/>
                    <line x1="2" y1="10" x2="22" y2="10" strokeWidth="2.5"/>
                  </svg>
                  <span>Bayar Sisa Tagihan</span>
                </button>
              </div>
            )}

            {/* Banner Saldo Kredit Pelanggan Tersedia (Odoo ERP 1-Click AR Offset) */}
            {isCompleted && !isCancelled && !isFullReturned && outstanding > 0.01 && storeCreditBalance > 0.01 && isUuid(currentOrder?.id) && (
              <div className="p-4 bg-emerald-50 border border-emerald-200 rounded-2xl flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="space-y-0.5">
                  <div className="text-xs font-extrabold text-emerald-950 flex items-center gap-1.5">
                    <span>🪙 Saldo Kredit Pelanggan Tersedia:</span>
                    <span className="font-mono">{formatIDR(storeCreditBalance)}</span>
                  </div>
                  <p className="text-[11px] text-emerald-800 leading-snug">
                    <strong>{customerInfo.name}</strong> memiliki deposit kredit retur yang dapat langsung memotong sisa tagihan nota ini sebesar{' '}
                    <strong className="font-mono">{formatIDR(Math.min(storeCreditBalance, outstanding))}</strong>.
                  </p>
                </div>
                <button
                  type="button"
                  disabled={redeemingStoreCredit}
                  onClick={handleRedeemStoreCredit}
                  className="px-4 py-2.5 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white font-black rounded-xl text-xs transition shadow-xs shrink-0 cursor-pointer"
                >
                  {redeemingStoreCredit ? 'Memproses...' : '⚡ Gunakan Saldo Kredit (Potong Tagihan Ini)'}
                </button>
              </div>
            )}

            {/* Info Customer & Kasir */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 p-3.5 bg-slate-50 rounded-2xl border border-slate-200/80">
              <div>
                <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wide block">
                  Informasi Pelanggan
                </span>
                <p className="font-extrabold text-slate-900 text-sm mt-0.5">
                  👤 {customerInfo.name}
                </p>
                {customerInfo.phone && (
                  <p className="text-slate-500 font-mono text-[11px] mt-0.5">
                    📞 {customerInfo.phone}
                  </p>
                )}
              </div>

              <div>
                <span className="text-[10px] font-bold text-slate-400 uppercase tracking-wide block">
                  Metode & Status Bayar
                </span>
                <div className="flex items-center gap-2 mt-0.5">
                  <span className="font-black text-indigo-700 text-sm uppercase">
                    {renderPaymentMethodLabel(currentOrder.payment_method || 'Tunai')}
                  </span>
                  <span className="text-[10px] text-slate-400 font-medium">({cashierName})</span>
                </div>
                <div className="mt-1 flex items-center gap-1.5 text-[11px]">
                  <span className="text-slate-500">
                    Diterima: <strong className="text-slate-800">{formatIDR(amountPaid)}</strong>
                  </span>
                  <span className="text-slate-300">•</span>
                  <span className={isCancelled || isFullReturned ? 'text-rose-600 font-bold' : outstanding > 0 ? 'text-rose-600 font-bold' : 'text-emerald-600 font-bold'}>
                    {isCancelled || isFullReturned
                      ? currentOrder?.return_status === 'full'
                        ? 'Diretur Penuh'
                        : 'Dibatalkan'
                      : outstanding > 0
                      ? `Sisa: ${formatIDR(outstanding)}`
                      : 'Lunas'}
                  </span>
                  {currentOrder?.return_status === 'partial' && (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-amber-100 text-amber-800 font-bold text-[10px] ml-1">
                      <span>↩️</span>
                      <span>Sebagian Diretur</span>
                    </span>
                  )}
                  {currentOrder?.return_status === 'full' && (
                    <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-rose-100 text-rose-800 font-bold text-[10px] ml-1">
                      <span>↩️</span>
                      <span>Semua Diretur</span>
                    </span>
                  )}
                </div>
              </div>
            </div>

            {/* Catatan Pesanan Khusus (Jika Ada) */}
            {Boolean(currentOrder?.raw_source_data?.notes || currentOrder?.raw_source_data?.customer_note || currentOrder?.notes) && (
              <div className="p-3.5 bg-amber-50/80 border border-amber-200/90 rounded-2xl flex items-start gap-2.5">
                <span className="text-base leading-none mt-0.5">📝</span>
                <div className="flex-1 min-w-0">
                  <span className="text-[10px] font-extrabold text-amber-900 uppercase tracking-wider block">
                    Catatan Pesanan
                  </span>
                  <p className="text-xs text-amber-950 font-medium mt-0.5 whitespace-pre-line leading-relaxed">
                    {currentOrder?.raw_source_data?.notes || currentOrder?.raw_source_data?.customer_note || currentOrder?.notes}
                  </p>
                </div>
              </div>
            )}

            {/* Daftar Produk / Items Table */}
            <div className="border border-slate-200 rounded-2xl overflow-hidden bg-white shadow-2xs">
              <div className="px-4 py-3 bg-slate-50 border-b border-slate-200 flex justify-between items-center">
                <span className="font-bold text-slate-800 uppercase tracking-wider text-[11px]">
                  Daftar Produk ({parsedItems.length} Item)
                </span>
                <span className="text-[11px] text-slate-400 font-semibold">
                  Qty: {currentOrder.total_qty || parsedItems.reduce((acc: number, it: any) => acc + Number(it.quantity || it.qty || 1), 0)}
                </span>
              </div>

              {parsedItems.length === 0 ? (
                <div className="p-6 text-center text-slate-400 text-xs">
                  Tidak ada rincian item produk pada pesanan ini.
                </div>
              ) : (
                <div className="divide-y divide-slate-100 max-h-56 overflow-y-auto">
                  {parsedItems.map((item: any, idx: number) => {
                    const itemPrice = Number(item.price || 0)
                    const itemQty = Number(item.quantity || item.qty || 1)
                    const itemSub = Number(item.subtotal || item.total || itemPrice * itemQty)
                    const itemDiscount = Number(item.discount || 0)

                    return (
                      <div key={idx} className="p-3.5 flex justify-between items-start hover:bg-slate-50/50 transition">
                        <div className="space-y-0.5">
                          <h5 className="font-bold text-slate-900 text-xs">
                            {item.name || item.product_name || 'Item'}
                          </h5>
                          {item.variant_name && (
                            <span className="text-[10px] text-indigo-600 font-semibold block">
                              • Varian: {item.variant_name}
                            </span>
                          )}
                          {item.modifiers && Array.isArray(item.modifiers) && item.modifiers.length > 0 && (
                            <span className="text-[10px] text-slate-500 block">
                              • {item.modifiers.map((m: any) => typeof m === 'string' ? m : `${m.group || 'Opsi'}: ${m.name || ''}`).join(', ')}
                            </span>
                          )}
                          {item.note && (
                            <span className="text-[10px] text-slate-500 italic block">
                              • &ldquo;{item.note}&rdquo;
                            </span>
                          )}
                          <span className="text-[11px] text-slate-500 block font-mono">
                            {itemQty} × {formatIDR(itemPrice)}
                          </span>
                        </div>

                        <div className="text-right">
                          {itemDiscount > 0 && (
                            <span className="text-[10px] text-slate-400 line-through block">
                              {formatIDR(itemPrice * itemQty)}
                            </span>
                          )}
                          <span className={`font-black text-xs tabular-nums ${itemDiscount > 0 ? 'text-rose-600' : 'text-slate-900'}`}>
                            {formatIDR(itemSub)}
                          </span>
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>

            {/* Riwayat Pembayaran (Payment Ledger) */}
            <div className="border border-slate-200 rounded-2xl overflow-hidden bg-white shadow-2xs">
              <div className="px-4 py-3 bg-slate-50 border-b border-slate-200 flex justify-between items-center">
                <div className="flex items-center gap-2">
                  <span className="text-sm">💳</span>
                  <span className="font-bold text-slate-800 uppercase tracking-wider text-[11px]">
                    Riwayat Pembayaran (Payment Ledger)
                  </span>
                </div>
                <span className="text-[11px] font-semibold text-slate-500">
                  {payments.length} Baris Transaksi
                </span>
              </div>

              {loadingPayments ? (
                <div className="p-6 text-center text-slate-400 font-medium text-xs">
                  Memuat riwayat pembayaran...
                </div>
              ) : paymentError ? (
                <div className="p-4 text-center text-rose-600 text-xs font-semibold">
                  ⚠️ {paymentError}
                </div>
              ) : payments.length === 0 ? (
                <div className="p-5 text-center text-slate-400 italic text-xs">
                  Tidak ada catatan multi-tender spesifik (Tender default: {currentOrder.payment_method || 'Tunai'}).
                </div>
              ) : (
                <div className="divide-y divide-slate-100 max-h-56 overflow-y-auto">
                  {payments.map((p) => {
                    const isVoidRecord = p.payment_kind === 'void'
                    const isRefundRecord = p.payment_kind === 'refund'
                    const isVoidedOriginal = voidedPaymentIds.has(p.id)
                    const isRegularPayment = p.payment_kind === 'payment' && !isVoidedOriginal

                    return (
                      <div
                        key={p.id}
                        className={`p-3.5 flex justify-between items-center transition ${
                          isVoidedOriginal
                            ? 'bg-slate-50/70 opacity-60'
                            : isVoidRecord
                            ? 'bg-rose-50/40'
                            : isRefundRecord
                            ? 'bg-rose-50/30'
                            : 'hover:bg-slate-50/60'
                        }`}
                      >
                        <div className="space-y-0.5">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="font-bold text-slate-900 text-xs">
                              {p.account?.name || renderPaymentMethodLabel(p.payment_method)}
                            </span>

                            {isVoidRecord && (
                              <span className="px-2 py-0.5 rounded-full bg-rose-100 text-rose-800 font-extrabold text-[9px] uppercase border border-rose-200">
                                Void (Pembalik)
                              </span>
                            )}
                            {isRefundRecord && (
                              <span className="px-2 py-0.5 rounded-full bg-rose-100 text-rose-800 font-extrabold text-[9px] uppercase border border-rose-200">
                                Refund (Pengembalian)
                              </span>
                            )}
                            {isVoidedOriginal && (
                              <span className="px-2 py-0.5 rounded-full bg-slate-200 text-slate-700 font-extrabold text-[9px] uppercase">
                                Dibatalkan (Voided)
                              </span>
                            )}
                            {isRegularPayment && (
                              <span className="px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 font-extrabold text-[9px] uppercase">
                                Diterima
                              </span>
                            )}
                          </div>

                          <div className="text-[11px] text-slate-500 flex items-center gap-2 flex-wrap">
                            <span>{formatDisplayDate(p.created_at, 'datetime', timezone)}</span>
                            {p.reference_number && (
                              <span className="font-mono text-slate-600 bg-slate-100 px-1 rounded">
                                Ref: {p.reference_number}
                              </span>
                            )}
                            {p.notes && <span className="italic text-slate-600">• &ldquo;{p.notes}&rdquo;</span>}
                          </div>

                          {p.payment_method === 'cash' && Number(p.cash_received || 0) > Number(p.amount) && (
                            <div className="text-[10px] text-slate-400">
                              Tunai diterima: {formatIDR(Number(p.cash_received))} | Kembalian: {formatIDR(Number(p.change_amount))}
                            </div>
                          )}
                        </div>

                        <div className="flex items-center gap-3">
                          <div className="text-right">
                            <span
                              className={`font-black text-xs block tabular-nums ${
                                isVoidedOriginal
                                  ? 'line-through text-slate-400'
                                  : isVoidRecord || isRefundRecord
                                  ? 'text-rose-600'
                                  : 'text-emerald-700'
                              }`}
                            >
                              {isVoidRecord || isRefundRecord ? '-' : '+'}
                              {formatIDR(Number(p.amount))}
                            </span>
                          </div>

                          {isRegularPayment && !isCancelled && !p.id.startsWith('raw-') && (
                            <button
                              type="button"
                              disabled={processingVoidId === p.id}
                              onClick={() => handleVoidPayment(p)}
                              title="Batalkan (Void) pembayaran ini"
                              className="px-2.5 py-1 bg-white hover:bg-rose-50 text-rose-600 border border-rose-200 hover:border-rose-300 rounded-lg text-[10px] font-bold transition disabled:opacity-50 shadow-2xs"
                            >
                              {processingVoidId === p.id ? '...' : 'Void'}
                            </button>
                          )}
                        </div>
                      </div>
                    )
                  })}
                </div>
              )}
            </div>

            {/* Rincian Total Finansial */}
            <div className="p-4 bg-slate-50 rounded-2xl border border-slate-200/80 space-y-2">
              <div className="flex justify-between text-slate-600">
                <span>Subtotal Penjualan</span>
                <span className="font-semibold text-slate-800 tabular-nums">
                  {formatIDR(Number(currentOrder.subtotal || currentOrder.grand_total))}
                </span>
              </div>
              {Number(currentOrder.discount_amount) > 0 && (
                <div className="flex justify-between text-rose-600 font-semibold">
                  <span>Total Diskon</span>
                  <span className="tabular-nums">-{formatIDR(Number(currentOrder.discount_amount))}</span>
                </div>
              )}
              <div className="flex justify-between items-center pt-2 border-t border-slate-200 text-sm font-black text-slate-900">
                <span>GRAND TOTAL</span>
                <span className="text-base font-black text-indigo-700 tabular-nums">
                  {formatIDR(Number(currentOrder.grand_total))}
                </span>
              </div>

              <div className="pt-2 border-t border-slate-200/80 text-[11px] space-y-1">
                <div className="flex justify-between text-slate-600">
                  <span>Total Sudah Diterima:</span>
                  <span className="font-bold text-emerald-700 tabular-nums">{formatIDR(amountPaid)}</span>
                </div>
                {outstanding > 0.01 && (
                  <div className="flex justify-between text-rose-600 font-extrabold">
                    <span>Sisa Tagihan Belum Dibayar:</span>
                    <span className="tabular-nums">{formatIDR(outstanding)}</span>
                  </div>
                )}
              </div>
            </div>
          </div>
        ) : (
          <div className="py-12 text-center text-slate-400">Memuat rincian pesanan...</div>
        )}
      </FullScreenModal>

      {/* Modal Preview Struk */}
      {isReceiptPreviewOpen && (
        <ReceiptPreviewModal
          isOpen={isReceiptPreviewOpen}
          onClose={() => setIsReceiptPreviewOpen(false)}
          receipt={receiptData}
          receiptModeToggle={
            showReceiptModeToggle
              ? {
                  activeMode: receiptMode,
                  onChangeMode: (nextMode) => {
                    setReceiptMode(nextMode)
                    const nextReceipt = buildCurrentReceipt(nextMode)
                    if (nextReceipt) setReceiptData(nextReceipt)
                  }
                }
              : undefined
          }
        />
      )}

      {/* Reusable Universal Payment Modal untuk Pelunasan Sisa Tagihan */}
      {isPayModalOpen && currentOrder && (
        <CashPaymentModal
          isOpen={isPayModalOpen}
          onClose={() => setIsPayModalOpen(false)}
          grandTotal={outstanding}
          cartItems={parsedItems.map((item: any, idx: number) => ({
            id: String(item.product_id || item.id || `item-${idx}`),
            name: item.name || item.product_name || 'Item',
            price: Number(item.price || 0),
            quantity: Number(item.quantity || item.qty || 1),
            variantName: item.variant_name || undefined
          }))}
          businessId={effectiveBusinessId}
          timezone={timezone}
          title={`Pelunasan Tagihan #${currentOrder.order_number}`}
          subtitle={`Sisa yang belum dibayar: ${formatIDR(outstanding)}`}
          customerName={customerInfo.name}
          customerPhone={customerInfo.phone || ''}
          defaultMode="full"
          onConfirmPayment={handleConfirmPayRemaining}
        />
      )}

      {/* Modal Retur & Tukar Barang (Unified POS Returns Engine) */}
      {isReturnModalOpen && currentOrder && (
        <POSReturnModal
          isOpen={isReturnModalOpen}
          onClose={() => setIsReturnModalOpen(false)}
          order={currentOrder}
          businessId={effectiveBusinessId}
          timezone={timezone}
          cashierName={cashierName}
          currentShiftId={currentShiftId}
          onSuccess={(res) => {
            setIsReturnModalOpen(false)
            if (onOrderUpdated) {
              onOrderUpdated({ id: currentOrder.id, _needsSingleRowRefresh: true })
              if (res?.appliedToOrder?.id) {
                onOrderUpdated({ id: res.appliedToOrder.id, _needsSingleRowRefresh: true })
              }
            }
            onClose()
          }}
        />
      )}

      {/* Modal Preview & Cetak Nota Dapur */}
      <KitchenTicketPreviewModal
        isOpen={isKitchenModalOpen}
        onClose={() => {
          setIsKitchenModalOpen(false)
          setKitchenTickets([])
        }}
        tickets={kitchenTickets}
      />
    </>
  )
}
