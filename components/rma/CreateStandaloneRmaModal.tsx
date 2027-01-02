'use client'

import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react'
import { FullScreenModal } from '@/components/ui/FullScreenModal'
import { CustomerSelectCombobox, type CustomerComboboxItem } from '@/components/CustomerSelectCombobox'
import { ProductSelectCombobox, type ProductComboboxItem } from '@/components/ProductSelectCombobox'
import { useUserContext } from '@/components/UserContext'
import { useModalBackHandler } from '@/hooks/useModalBackHandler'
import { supabase } from '@/lib/supabase'
import { formatLocalDateString } from '@/lib/localzone'
import { DEFAULT_TIMEZONE } from '@/lib/timeUtils'
import {
  invalidatePosCatalogCache,
  usePosCatalog,
  type PosCatalogItem
} from '@/lib/posCatalogStore'
import {
  buildStandaloneImpactPreview,
  isGuestCustomerName
} from '@/lib/rma/standaloneEngine'
import type { BusinessTaxRate, TaxMode } from '@/lib/taxEngine'
import {
  RMA_REASONS,
  STANDALONE_DISPOSITION_OPTIONS,
  type RmaRequestRecord,
  type StandaloneDisposition
} from '@/lib/rma/types'

interface LineItemDraft {
  uid: string
  productId: string | null
  variantId: string | null
  name: string
  variantName: string | null
  sku: string | null
  qty: number
  unitPrice: number
  catalogPrice: number | null
  unitCost: number
  overrideUnitCost: string
  trackStock: boolean
  disposition: StandaloneDisposition
}

interface PaymentAccountOpt {
  id: string
  code: string
  name: string
}

interface UnpaidOrderOpt {
  id: string
  order_number: string
  order_date: string | null
  grand_total: number
  amount_paid: number
  outstanding: number
}

interface ApproverOpt {
  id: string
  name: string
}

interface Props {
  isOpen: boolean
  onClose: () => void
  onCreated?: (rma: RmaRequestRecord | null, rmaNumber: string) => void
}

const formatIDR = (val: number) =>
  new Intl.NumberFormat('id-ID', {
    style: 'currency',
    currency: 'IDR',
    maximumFractionDigits: 0
  }).format(Math.round(Number(val) || 0))

function createEmptyLine(): LineItemDraft {
  return {
    uid: Math.random().toString(36).slice(2, 10),
    productId: null,
    variantId: null,
    name: '',
    variantName: null,
    sku: null,
    qty: 1,
    unitPrice: 0,
    catalogPrice: null,
    unitCost: 0,
    overrideUnitCost: '',
    trackStock: false,
    disposition: 'restock'
  }
}

function flattenProductsForCombobox(rawProducts: PosCatalogItem[]): ProductComboboxItem[] {
  const flat: ProductComboboxItem[] = []
  for (const p of rawProducts) {
    if (!p?.id) continue
    const variants = Array.isArray(p.product_variants) ? p.product_variants : []
    if (variants.length > 0) {
      for (const v of variants) {
        if (!v?.id) continue
        const vCost = Number(v.cost_price || 0)
        const pCost = Number(p.cost_price || 0)
        flat.push({
          id: p.id,
          variant_id: v.id,
          name: `${p.name} - ${v.name || 'Varian'}`,
          price: Number(v.price || p.price || 0),
          sku: v.sku || p.sku || null,
          cost_price: vCost > 0 ? vCost : pCost,
          stock_quantity:
            v.stock_quantity !== undefined && v.stock_quantity !== null
              ? Number(v.stock_quantity)
              : Number(p.stock_quantity || 0),
          stock_type: p.stock_type || 'tracked',
          is_variant: true
        })
      }
    } else {
      flat.push({
        id: p.id,
        variant_id: null,
        name: p.name,
        price: Number(p.price || 0),
        sku: p.sku || null,
        cost_price: Number(p.cost_price || 0),
        stock_quantity: Number(p.stock_quantity || 0),
        stock_type: p.stock_type || 'tracked',
        is_variant: false
      })
    }
  }
  return flat
}

export function CreateStandaloneRmaModal({ isOpen, onClose, onCreated }: Props) {
  const { activeBusiness } = useUserContext()
  const businessId = activeBusiness?.id || ''
  const timezone =
    ((activeBusiness as { timezone?: string } | null)?.timezone) || DEFAULT_TIMEZONE

  // All Hooks declared unconditionally at top (mobile-modal-ux Rule 10)
  const prevIsOpenRef = useRef(false)
  const idempotencyKeyRef = useRef<string>('')
  const taxModeTouchedRef = useRef(false)

  // Shared 3-Tier Reactive Product Catalog Store ("Sekali Edit, Berubah Semua")
  const { products: rawCatalogProducts } = usePosCatalog(supabase, businessId, {
    enabled: isOpen && Boolean(businessId)
  })
  const products = useMemo(
    () => flattenProductsForCombobox(rawCatalogProducts),
    [rawCatalogProducts]
  )
  const [selectedCustomerId, setSelectedCustomerId] = useState<string>('')
  const [selectedCustomerObj, setSelectedCustomerObj] = useState<CustomerComboboxItem | null>(null)
  const [transactionDate, setTransactionDate] = useState<string>(() =>
    formatLocalDateString(new Date(), timezone)
  )
  const [externalReferenceNo, setExternalReferenceNo] = useState('')
  const [reasonCode, setReasonCode] = useState('legacy_return')
  const [reasonNote, setReasonNote] = useState('')
  const [restockingFee, setRestockingFee] = useState<number>(0)
  const [lines, setLines] = useState<LineItemDraft[]>([createEmptyLine()])
  const [rawSettlementMethod, setSettlementMethod] = useState<
    'store_credit' | 'apply_other_invoice' | 'refund'
  >('store_credit')
  const [targetOrderId, setTargetOrderId] = useState('')
  const [refundAccountId, setRefundAccountId] = useState('')
  const [showAdvancedHpp, setShowAdvancedHpp] = useState(false)

  // Server options
  const [paymentAccounts, setPaymentAccounts] = useState<PaymentAccountOpt[]>([])
  const [otherUnpaidOrders, setOtherUnpaidOrders] = useState<UnpaidOrderOpt[]>([])
  const [approvers, setApprovers] = useState<ApproverOpt[]>([])
  const [availableTaxes, setAvailableTaxes] = useState<BusinessTaxRate[]>([])
  const [includeTax, setIncludeTax] = useState(false)
  const [selectedTaxId, setSelectedTaxId] = useState('')
  const [taxMode, setTaxMode] = useState<TaxMode>('exclusive')
  const [isOwnerOrAdmin, setIsOwnerOrAdmin] = useState(false)
  const [requiresPinForRefund, setRequiresPinForRefund] = useState(false)

  // Nested PIN Approval Sub-Modal (LIFO Back Handler)
  const [isPinModalOpen, setIsPinModalOpen] = useState(false)
  const [selectedApproverId, setSelectedApproverId] = useState('')
  const [approverPin, setApproverPin] = useState('')
  const [pinError, setPinError] = useState<string | null>(null)

  const [submitting, setSubmitting] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  useModalBackHandler(isPinModalOpen, () => {
    if (!submitting) {
      setIsPinModalOpen(false)
      setPinError(null)
    }
  })

  // One-Time Transition Guard on Modal Open (AGENTS.md Rule 18)
  useEffect(() => {
    const isTransitionToOpen = isOpen && !prevIsOpenRef.current
    prevIsOpenRef.current = isOpen

    if (!isTransitionToOpen) return

    idempotencyKeyRef.current =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `sa-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`

    setSelectedCustomerId('')
    setSelectedCustomerObj(null)
    setTransactionDate(formatLocalDateString(new Date(), timezone))
    setExternalReferenceNo('')
    setReasonCode('legacy_return')
    setReasonNote('')
    setRestockingFee(0)
    setLines([createEmptyLine()])
    setSettlementMethod('refund')
    setTargetOrderId('')
    setIncludeTax(false)
    taxModeTouchedRef.current = false
    setShowAdvancedHpp(false)
    setIsPinModalOpen(false)
    setApproverPin('')
    setPinError(null)
    setErrorMsg(null)
  }, [isOpen, timezone])

  // Fetch Payment Accounts, Approvers, Taxes, & Customer's Unpaid Orders
  useEffect(() => {
    if (!isOpen || !businessId) return
    let active = true

    const params = new URLSearchParams({ business_id: businessId })
    if (selectedCustomerId) params.set('customer_id', selectedCustomerId)

    fetch(`/api/rma/standalone?${params.toString()}`, {
      headers: { 'x-business-id': businessId }
    })
      .then((r) => r.json().catch(() => null))
      .then((json) => {
        if (!active || !json?.success) return
        if (Array.isArray(json.paymentAccounts)) {
          setPaymentAccounts(json.paymentAccounts)
          setRefundAccountId((prev) => prev || json.paymentAccounts[0]?.id || '')
        }
        setIsOwnerOrAdmin(Boolean(json.isOwnerOrAdmin))
        setRequiresPinForRefund(Boolean(json.requiresPinForRefund))
        if (Array.isArray(json.approvers)) {
          setApprovers(json.approvers)
          setSelectedApproverId((prev) => prev || json.approvers[0]?.id || '')
        }
        if (Array.isArray(json.availableTaxes)) {
          const activeSalesTaxes = (json.availableTaxes as BusinessTaxRate[]).filter(
            (t) => t.is_active !== false && t.tax_type === 'sales_tax'
          )
          setAvailableTaxes(activeSalesTaxes)
          setSelectedTaxId((prev) =>
            activeSalesTaxes.some((t) => t.id === prev)
              ? prev
              : activeSalesTaxes.find((t) => t.is_default)?.id || activeSalesTaxes[0]?.id || ''
          )
        }
        if (typeof json.defaultTaxInclusive === 'boolean' && !taxModeTouchedRef.current) {
          setTaxMode(json.defaultTaxInclusive ? 'inclusive' : 'exclusive')
        }
        if (Array.isArray(json.otherUnpaidOrders)) {
          setOtherUnpaidOrders(json.otherUnpaidOrders)
          setTargetOrderId((prev) =>
            json.otherUnpaidOrders.some((o: UnpaidOrderOpt) => o.id === prev)
              ? prev
              : json.otherUnpaidOrders[0]?.id || ''
          )
        }
      })
      .catch(() => {})

    return () => {
      active = false
    }
  }, [isOpen, businessId, selectedCustomerId])

  const customerName = selectedCustomerObj?.name || 'Pelanggan Umum'
  const isGuest = !selectedCustomerId || isGuestCustomerName(customerName)
  // Pure derived value during render (zero derived-state useEffect — React Compiler standard)
  const settlementMethod: 'store_credit' | 'apply_other_invoice' | 'refund' = isGuest
    ? 'refund'
    : rawSettlementMethod

  const selectedTargetOrder = useMemo(
    () => otherUnpaidOrders.find((o) => o.id === targetOrderId) || null,
    [otherUnpaidOrders, targetOrderId]
  )

  const selectedRefundAccount = useMemo(
    () => paymentAccounts.find((a) => a.id === refundAccountId) || null,
    [paymentAccounts, refundAccountId]
  )

  const activeTaxIds = useMemo(
    () => (includeTax && selectedTaxId ? [selectedTaxId] : []),
    [includeTax, selectedTaxId]
  )

  // 0ms Isomorphic Live Impact Preview (100% identical to Backend Engine!)
  const preview = useMemo(
    () =>
      buildStandaloneImpactPreview({
        items: lines
          .filter((l) => l.name.trim().length > 0 && l.qty > 0)
          .map((l) => ({
            productId: l.productId,
            variantId: l.variantId,
            name: l.name,
            variantName: l.variantName,
            sku: l.sku,
            qty: l.qty,
            unitPrice: l.unitPrice,
            catalogPrice: l.catalogPrice,
            unitCost: l.unitCost,
            trackStock: l.trackStock,
            disposition: l.disposition
          })),
        reasonCode,
        reasonNote,
        restockingFeeInput: restockingFee,
        availableTaxes,
        selectedTaxIds: activeTaxIds,
        taxMode,
        customerName,
        isGuest,
        settlementMethod,
        targetOrderNumber: selectedTargetOrder?.order_number || null,
        targetOrderOutstanding: selectedTargetOrder?.outstanding || null,
        refundAccountName: selectedRefundAccount?.name || null
      }),
    [
      lines,
      reasonCode,
      reasonNote,
      restockingFee,
      availableTaxes,
      activeTaxIds,
      taxMode,
      customerName,
      isGuest,
      settlementMethod,
      selectedTargetOrder,
      selectedRefundAccount
    ]
  )

  const handleSelectCustomer = useCallback((id: string) => {
    setSelectedCustomerId(id)
    if (id) {
      setSettlementMethod((prev) => (prev === 'refund' ? 'store_credit' : prev))
    }
  }, [])

  const handleUpdateLine = useCallback((uid: string, patch: Partial<LineItemDraft>) => {
    setLines((prev) => prev.map((l) => (l.uid === uid ? { ...l, ...patch } : l)))
  }, [])

  const handleSelectProduct = useCallback((uid: string, prod: ProductComboboxItem) => {
    const dashIdx = prod.is_variant ? prod.name.lastIndexOf(' - ') : -1
    const baseName = dashIdx > 0 ? prod.name.slice(0, dashIdx) : prod.name
    const varName = dashIdx > 0 ? prod.name.slice(dashIdx + 3) : null

    setLines((prev) =>
      prev.map((l) =>
        l.uid === uid
          ? {
              ...l,
              productId: prod.id,
              variantId: prod.variant_id || null,
              name: baseName,
              variantName: varName,
              sku: prod.sku || null,
              unitPrice: Number(prod.price || 0),
              catalogPrice: Number(prod.price || 0),
              unitCost: Number(prod.cost_price || 0),
              trackStock: prod.stock_type === 'tracked'
            }
          : l
      )
    )
  }, [])

  const executeSubmit = useCallback(
    async (pinPayload?: { approverId: string; approverPin: string }) => {
      if (!businessId || submitting) return
      setSubmitting(true)
      setErrorMsg(null)
      setPinError(null)

      try {
        const validLines = lines.filter((l) => l.name.trim().length > 0 && l.qty > 0)
        const res = await fetch('/api/rma/standalone', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-business-id': businessId
          },
          body: JSON.stringify({
            business_id: businessId,
            idempotency_key: idempotencyKeyRef.current,
            customer_id: isGuest ? null : selectedCustomerId || null,
            customer_name: customerName,
            transaction_date: transactionDate,
            external_reference_no: externalReferenceNo.trim() || null,
            reason_code: reasonCode,
            reason_note: reasonNote.trim(),
            restocking_fee: restockingFee,
            tax_ids: activeTaxIds,
            tax_mode: taxMode,
            settlement_method: settlementMethod,
            target_order_id:
              settlementMethod === 'apply_other_invoice' ? targetOrderId || null : null,
            refund_account_id:
              settlementMethod === 'refund' ? refundAccountId || null : null,
            approver_id: pinPayload?.approverId || null,
            approver_pin: pinPayload?.approverPin || null,
            items: validLines.map((l) => ({
              product_id: l.productId || null,
              variant_id: l.variantId || null,
              name: l.name.trim(),
              variant_name: l.variantName || null,
              sku: l.sku || null,
              qty: Number(l.qty),
              unit_price: Number(l.unitPrice),
              override_unit_cost:
                isOwnerOrAdmin && l.overrideUnitCost.trim() !== ''
                  ? Number(l.overrideUnitCost)
                  : null,
              disposition: l.disposition
            }))
          })
        })

        const json = await res.json().catch(() => null)
        if (!res.ok) {
          if (json?.code === 'MANAGER_PIN_REQUIRED') {
            setIsPinModalOpen(true)
            return
          }
          if (isPinModalOpen) {
            setPinError(json?.error || 'PIN Approver ditolak.')
          } else {
            setErrorMsg(json?.error || `Gagal menyimpan Retur Mandiri (${res.status})`)
          }
          return
        }

        // Invalidate POS catalog cache if any item was restocked to main
        if (preview.stockMainDelta > 0) {
          try {
            invalidatePosCatalogCache(businessId, true)
          } catch {
            // Non-fatal
          }
        }

        setIsPinModalOpen(false)
        onCreated?.(json?.rma || null, json?.rmaNumber || '')
        onClose()
      } catch (err: unknown) {
        setErrorMsg(err instanceof Error ? err.message : 'Terjadi kesalahan jaringan.')
      } finally {
        setSubmitting(false)
      }
    },
    [
      businessId,
      submitting,
      lines,
      isGuest,
      selectedCustomerId,
      customerName,
      transactionDate,
      externalReferenceNo,
      reasonCode,
      reasonNote,
      restockingFee,
      activeTaxIds,
      taxMode,
      settlementMethod,
      targetOrderId,
      refundAccountId,
      isOwnerOrAdmin,
      isPinModalOpen,
      preview.stockMainDelta,
      onCreated,
      onClose
    ]
  )

  const handlePrimarySubmit = useCallback(() => {
    if (!preview.canSubmit || submitting) return
    if (settlementMethod === 'apply_other_invoice' && !targetOrderId) {
      setErrorMsg('Pilih nota belum lunas yang akan dipotong.')
      return
    }
    if (settlementMethod === 'refund' && !refundAccountId) {
      setErrorMsg('Pilih akun Kas / Bank untuk pengembalian dana.')
      return
    }
    if (settlementMethod === 'refund' && requiresPinForRefund) {
      setPinError(null)
      setApproverPin('')
      setIsPinModalOpen(true)
      return
    }
    executeSubmit()
  }, [
    preview.canSubmit,
    submitting,
    settlementMethod,
    targetOrderId,
    refundAccountId,
    requiresPinForRefund,
    executeSubmit
  ])

  if (!isOpen) return null

  return (
    <>
      <FullScreenModal
        isOpen={isOpen}
        onClose={() => {
          if (!submitting) onClose()
        }}
        title="Buat Retur Penjualan Mandiri (Tanpa Order)"
        description="Catat pengembalian barang dari nota lama, saldo awal piutang, atau transaksi luar sistem dengan jurnal & stok otomatis."
        desktopSize="xl"
        footer={
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 w-full">
            <div className="text-xs text-slate-600">
              Total Nilai Kredit:{' '}
              <span className="font-black text-slate-900 text-sm tabular-nums">
                {formatIDR(preview.netCreditAmount)}
              </span>
            </div>
            <div className="flex items-center gap-2 justify-end">
              <button
                type="button"
                disabled={submitting}
                onClick={onClose}
                className="px-4 py-2.5 rounded-xl text-xs font-bold text-slate-600 bg-slate-100 hover:bg-slate-200 transition cursor-pointer"
              >
                Batal
              </button>
              <button
                type="button"
                disabled={!preview.canSubmit || submitting}
                onClick={handlePrimarySubmit}
                className="px-5 py-2.5 rounded-xl text-xs font-extrabold text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-45 transition cursor-pointer shadow-xs"
              >
                {submitting
                  ? 'Menyimpan...'
                  : settlementMethod === 'refund' && requiresPinForRefund
                  ? 'Lanjut Otorisasi PIN & Simpan'
                  : 'Simpan Retur Mandiri'}
              </button>
            </div>
          </div>
        }
      >
        <div className="space-y-6 pb-4">
          {errorMsg && (
            <div className="p-3.5 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs font-bold">
              {errorMsg}
            </div>
          )}

          {/* SECTION 1: SIAPA & KENAPA */}
          <div className="bg-white border border-slate-200 rounded-xl p-4 sm:p-5 space-y-4">
            <div className="text-xs font-black uppercase tracking-wider text-slate-500">
              1. Info Pelanggan & Alasan Retur
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              <div className="md:col-span-1">
                <CustomerSelectCombobox
                  businessId={businessId}
                  selectedCustomerId={selectedCustomerId}
                  onSelectCustomer={handleSelectCustomer}
                  onSelectCustomerObject={(obj) => setSelectedCustomerObj(obj)}
                  label="Pelanggan (Kosongkan jika Umum / Walk-in)"
                  placeholder="Cari nama / No. HP pelanggan..."
                />
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1.5">
                  Tanggal Retur
                </label>
                <input
                  type="date"
                  value={transactionDate}
                  onChange={(e) => setTransactionDate(e.target.value)}
                  className="w-full min-h-[38px] px-3 py-2 text-xs rounded-lg border border-slate-200 bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500"
                />
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1.5">
                  No. Referensi Nota Lama <span className="text-slate-400 font-normal">(Opsional)</span>
                </label>
                <input
                  type="text"
                  value={externalReferenceNo}
                  onChange={(e) => setExternalReferenceNo(e.target.value)}
                  placeholder="Contoh: NOTA-081 / Shopee #2411..."
                  className="w-full min-h-[38px] px-3 py-2 text-xs rounded-lg border border-slate-200 bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500"
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1.5">
                Alasan Retur
              </label>
              <div className="flex flex-wrap gap-1.5">
                {RMA_REASONS.map((r) => (
                  <button
                    key={r.code}
                    type="button"
                    onClick={() => setReasonCode(r.code)}
                    className={`px-3 py-1.5 rounded-lg text-xs font-bold border transition cursor-pointer ${
                      reasonCode === r.code
                        ? 'bg-slate-900 text-white border-slate-900'
                        : 'bg-slate-50 text-slate-600 border-slate-200 hover:bg-slate-100'
                    }`}
                  >
                    {r.label}
                  </button>
                ))}
              </div>
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1.5">
                Catatan Audit Retur <span className="text-rose-600">*</span>
              </label>
              <input
                type="text"
                value={reasonNote}
                onChange={(e) => setReasonNote(e.target.value)}
                placeholder="Jelaskan singkat alasan pengembalian (min. 5 karakter, mis. Barang dari nota kertas bulan lalu)"
                className="w-full min-h-[38px] px-3 py-2 text-xs rounded-lg border border-slate-200 bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500"
              />
            </div>
          </div>

          {/* SECTION 2: BARANG & KONDISI FISIK */}
          <div className="bg-white border border-slate-200 rounded-xl p-4 sm:p-5 space-y-4">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="text-xs font-black uppercase tracking-wider text-slate-500">
                2. Daftar Barang & Kondisi Fisik
              </div>
              <div className="flex items-center gap-2">
                {isOwnerOrAdmin && (
                  <button
                    type="button"
                    onClick={() => setShowAdvancedHpp((v) => !v)}
                    className="text-[11px] font-bold text-slate-500 hover:text-slate-800 underline cursor-pointer"
                  >
                    {showAdvancedHpp ? 'Sembunyikan Opsi HPP' : 'Opsi Lanjutan: Sesuaikan HPP'}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setLines((prev) => [...prev, createEmptyLine()])}
                  className="px-3 py-1.5 rounded-lg text-xs font-bold bg-blue-50 text-blue-700 hover:bg-blue-100 border border-blue-200 transition cursor-pointer"
                >
                  + Tambah Baris Barang
                </button>
              </div>
            </div>

            <div className="space-y-3">
              {lines.map((line, idx) => (
                <div
                  key={line.uid}
                  className="p-3.5 rounded-xl border border-slate-200 bg-slate-50/50 space-y-3"
                >
                  <div className="grid grid-cols-1 lg:grid-cols-12 gap-3 items-end">
                    <div className="lg:col-span-5">
                      <label className="block text-[11px] font-bold text-slate-600 mb-1">
                        Produk / Varian #{idx + 1}
                      </label>
                      <ProductSelectCombobox
                        products={products}
                        selectedProductId={line.productId}
                        selectedVariantId={line.variantId}
                        selectedProductName={
                          line.variantName ? `${line.name} - ${line.variantName}` : line.name
                        }
                        onSelectProduct={(p) => handleSelectProduct(line.uid, p)}
                        onClearProduct={() =>
                          handleUpdateLine(line.uid, {
                            productId: null,
                            variantId: null,
                            name: '',
                            variantName: null,
                            sku: null,
                            catalogPrice: null,
                            unitCost: 0,
                            trackStock: false
                          })
                        }
                        onChangeCustomName={(customName) =>
                          handleUpdateLine(line.uid, {
                            name: customName,
                            productId: null,
                            variantId: null,
                            trackStock: false
                          })
                        }
                        placeholder="Cari nama produk / SKU / ketik item manual..."
                      />
                    </div>

                    <div className="grid grid-cols-2 lg:col-span-4 gap-2">
                      <div>
                        <label className="block text-[11px] font-bold text-slate-600 mb-1">
                          Qty
                        </label>
                        <input
                          type="number"
                          min={1}
                          step="any"
                          value={line.qty}
                          onChange={(e) =>
                            handleUpdateLine(line.uid, {
                              qty: Math.max(0, Number(e.target.value) || 0)
                            })
                          }
                          className="w-full min-h-[38px] px-2.5 py-2 text-xs font-bold rounded-lg border border-slate-200 bg-white tabular-nums"
                        />
                      </div>
                      <div>
                        <label className="block text-[11px] font-bold text-slate-600 mb-1">
                          Harga Retur / pcs
                        </label>
                        <input
                          type="number"
                          min={0}
                          value={line.unitPrice}
                          onChange={(e) =>
                            handleUpdateLine(line.uid, {
                              unitPrice: Math.max(0, Number(e.target.value) || 0)
                            })
                          }
                          className="w-full min-h-[38px] px-2.5 py-2 text-xs font-bold rounded-lg border border-slate-200 bg-white tabular-nums"
                        />
                      </div>
                    </div>

                    <div className="lg:col-span-3 flex items-center justify-between lg:justify-end gap-3">
                      <div className="text-right">
                        <div className="text-[10px] text-slate-400 font-bold uppercase">Subtotal</div>
                        <div className="text-xs font-black text-slate-900 tabular-nums">
                          {formatIDR(line.qty * line.unitPrice)}
                        </div>
                      </div>
                      {lines.length > 1 && (
                        <button
                          type="button"
                          onClick={() =>
                            setLines((prev) => prev.filter((item) => item.uid !== line.uid))
                          }
                          className="px-2.5 py-1.5 rounded-lg text-xs font-bold text-rose-600 hover:bg-rose-50 cursor-pointer"
                        >
                          Hapus
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Kondisi Fisik Barang (Bahasa Manusia) */}
                  <div className="grid grid-cols-1 md:grid-cols-12 gap-3 items-center pt-2 border-t border-slate-200/70">
                    <div className="md:col-span-8">
                      <label className="block text-[11px] font-bold text-slate-600 mb-1">
                        Kondisi Barang Fisik
                      </label>
                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5">
                        {STANDALONE_DISPOSITION_OPTIONS.map((opt) => (
                          <button
                            key={opt.value}
                            type="button"
                            onClick={() =>
                              handleUpdateLine(line.uid, {
                                disposition: opt.value as StandaloneDisposition
                              })
                            }
                            className={`px-2.5 py-2 rounded-lg text-[11px] font-bold border text-left transition cursor-pointer ${
                              line.disposition === opt.value
                                ? 'bg-slate-900 text-white border-slate-900'
                                : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-100'
                            }`}
                          >
                            {opt.value === 'restock'
                              ? 'Layak Jual (Rak)'
                              : opt.value === 'quarantine'
                              ? 'Karantina QC'
                              : opt.value === 'writeoff'
                              ? 'Rusak / Buang'
                              : 'Tidak Kembali'}
                          </button>
                        ))}
                      </div>
                    </div>

                    {isOwnerOrAdmin && showAdvancedHpp && (
                      <div className="md:col-span-4">
                        <label className="block text-[11px] font-bold text-slate-600 mb-1">
                          Override HPP / pcs (Opsional)
                        </label>
                        <input
                          type="number"
                          min={0}
                          value={line.overrideUnitCost}
                          onChange={(e) =>
                            handleUpdateLine(line.uid, { overrideUnitCost: e.target.value })
                          }
                          placeholder={`Default: ${formatIDR(line.unitCost)}`}
                          className="w-full min-h-[36px] px-2.5 py-1.5 text-xs rounded-lg border border-slate-200 bg-white tabular-nums"
                        />
                      </div>
                    )}
                  </div>
                </div>
              ))}
            </div>

            {/* Price Sanity Warning Banner */}
            {preview.priceWarnings.length > 0 && (
              <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-amber-900 text-xs">
                <span className="font-extrabold">Perhatian Harga Retur:</span>{' '}
                {preview.priceWarnings
                  .map(
                    (w) =>
                      `${w.name} diinput ${formatIDR(w.unitPrice)} (lebih tinggi dari harga katalog ${formatIDR(w.catalogPrice)})`
                  )
                  .join('; ')}
                . Pastikan nominal sesuai kesepakatan.
              </div>
            )}
          </div>

          {/* SECTION 3: PENYELESAIAN KEUANGAN (3 KARTU BAHASA MANUSIA) */}
          <div className="bg-white border border-slate-200 rounded-xl p-4 sm:p-5 space-y-4">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="text-xs font-black uppercase tracking-wider text-slate-500">
                3. Dana Retur Ini Mau Diapakan?
              </div>
              <div className="flex items-center gap-2">
                <label className="text-[11px] font-bold text-slate-600">
                  Biaya Restocking (Opsional):
                </label>
                <input
                  type="number"
                  min={0}
                  value={restockingFee}
                  onChange={(e) => setRestockingFee(Math.max(0, Number(e.target.value) || 0))}
                  className="w-32 px-2.5 py-1 text-xs font-bold rounded-lg border border-slate-200 bg-white tabular-nums"
                />
              </div>
            </div>

            {/* Progressive Disclosure: PKP PPN Retur (Default OFF untuk UMKM Non-PKP) */}
            {availableTaxes.length > 0 && (
              <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3 space-y-2.5">
                <label className="flex items-center gap-2 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={includeTax}
                    onChange={(e) => setIncludeTax(e.target.checked)}
                    className="w-4 h-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                  />
                  <span className="text-xs font-bold text-slate-800">
                    Sertakan PPN Retur <span className="text-slate-500 font-medium">(Khusus PKP — Kurangi PPN Keluaran 201200)</span>
                  </span>
                </label>

                {includeTax && (
                  <div className="grid grid-cols-1 sm:grid-cols-12 gap-2.5 pt-1 items-end">
                    <div className="sm:col-span-6">
                      <label className="block text-[11px] font-bold text-slate-600 mb-1">
                        Tarif Pajak Retur
                      </label>
                      <select
                        value={selectedTaxId}
                        onChange={(e) => setSelectedTaxId(e.target.value)}
                        className="w-full min-h-[36px] px-2.5 py-1.5 text-xs font-bold rounded-lg border border-slate-200 bg-white"
                      >
                        {availableTaxes.map((t) => (
                          <option key={t.id} value={t.id}>
                            {t.name} ({t.rate}%{t.dpp_ratio && t.dpp_ratio !== 1 ? ' • DPP Nilai Lain' : ''})
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="sm:col-span-6">
                      <label className="block text-[11px] font-bold text-slate-600 mb-1">
                        Mode Harga Input
                      </label>
                      <div className="grid grid-cols-2 gap-1.5">
                        <button
                          type="button"
                          onClick={() => {
                            taxModeTouchedRef.current = true
                            setTaxMode('exclusive')
                          }}
                          className={`px-2.5 py-1.5 rounded-lg text-[11px] font-bold border transition cursor-pointer ${
                            taxMode === 'exclusive'
                              ? 'bg-slate-900 text-white border-slate-900'
                              : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-100'
                          }`}
                        >
                          Belum Termasuk PPN
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            taxModeTouchedRef.current = true
                            setTaxMode('inclusive')
                          }}
                          className={`px-2.5 py-1.5 rounded-lg text-[11px] font-bold border transition cursor-pointer ${
                            taxMode === 'inclusive'
                              ? 'bg-slate-900 text-white border-slate-900'
                              : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-100'
                          }`}
                        >
                          Sudah Termasuk PPN
                        </button>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            )}

            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              {/* Card 1: Simpan jadi Saldo Pelanggan */}
              <button
                type="button"
                disabled={isGuest}
                onClick={() => setSettlementMethod('store_credit')}
                className={`p-4 rounded-xl border-2 text-left transition ${
                  isGuest
                    ? 'opacity-50 cursor-not-allowed bg-slate-50 border-slate-200'
                    : settlementMethod === 'store_credit'
                    ? 'border-blue-600 bg-blue-50/50 cursor-pointer'
                    : 'border-slate-200 bg-white hover:border-slate-300 cursor-pointer'
                }`}
              >
                <div className="text-xs font-black text-slate-900">
                  Simpan jadi Saldo Belanja Pelanggan
                </div>
                <div className="text-[11px] text-slate-500 mt-1">
                  {isGuest
                    ? 'Pilih nama pelanggan terdaftar agar saldo tersimpan atas nama mereka.'
                    : 'Saldo langsung muncul 1-klik saat pelanggan belanja atau bayar invoice berikutnya.'}
                </div>
              </button>

              {/* Card 2: Potong Tagihan Nota Lain */}
              <button
                type="button"
                disabled={isGuest || otherUnpaidOrders.length === 0}
                onClick={() => setSettlementMethod('apply_other_invoice')}
                className={`p-4 rounded-xl border-2 text-left transition ${
                  isGuest || otherUnpaidOrders.length === 0
                    ? 'opacity-50 cursor-not-allowed bg-slate-50 border-slate-200'
                    : settlementMethod === 'apply_other_invoice'
                    ? 'border-blue-600 bg-blue-50/50 cursor-pointer'
                    : 'border-slate-200 bg-white hover:border-slate-300 cursor-pointer'
                }`}
              >
                <div className="text-xs font-black text-slate-900">
                  Potong Tagihan / Piutang Nota Lain
                </div>
                <div className="text-[11px] text-slate-500 mt-1">
                  {isGuest
                    ? 'Pilih pelanggan terdaftar terlebih dahulu.'
                    : otherUnpaidOrders.length === 0
                    ? 'Pelanggan ini tidak memiliki nota belum lunas.'
                    : `Tersedia ${otherUnpaidOrders.length} nota belum lunas yang siap dipotong.`}
                </div>
              </button>

              {/* Card 3: Kembalikan Uang (Tunai / Transfer) */}
              <button
                type="button"
                onClick={() => setSettlementMethod('refund')}
                className={`p-4 rounded-xl border-2 text-left transition cursor-pointer ${
                  settlementMethod === 'refund'
                    ? 'border-blue-600 bg-blue-50/50'
                    : 'border-slate-200 bg-white hover:border-slate-300'
                }`}
              >
                <div className="text-xs font-black text-slate-900">
                  Kembalikan Uang (Tunai / Transfer)
                </div>
                <div className="text-[11px] text-slate-500 mt-1">
                  Cairkan dana langsung dari akun Kas atau Bank COA bisnis Anda.
                  {requiresPinForRefund && (
                    <span className="block text-amber-700 font-bold mt-0.5">
                      Wajib 6-digit PIN Approver.
                    </span>
                  )}
                </div>
              </button>
            </div>

            {settlementMethod === 'apply_other_invoice' && otherUnpaidOrders.length > 0 && (
              <div className="pt-2">
                <label className="block text-xs font-bold text-slate-700 mb-1.5">
                  Pilih Nota / Invoice Belum Lunas yang Dipotong
                </label>
                <select
                  value={targetOrderId}
                  onChange={(e) => setTargetOrderId(e.target.value)}
                  className="w-full min-h-[38px] px-3 py-2 text-xs font-bold rounded-lg border border-slate-200 bg-white"
                >
                  {otherUnpaidOrders.map((o) => (
                    <option key={o.id} value={o.id}>
                      #{o.order_number} — Sisa Tagihan {formatIDR(o.outstanding)} (Total{' '}
                      {formatIDR(o.grand_total)})
                    </option>
                  ))}
                </select>
              </div>
            )}

            {settlementMethod === 'refund' && (
              <div className="pt-2">
                <label className="block text-xs font-bold text-slate-700 mb-1.5">
                  Sumber Dana Refund (Akun Kas / Bank COA)
                </label>
                <select
                  value={refundAccountId}
                  onChange={(e) => setRefundAccountId(e.target.value)}
                  className="w-full min-h-[38px] px-3 py-2 text-xs font-bold rounded-lg border border-slate-200 bg-white"
                >
                  {paymentAccounts.map((acc) => (
                    <option key={acc.id} value={acc.id}>
                      [{acc.code}] {acc.name}
                    </option>
                  ))}
                </select>
              </div>
            )}
          </div>

          {/* SECTION 4: LIVE IMPACT PREVIEW */}
          <div className="rounded-xl border border-emerald-200 bg-emerald-50/70 p-4 space-y-1.5">
            <div className="text-[11px] font-black uppercase tracking-wider text-emerald-800">
              Ringkasan Dampak Otomatis (Stok & Buku Besar)
            </div>
            <div className="text-xs text-slate-800 font-semibold">
              Stok Gudang: <span className="font-black text-emerald-900">{preview.stockSummary}</span>
            </div>
            <div className="text-xs text-slate-800 font-semibold">
              Keuangan: <span className="font-black text-emerald-900">{preview.financialSummary}</span>
            </div>
            {preview.taxTotal > 0 && (
              <div className="text-[11px] text-emerald-900/90 font-semibold pt-0.5 tabular-nums">
                Rincian Pajak PKP: DPP Retur {formatIDR(preview.dppAmount)} + PPN Retur {formatIDR(preview.taxTotal)}
                {preview.restockingFee > 0 ? ` − Biaya Restocking ${formatIDR(preview.restockingFee)}` : ''}
                {' = '}Total Kredit {formatIDR(preview.netCreditAmount)}
              </div>
            )}
            {preview.blockingReason && (
              <div className="text-xs font-bold text-rose-700 pt-1">{preview.blockingReason}</div>
            )}
          </div>
        </div>
      </FullScreenModal>

      {/* Nested PIN Approver Sub-Modal (LIFO Back Handler registered above) */}
      {isPinModalOpen && (
        <div className="fixed inset-0 z-[120] bg-slate-900/60 flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl border border-slate-200 shadow-xl w-full max-w-sm p-5 space-y-4">
            <div>
              <h3 className="text-sm font-black text-slate-900">
                Otorisasi PIN Manajer / Owner
              </h3>
              <p className="text-xs text-slate-500 mt-1">
                Pencairan refund kas/bank pada Retur Mandiri memerlukan 6-digit PIN Approver.
              </p>
            </div>

            {pinError && (
              <div className="p-2.5 rounded-lg bg-rose-50 border border-rose-200 text-xs font-bold text-rose-700">
                {pinError}
              </div>
            )}

            <div className="space-y-3">
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">
                  Pilih Approver
                </label>
                <select
                  value={selectedApproverId}
                  onChange={(e) => setSelectedApproverId(e.target.value)}
                  className="w-full min-h-[38px] px-3 py-2 text-xs font-bold rounded-lg border border-slate-200 bg-white"
                >
                  {approvers.map((ap) => (
                    <option key={ap.id} value={ap.id}>
                      {ap.name}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">
                  6-Digit PIN Otorisasi
                </label>
                <input
                  type="password"
                  inputMode="numeric"
                  maxLength={6}
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  value={approverPin}
                  onChange={(e) => setApproverPin(e.target.value.replace(/\D/g, '').slice(0, 6))}
                  placeholder="••••••"
                  className="w-full min-h-[42px] px-3 py-2 text-center tracking-[0.4em] font-mono text-base font-black rounded-lg border border-slate-300"
                />
              </div>
            </div>

            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                disabled={submitting}
                onClick={() => {
                  setIsPinModalOpen(false)
                  setPinError(null)
                }}
                className="px-3.5 py-2 rounded-lg text-xs font-bold text-slate-600 bg-slate-100 hover:bg-slate-200 cursor-pointer"
              >
                Batal
              </button>
              <button
                type="button"
                disabled={submitting || !selectedApproverId || approverPin.length !== 6}
                onClick={() =>
                  executeSubmit({ approverId: selectedApproverId, approverPin })
                }
                className="px-4 py-2 rounded-lg text-xs font-extrabold text-white bg-blue-600 hover:bg-blue-700 disabled:opacity-45 cursor-pointer"
              >
                {submitting ? 'Memverifikasi...' : 'Verifikasi & Simpan'}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  )
}
