"use client"

import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import { PageLayout } from '@/components/ui/PageLayout'
import { useUserContext } from '@/components/UserContext'
import { supabase } from '@/lib/supabase'
import { SupplierSelectCombobox, type SupplierComboboxItem } from '@/components/SupplierSelectCombobox'
import { formatIDR, type Account } from '@/app/purchases/lib/purchaseTypes'
import { getCachedPurchaseLookups, setCachedPurchaseLookups } from '@/app/purchases/lib/purchaseCache'
import {
  getCachedUnpaidVendors,
  setCachedUnpaidVendors,
  upsertPaymentBatchInCache
} from '../lib/paymentCache'
import type { PurchasePaymentBatchItem, UnpaidBillItem, UnpaidVendorGroup } from '../lib/paymentTypes'

function getTodayLocal(tz?: string | null): string {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: tz || 'Asia/Jakarta',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(new Date())
  } catch {
    return new Date().toISOString().slice(0, 10)
  }
}

function generateIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `pay_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`
}

function formatDateID(dateStr: string | null | undefined): string {
  if (!dateStr) return '-'
  try {
    const [y, m, d] = dateStr.slice(0, 10).split('-').map(Number)
    if (!y || !m || !d) return dateStr
    return new Intl.DateTimeFormat('id-ID', { day: '2-digit', month: 'short', year: 'numeric' }).format(
      new Date(y, m - 1, d)
    )
  } catch {
    return dateStr
  }
}

const inputCls =
  'w-full px-3 py-2 border border-slate-200 rounded-md text-[13px] text-slate-800 outline-none focus:ring-2 focus:ring-blue-500/15 focus:border-blue-500 bg-white'
const labelCls = 'block text-xs font-medium text-slate-600 mb-1.5'

function NewPurchasePaymentFormInner() {
  const router = useRouter()
  const searchParams = useSearchParams()
  const initialSupplierId = searchParams.get('supplier_id') || ''
  const { activeBusiness } = useUserContext()
  const businessId = activeBusiness?.id || null
  const today = useMemo(() => getTodayLocal(activeBusiness?.timezone), [activeBusiness?.timezone])

  // Lookups (0ms hydrated from purchaseCache)
  const [suppliers, setSuppliers] = useState<SupplierComboboxItem[]>([])
  const [accounts, setAccounts] = useState<Account[]>([])

  // Form Header State
  const [supplierId, setSupplierId] = useState(initialSupplierId)
  const [date, setDate] = useState(today)
  const [accountId, setAccountId] = useState('')
  const [referenceNumber, setReferenceNumber] = useState('')
  const [notes, setNotes] = useState('')
  const [useSupplierCredit, setUseSupplierCredit] = useState(false)
  const [creditBalance, setCreditBalance] = useState(0)
  const [creditContactId, setCreditContactId] = useState<string | null>(null)

  // Vendor Unpaid Bills & Allocations
  const [bills, setBills] = useState<UnpaidBillItem[]>([])
  const [billsLoading, setBillsLoading] = useState(false)
  const [allocMap, setAllocMap] = useState<Record<string, string>>({})
  const [transferBudget, setTransferBudget] = useState('')

  // Optional Write-off Toggle (Hidden by default for UMKM simplicity)
  const [showWriteOff, setShowWriteOff] = useState(false)
  const [writeOffMap, setWriteOffMap] = useState<Record<string, string>>({})
  const [writeOffAccountId, setWriteOffAccountId] = useState('')

  // Submission & Success Modal
  const [saving, setSaving] = useState(false)
  const [savedBatch, setSavedBatch] = useState<PurchasePaymentBatchItem | null>(null)
  const [copiedWa, setCopiedWa] = useState(false)
  const idempotencyKeyRef = useRef<string>(generateIdempotencyKey())
  const isSubmittingRef = useRef(false)

  // 0ms Pre-warmed Unpaid Vendors Map + Race-Condition & Anti-Clobber Guards
  const unpaidByVendorRef = useRef<Map<string, UnpaidVendorGroup>>(new Map())
  const hasCacheSnapshotRef = useRef(false)
  const prefetchedRef = useRef(false)
  const prefetchInFlightRef = useRef(false)
  const supplierIdRef = useRef(supplierId)
  const businessIdRef = useRef(businessId)
  const hasUserEditedAllocRef = useRef(false)
  const billFetchAbortRef = useRef<AbortController | null>(null)

  useEffect(() => {
    supplierIdRef.current = supplierId
  }, [supplierId])

  useEffect(() => {
    businessIdRef.current = businessId
  }, [businessId])

  useEffect(() => {
    setDate(today)
  }, [today])

  const applyVendorBills = useCallback(
    (list: UnpaidBillItem[], creditBal: number, contactId: string | null, preserveUserEdits = false) => {
      setBills(list)
      setCreditBalance(creditBal)
      setCreditContactId(contactId)

      if (preserveUserEdits) {
        const validIds = new Set(list.map(b => b.id))
        setAllocMap(prev => {
          const next: Record<string, string> = {}
          for (const [k, v] of Object.entries(prev)) {
            if (validIds.has(k)) next[k] = v
          }
          return next
        })
        return
      }

      setUseSupplierCredit(false)
      const initMap: Record<string, string> = {}
      if (list.length === 1) {
        initMap[list[0].id] = String(list[0].remaining)
      }
      setAllocMap(initMap)
      setWriteOffMap({})
      setTransferBudget(list.length === 1 ? String(list[0].remaining) : '')
    },
    []
  )

  const prefetchAllUnpaidVendors = useCallback(async () => {
    if (!businessId) return
    const targetBizId = businessId
    prefetchInFlightRef.current = true
    try {
      const res = await fetch(
        `/api/purchases/payments?mode=unpaid_by_vendor&business_id=${encodeURIComponent(targetBizId)}&today=${encodeURIComponent(today)}`,
        { headers: { 'x-business-id': targetBizId } }
      )
      const json = await res.json().catch(() => null)
      if (!res.ok || !Array.isArray(json?.vendors) || businessIdRef.current !== targetBizId) return

      const map = new Map<string, UnpaidVendorGroup>()
      for (const v of json.vendors as UnpaidVendorGroup[]) {
        if (v.supplier_id) map.set(v.supplier_id, v)
      }
      unpaidByVendorRef.current = map
      hasCacheSnapshotRef.current = true
      prefetchedRef.current = true
      setCachedUnpaidVendors(targetBizId, json.vendors, json.today || today)

      const activeSup = supplierIdRef.current
      if (activeSup) {
        const grp = map.get(activeSup)
        applyVendorBills(
          grp?.bills || [],
          Number(grp?.supplier_credit_balance || 0),
          grp?.contact_id || null,
          hasUserEditedAllocRef.current
        )
        setBillsLoading(false)
      }
    } catch {
      /* fallback to on-demand single-vendor fetch */
    } finally {
      if (businessIdRef.current === targetBizId) {
        prefetchInFlightRef.current = false
      }
    }
  }, [businessId, today, applyVendorBills])

  // 0ms Hydrate suppliers & accounts from shared purchaseCache, then SWR refresh
  // Also pre-warm unpaid vendors map so selecting any vendor renders bills in 0ms
  useEffect(() => {
    if (!businessId) return

    unpaidByVendorRef.current = new Map()
    hasCacheSnapshotRef.current = false
    prefetchedRef.current = false

    const cachedUnpaid = getCachedUnpaidVendors(businessId)
    if (cachedUnpaid && Array.isArray(cachedUnpaid.vendors)) {
      const map = new Map<string, UnpaidVendorGroup>()
      for (const v of cachedUnpaid.vendors) {
        if (v.supplier_id) map.set(v.supplier_id, v)
      }
      unpaidByVendorRef.current = map
      hasCacheSnapshotRef.current = true
    }

    prefetchAllUnpaidVendors()

    const cached = getCachedPurchaseLookups(businessId)
    if (cached) {
      setSuppliers(cached.suppliers || [])
      setAccounts(cached.accounts || [])
      const defaultBank = (cached.accounts || []).find(a => a.type === 'ASSET' && a.code === '101100')
        || (cached.accounts || []).find(a => a.type === 'ASSET' && a.code.startsWith('101'))
      if (defaultBank) setAccountId(prev => prev || defaultBank.id)
    }

    let cancelled = false
    Promise.all([
      fetch(`/api/suppliers?business_id=${encodeURIComponent(businessId)}`, {
        headers: { 'x-business-id': businessId }
      }).then(r => (r.ok ? r.json() : null)),
      supabase
        .from('accounts')
        .select('id, code, name, type')
        .eq('business_id', businessId)
        .order('code', { ascending: true })
    ])
      .then(([supJson, accRes]) => {
        if (cancelled) return
        const nextSuppliers: SupplierComboboxItem[] = Array.isArray(supJson?.suppliers)
          ? supJson.suppliers
          : Array.isArray(supJson)
            ? supJson
            : cached?.suppliers || []
        const nextAccounts: Account[] = Array.isArray(accRes?.data)
          ? (accRes.data as Account[])
          : cached?.accounts || []

        setSuppliers(nextSuppliers)
        setAccounts(nextAccounts)
        const defaultBank = nextAccounts.find(a => a.type === 'ASSET' && a.code === '101100')
          || nextAccounts.find(a => a.type === 'ASSET' && a.code.startsWith('101'))
        if (defaultBank) setAccountId(prev => prev || defaultBank.id)

        setCachedPurchaseLookups(businessId, {
          ...(cached || { taxes: [] }),
          suppliers: nextSuppliers,
          accounts: nextAccounts
        })
      })
      .catch(() => {})

    return () => {
      cancelled = true
    }
  }, [businessId, prefetchAllUnpaidVendors])

  // Load unpaid bills & supplier credit when supplier changes (0ms from pre-warmed map)
  const loadVendorBills = useCallback(
    async (targetSupplierId: string) => {
      billFetchAbortRef.current?.abort()
      hasUserEditedAllocRef.current = false

      if (!businessId || !targetSupplierId) {
        setBills([])
        setAllocMap({})
        setWriteOffMap({})
        setTransferBudget('')
        setCreditBalance(0)
        setCreditContactId(null)
        setUseSupplierCredit(false)
        setBillsLoading(false)
        return
      }

      const cachedGroup = unpaidByVendorRef.current.get(targetSupplierId)

      // 0ms Instant Path: fresh prefetch already completed in this session
      if (prefetchedRef.current) {
        applyVendorBills(
          cachedGroup?.bills || [],
          Number(cachedGroup?.supplier_credit_balance || 0),
          cachedGroup?.contact_id || null,
          false
        )
        setBillsLoading(false)
        return
      }

      // 0ms Instant Hydration from L1/L2 cache while background prefetch finishes
      const hydratedFromCache = hasCacheSnapshotRef.current
      if (hydratedFromCache) {
        applyVendorBills(
          cachedGroup?.bills || [],
          Number(cachedGroup?.supplier_credit_balance || 0),
          cachedGroup?.contact_id || null,
          false
        )
        setBillsLoading(false)
        if (prefetchInFlightRef.current) return
      } else {
        setBillsLoading(true)
      }

      const controller = new AbortController()
      billFetchAbortRef.current = controller
      try {
        const res = await fetch(
          `/api/purchases/payments?mode=unpaid_by_vendor&supplier_id=${encodeURIComponent(targetSupplierId)}&business_id=${encodeURIComponent(businessId)}&today=${encodeURIComponent(today)}`,
          { headers: { 'x-business-id': businessId }, signal: controller.signal }
        )
        const json = await res.json().catch(() => null)
        if (controller.signal.aborted || supplierIdRef.current !== targetSupplierId) return
        if (res.ok) {
          const list: UnpaidBillItem[] = Array.isArray(json?.bills) ? json.bills : []
          applyVendorBills(
            list,
            Number(json?.supplier_credit?.balance || 0),
            json?.supplier_credit?.contact_id || null,
            hydratedFromCache && hasUserEditedAllocRef.current
          )
        }
      } catch (err: unknown) {
        if (err instanceof DOMException && err.name === 'AbortError') return
        console.error('loadVendorBills error:', err)
      } finally {
        if (!controller.signal.aborted) {
          setBillsLoading(false)
        }
      }
    },
    [businessId, today, applyVendorBills]
  )

  useEffect(() => {
    loadVendorBills(supplierId)
    return () => {
      billFetchAbortRef.current?.abort()
    }
  }, [supplierId, loadVendorBills])

  const paymentAccounts = useMemo(
    () => accounts.filter(a => a.type === 'ASSET' && a.code.startsWith('101')),
    [accounts]
  )

  const totalOutstanding = useMemo(() => bills.reduce((s, b) => s + b.remaining, 0), [bills])

  const activeAllocations = useMemo(() => {
    return bills
      .map(b => {
        const amt = Math.round(Number(allocMap[b.id] || 0))
        const wo = !useSupplierCredit && showWriteOff ? Math.round(Number(writeOffMap[b.id] || 0)) : 0
        return { bill: b, amount: amt, writeOff: wo }
      })
      .filter(x => x.amount > 0)
  }, [bills, allocMap, writeOffMap, showWriteOff, useSupplierCredit])

  const totalAllocated = useMemo(
    () => activeAllocations.reduce((s, x) => s + x.amount, 0),
    [activeAllocations]
  )
  const totalWriteOff = useMemo(
    () => activeAllocations.reduce((s, x) => s + x.writeOff, 0),
    [activeAllocations]
  )

  // Zoho-style FIFO Auto-Allocate (Oldest Due First)
  const handleAutoAllocate = (customAmount?: number) => {
    hasUserEditedAllocRef.current = true
    const budget = Math.round(
      customAmount !== undefined
        ? customAmount
        : useSupplierCredit
          ? Math.min(Number(transferBudget || creditBalance), creditBalance)
          : Number(transferBudget || 0)
    )
    if (budget <= 0) return

    let left = budget
    const next: Record<string, string> = {}
    for (const b of bills) {
      if (left <= 0) break
      const take = Math.min(left, b.remaining)
      if (take > 0) {
        next[b.id] = String(take)
        left -= take
      }
    }
    setAllocMap(next)
  }

  const handlePayAllFull = () => {
    hasUserEditedAllocRef.current = true
    const maxBudget = useSupplierCredit ? Math.min(totalOutstanding, creditBalance) : totalOutstanding
    setTransferBudget(String(maxBudget))
    handleAutoAllocate(maxBudget)
  }

  const toggleBillCheck = (bill: UnpaidBillItem, checked: boolean) => {
    hasUserEditedAllocRef.current = true
    setAllocMap(prev => {
      const next = { ...prev }
      if (checked) {
        next[bill.id] = String(bill.remaining)
      } else {
        delete next[bill.id]
      }
      return next
    })
  }

  const handleResetForAnother = () => {
    idempotencyKeyRef.current = generateIdempotencyKey()
    setSavedBatch(null)
    setSupplierId('')
    setBills([])
    setAllocMap({})
    setWriteOffMap({})
    setTransferBudget('')
    setReferenceNumber('')
    setNotes('')
    setUseSupplierCredit(false)
    setShowWriteOff(false)
    unpaidByVendorRef.current = new Map()
    hasCacheSnapshotRef.current = false
    prefetchedRef.current = false
    prefetchAllUnpaidVendors()
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (isSubmittingRef.current || !businessId) return

    if (!supplierId) return alert('Pilih pemasok terlebih dahulu!')
    if (activeAllocations.length === 0) return alert('Pilih minimal 1 faktur dan masukkan nominal pembayaran!')
    if (!useSupplierCredit && !accountId) return alert('Pilih akun Kas / Bank pengirim!')
    if (useSupplierCredit && totalAllocated > creditBalance) {
      return alert(`Total pembayaran melebihi saldo kredit pemasok (${formatIDR(creditBalance)})!`)
    }
    if (totalWriteOff !== 0 && !writeOffAccountId) {
      return alert('Pilih akun selisih / write-off!')
    }

    for (const x of activeAllocations) {
      if (x.amount + x.writeOff > x.bill.remaining) {
        return alert(
          `Nominal untuk ${x.bill.purchase_number} (${formatIDR(x.amount + x.writeOff)}) melebihi sisa tagihan (${formatIDR(x.bill.remaining)})!`
        )
      }
    }

    isSubmittingRef.current = true
    setSaving(true)
    try {
      const res = await fetch('/api/purchases/payments', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-business-id': businessId
        },
        body: JSON.stringify({
          business_id: businessId,
          supplier_id: supplierId,
          contact_id: creditContactId,
          date,
          payment_method_account_id: useSupplierCredit ? null : accountId,
          use_supplier_credit: useSupplierCredit,
          reference_number: referenceNumber.trim() || null,
          notes: notes.trim() || null,
          idempotency_key: idempotencyKeyRef.current,
          allocations: activeAllocations.map(x => ({
            purchase_id: x.bill.id,
            amount: x.amount,
            write_off_amount: x.writeOff,
            write_off_account_id: x.writeOff !== 0 ? writeOffAccountId : null
          }))
        })
      })

      const data = await res.json().catch(() => null)
      if (!res.ok) {
        throw new Error(data?.error || 'Gagal menyimpan pembayaran')
      }

      const selectedSupplier = suppliers.find(s => s.id === supplierId)
      const selectedAcc = paymentAccounts.find(a => a.id === accountId)

      const optimisticBatch: PurchasePaymentBatchItem = {
        id: data.batch_id,
        record_type: 'batch',
        payment_number: data.payment_number,
        supplier_id: supplierId,
        supplier_name: selectedSupplier?.name || 'Pemasok',
        supplier_phone: selectedSupplier?.phone || null,
        date,
        payment_method_account_id: useSupplierCredit ? null : accountId,
        account_code: selectedAcc?.code || null,
        account_name: useSupplierCredit ? 'Kredit Pemasok (105200)' : selectedAcc?.name || 'Kas / Bank',
        is_supplier_credit: useSupplierCredit,
        total_amount: totalAllocated,
        active_amount: totalAllocated,
        voided_amount: 0,
        total_write_off: totalWriteOff,
        reference_number: referenceNumber.trim() || null,
        attachment_url: null,
        notes: notes.trim() || null,
        status: 'posted',
        voided_at: null,
        void_reason: null,
        created_at: new Date().toISOString(),
        allocations: (data.payments || []).map((p: any) => {
          const bill = bills.find(b => b.id === p.purchase_id)
          return {
            id: p.id,
            purchase_id: p.purchase_id,
            purchase_number: p.purchase_number || bill?.purchase_number || '-',
            purchase_date: bill?.date || null,
            purchase_grand_total: bill?.grand_total || 0,
            transaction_id: p.transaction_id || null,
            reversal_transaction_id: null,
            amount: Number(p.amount || 0),
            write_off_amount: Number(p.write_off_amount || 0),
            is_advance: bill?.receipt_status === 'none',
            is_supplier_credit: useSupplierCredit,
            status: 'posted',
            voided_at: null,
            void_reason: null
          }
        })
      }

      // 0ms Optimistic Upsert into /purchases/payments cache & /purchases cache
      upsertPaymentBatchInCache(businessId, optimisticBatch, data.updated_purchases)
      setSavedBatch(optimisticBatch)
    } catch (err: unknown) {
      alert(err instanceof Error ? err.message : 'Gagal menyimpan pembayaran')
    } finally {
      isSubmittingRef.current = false
      setSaving(false)
    }
  }

  const handleCopySuccessWa = async () => {
    if (!savedBatch) return
    const lines = [
      `*BUKTI PEMBAYARAN*`,
      `No: ${savedBatch.payment_number}`,
      `Tanggal: ${formatDateID(savedBatch.date)}`,
      `Pemasok: ${savedBatch.supplier_name}`,
      `Metode: ${savedBatch.account_name}`,
      ...(savedBatch.reference_number ? [`Ref: ${savedBatch.reference_number}`] : []),
      ``,
      `*Rincian Faktur:*`,
      ...savedBatch.allocations.map(a => `- ${a.purchase_number}: ${formatIDR(a.amount)}`),
      ``,
      `*Total Dibayar: ${formatIDR(savedBatch.total_amount)}*`
    ]
    try {
      await navigator.clipboard.writeText(lines.join('\n'))
      setCopiedWa(true)
      setTimeout(() => setCopiedWa(false), 2000)
    } catch {
      alert('Gagal menyalin teks')
    }
  }

  return (
    <PageLayout
      title={savedBatch ? 'Bukti Pembayaran Tersimpan' : 'Catat Pembayaran Pembelian'}
      description={
        savedBatch
          ? `${savedBatch.payment_number} · ${savedBatch.supplier_name}`
          : 'Bayar 1 atau beberapa faktur pemasok sekaligus dalam 1 bukti transfer'
      }
      width="xl"
    >
      {savedBatch ? (
        /* Non-Modal Inline Receipt View (Visibility of System Status + Recognition over Recall) */
        <div className="space-y-5 max-w-2xl mx-auto">
          <div className="rounded-xl border border-emerald-200 bg-emerald-50/70 p-4 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-full bg-emerald-100 text-emerald-700 flex items-center justify-center shrink-0">
                <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="m4.5 12.75 6 6 9-13.5" />
                </svg>
              </div>
              <div>
                <h2 className="text-sm font-semibold text-emerald-900">Pembayaran Berhasil Dicatat</h2>
                <p className="text-xs text-emerald-700 mt-0.5">
                  Jurnal buku besar dan sisa tagihan faktur telah diperbarui otomatis.
                </p>
              </div>
            </div>
            <span className="px-2.5 py-1 rounded-full text-xs font-semibold bg-white text-emerald-700 border border-emerald-200">
              {savedBatch.payment_number}
            </span>
          </div>

          <div className="bg-white border border-slate-200/90 rounded-xl shadow-2xs overflow-hidden">
            <div className="p-5 border-b border-slate-100 bg-slate-50/60 flex flex-wrap items-center justify-between gap-4">
              <div>
                <div className="text-[11px] font-medium uppercase tracking-wider text-slate-500">Total Dibayar</div>
                <div className="text-2xl font-bold text-slate-900 tabular-nums mt-0.5">
                  {formatIDR(savedBatch.total_amount)}
                </div>
                {savedBatch.total_write_off !== 0 && (
                  <div className="text-xs text-slate-500 mt-0.5 tabular-nums">
                    Termasuk selisih/write-off {formatIDR(savedBatch.total_write_off)}
                  </div>
                )}
              </div>
              <div className="text-right text-xs text-slate-600 space-y-1">
                <div>
                  Tanggal: <span className="font-semibold text-slate-900">{formatDateID(savedBatch.date)}</span>
                </div>
                <div>
                  Pemasok: <span className="font-semibold text-slate-900">{savedBatch.supplier_name}</span>
                </div>
                <div>
                  Sumber Dana: <span className="font-semibold text-slate-900">{savedBatch.account_name}</span>
                </div>
                {savedBatch.reference_number && (
                  <div>
                    Ref: <span className="font-semibold text-slate-900">{savedBatch.reference_number}</span>
                  </div>
                )}
              </div>
            </div>

            <div className="p-5 space-y-4">
              <div>
                <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500 mb-2">
                  Rincian Faktur Dibayar ({savedBatch.allocations.length})
                </h3>
                <div className="border border-slate-200 rounded-lg overflow-hidden">
                  <table className="w-full text-xs">
                    <thead className="bg-slate-50 border-b border-slate-200 text-slate-500">
                      <tr>
                        <th className="text-left py-2.5 px-3 font-medium">No. Faktur</th>
                        <th className="text-right py-2.5 px-3 font-medium">Nominal Dibayar</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {savedBatch.allocations.map(a => (
                        <tr key={a.id}>
                          <td className="py-2.5 px-3 font-medium text-slate-900">{a.purchase_number}</td>
                          <td className="py-2.5 px-3 text-right font-semibold tabular-nums text-slate-900">
                            {formatIDR(a.amount)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              {savedBatch.notes && (
                <div className="text-xs text-slate-600 bg-slate-50 rounded-lg p-3 border border-slate-100">
                  <span className="font-medium text-slate-700">Catatan:</span> {savedBatch.notes}
                </div>
              )}

              <div className="pt-3 border-t border-slate-100 flex flex-wrap items-center justify-between gap-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={handleCopySuccessWa}
                    className="px-3.5 py-2 border border-slate-200 hover:bg-slate-50 text-slate-700 text-xs font-medium rounded-lg cursor-pointer"
                  >
                    {copiedWa ? 'Bukti WA Tersalin!' : 'Salin Bukti WA'}
                  </button>
                  <button
                    type="button"
                    onClick={() => window.print()}
                    className="px-3.5 py-2 border border-slate-200 hover:bg-slate-50 text-slate-700 text-xs font-medium rounded-lg cursor-pointer"
                  >
                    Cetak Bukti
                  </button>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={handleResetForAnother}
                    className="px-4 py-2 bg-[#2563eb] hover:bg-[#1d4ed8] text-white text-xs font-semibold rounded-lg shadow-xs cursor-pointer"
                  >
                    + Catat Pembayaran Lagi
                  </button>
                  <button
                    type="button"
                    onClick={() => router.push('/purchases/payments')}
                    className="px-4 py-2 border border-slate-200 hover:bg-slate-50 text-slate-700 text-xs font-medium rounded-lg cursor-pointer"
                  >
                    Selesai &amp; Kembali
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      ) : (
        <form onSubmit={handleSubmit} className="space-y-5">
          {/* Step 1: Vendor & Payment Info */}
          <div className="bg-white border border-slate-200/90 rounded-xl p-5 shadow-2xs space-y-4">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-500">
              1. Informasi Pemasok &amp; Sumber Dana
            </h2>

            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
              <div className="md:col-span-2">
                <label className={labelCls}>Pemasok *</label>
                <SupplierSelectCombobox
                  suppliers={suppliers}
                  selectedSupplierId={supplierId}
                  onSelectSupplier={id => setSupplierId(id)}
                  placeholder="Cari & pilih pemasok..."
                />
              </div>

              <div>
                <label className={labelCls}>Tanggal Pembayaran *</label>
                <input
                  type="date"
                  required
                  className={inputCls}
                  value={date}
                  onChange={e => setDate(e.target.value)}
                />
              </div>

              <div>
                <label className={labelCls}>Bayar Dari (Kas / Bank) *</label>
                <select
                  required={!useSupplierCredit}
                  disabled={useSupplierCredit}
                  className={inputCls + ' disabled:bg-slate-100 disabled:text-slate-400'}
                  value={accountId}
                  onChange={e => setAccountId(e.target.value)}
                >
                  <option value="">
                    {useSupplierCredit ? 'Kredit Pemasok (105200)' : '-- Pilih Kas / Bank --'}
                  </option>
                  {paymentAccounts.map(a => (
                    <option key={a.id} value={a.id}>
                      {a.name}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {creditBalance > 0 && (
              <label className="flex items-start gap-2.5 p-3.5 rounded-lg border border-emerald-200 bg-emerald-50/70 cursor-pointer">
                <input
                  type="checkbox"
                  checked={useSupplierCredit}
                  onChange={e => {
                    hasUserEditedAllocRef.current = true
                    const checked = e.target.checked
                    setUseSupplierCredit(checked)
                    if (checked) {
                      setShowWriteOff(false)
                      setWriteOffMap({})
                      const maxCap = Math.min(totalOutstanding, creditBalance)
                      setTransferBudget(String(maxCap))
                      handleAutoAllocate(maxCap)
                    }
                  }}
                  className="mt-0.5 rounded border-emerald-400 text-emerald-600"
                />
                <div className="text-xs">
                  <div className="font-semibold text-emerald-900">
                    Gunakan Saldo Kredit Pemasok (Tersedia: {formatIDR(creditBalance)})
                  </div>
                  <div className="text-[11px] text-emerald-700 mt-0.5">
                    Potong tagihan langsung dari saldo retur pemasok (105200) tanpa mengeluarkan Kas/Bank.
                  </div>
                </div>
              </label>
            )}

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <label className={labelCls}>No. Referensi Transfer / Giro (Opsional)</label>
                <input
                  type="text"
                  className={inputCls}
                  placeholder="Contoh: TRF-BCA-882910"
                  value={referenceNumber}
                  onChange={e => setReferenceNumber(e.target.value)}
                />
              </div>
              <div>
                <label className={labelCls}>Catatan (Opsional)</label>
                <input
                  type="text"
                  className={inputCls}
                  placeholder="Catatan internal atau keterangan pelunasan"
                  value={notes}
                  onChange={e => setNotes(e.target.value)}
                />
              </div>
            </div>
          </div>

          {/* Step 2: Bill Allocation (Zoho Auto-FIFO + Manual Override) */}
          <div
            onChangeCapture={() => {
              hasUserEditedAllocRef.current = true
            }}
            className="bg-white border border-slate-200/90 rounded-xl shadow-2xs overflow-hidden"
          >
            <div className="px-5 py-4 border-b border-slate-100 flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-500">
                  2. Alokasi Tagihan Belum Lunas
                </h2>
                {supplierId && bills.length > 0 && (
                  <p className="text-[11.5px] text-slate-500 mt-0.5 tabular-nums">
                    {bills.length} faktur belum lunas · Total sisa hutang{' '}
                    <span className="font-semibold text-slate-800">{formatIDR(totalOutstanding)}</span>
                  </p>
                )}
              </div>

              {supplierId && bills.length > 0 && (
                <div className="flex flex-wrap items-center gap-2">
                  <div className="flex items-center gap-1.5">
                    <input
                      type="number"
                      min="0"
                      placeholder="Nominal transfer (Rp)"
                      value={transferBudget}
                      onChange={e => setTransferBudget(e.target.value)}
                      className="w-44 px-3 py-1.5 text-xs border border-slate-200 rounded-md text-right tabular-nums outline-none focus:border-blue-500"
                    />
                    <button
                      type="button"
                      onClick={() => handleAutoAllocate()}
                      className="px-3 py-1.5 text-xs font-medium bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-md cursor-pointer"
                    >
                      Alokasi Otomatis
                    </button>
                  </div>
                  <button
                    type="button"
                    onClick={handlePayAllFull}
                    className="px-3 py-1.5 text-xs font-semibold bg-blue-50 hover:bg-blue-100 text-blue-700 border border-blue-200 rounded-md cursor-pointer"
                  >
                    Lunasi Semua
                  </button>
                </div>
              )}
            </div>

            {!supplierId ? (
              <div className="p-10 text-center text-xs text-slate-400">
                Pilih pemasok di atas untuk menampilkan daftar faktur yang belum lunas.
              </div>
            ) : billsLoading ? (
              <div className="p-10 text-center text-xs text-slate-400">Memuat tagihan pemasok...</div>
            ) : bills.length === 0 ? (
              <div className="p-10 text-center space-y-1">
                <div className="text-sm font-medium text-emerald-700">Tidak ada tagihan belum lunas</div>
                <p className="text-xs text-slate-400">Seluruh faktur pembelian untuk pemasok ini sudah lunas.</p>
              </div>
            ) : (
              <>
                <div className="overflow-x-auto">
                  <table className="w-full text-xs min-w-[640px]">
                    <thead className="bg-slate-50 border-b border-slate-200 text-slate-500">
                      <tr>
                        <th className="w-10 py-3 px-4 text-center">
                          <input
                            type="checkbox"
                            checked={bills.length > 0 && activeAllocations.length === bills.length}
                            onChange={e => (e.target.checked ? handlePayAllFull() : setAllocMap({}))}
                            className="rounded border-slate-300 text-blue-600"
                          />
                        </th>
                        <th className="text-left py-3 px-3 font-medium">No. Faktur</th>
                        <th className="text-left py-3 px-3 font-medium">Tanggal / Tempo</th>
                        <th className="text-right py-3 px-3 font-medium">Total Faktur</th>
                        <th className="text-right py-3 px-3 font-medium">Sisa Tagihan</th>
                        <th className="text-right py-3 px-4 font-medium w-44">Nominal Dibayar (Rp)</th>
                        {showWriteOff && !useSupplierCredit && (
                          <th className="text-right py-3 px-4 font-medium w-36">Selisih (+/-)</th>
                        )}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {bills.map(b => {
                        const val = allocMap[b.id] || ''
                        const checked = Number(val) > 0
                        return (
                          <tr key={b.id} className={checked ? 'bg-blue-50/30' : 'hover:bg-slate-50/60'}>
                            <td className="py-3 px-4 text-center">
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={e => toggleBillCheck(b, e.target.checked)}
                                className="rounded border-slate-300 text-blue-600 cursor-pointer"
                              />
                            </td>
                            <td className="py-3 px-3">
                              <div className="font-semibold text-slate-900">{b.purchase_number}</div>
                              {b.supplier_reference && (
                                <div className="text-[11px] text-slate-400">Ref: {b.supplier_reference}</div>
                              )}
                              {b.returned_payable_amount > 0 && (
                                <div className="text-[10.5px] text-emerald-700">
                                  Potongan retur: {formatIDR(b.returned_payable_amount)}
                                </div>
                              )}
                            </td>
                            <td className="py-3 px-3 whitespace-nowrap">
                              <div className="text-slate-700">{formatDateID(b.date)}</div>
                              {b.due_date && (
                                <div className={`text-[11px] ${b.is_overdue ? 'text-rose-600 font-semibold' : 'text-slate-400'}`}>
                                  Tempo: {formatDateID(b.due_date)}
                                  {b.is_overdue ? ' (Lewat)' : ''}
                                </div>
                              )}
                            </td>
                            <td className="py-3 px-3 text-right tabular-nums text-slate-600">
                              {formatIDR(b.grand_total)}
                            </td>
                            <td className="py-3 px-3 text-right tabular-nums font-semibold text-rose-600">
                              {formatIDR(b.remaining)}
                            </td>
                            <td className="py-3 px-4 text-right">
                              <input
                                type="number"
                                min="0"
                                max={b.remaining}
                                placeholder="0"
                                value={val}
                                onFocus={e => e.currentTarget.select()}
                                onChange={e =>
                                  setAllocMap(prev => ({
                                    ...prev,
                                    [b.id]: e.target.value
                                  }))
                                }
                                className="w-full px-2.5 py-1.5 border border-slate-200 rounded-md text-right tabular-nums text-xs bg-white outline-none focus:border-blue-500"
                              />
                            </td>
                            {showWriteOff && !useSupplierCredit && (
                              <td className="py-3 px-4 text-right">
                                <input
                                  type="number"
                                  placeholder="0"
                                  value={writeOffMap[b.id] || ''}
                                  onFocus={e => e.currentTarget.select()}
                                  onChange={e =>
                                    setWriteOffMap(prev => ({
                                      ...prev,
                                      [b.id]: e.target.value
                                    }))
                                  }
                                  className="w-full px-2.5 py-1.5 border border-slate-200 rounded-md text-right tabular-nums text-xs bg-white outline-none focus:border-blue-500"
                                />
                              </td>
                            )}
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>

                {/* Optional Write-off Drawer */}
                {!useSupplierCredit && (
                  <div className="px-5 py-3 border-t border-slate-100 bg-slate-50/50 space-y-3">
                    <label className="inline-flex items-center gap-2 text-xs text-slate-600 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={showWriteOff}
                        onChange={e => {
                          setShowWriteOff(e.target.checked)
                          if (!e.target.checked) {
                            setWriteOffMap({})
                            setWriteOffAccountId('')
                          }
                        }}
                        className="rounded border-slate-300 text-blue-600"
                      />
                      <span>Ada selisih pembulatan / potongan cepat (Write-off)?</span>
                    </label>

                    {showWriteOff && totalWriteOff !== 0 && (
                      <div className="max-w-md">
                        <label className={labelCls}>Akun Selisih / Write-off *</label>
                        <select
                          required
                          className={inputCls}
                          value={writeOffAccountId}
                          onChange={e => setWriteOffAccountId(e.target.value)}
                        >
                          <option value="">-- Pilih Akun Selisih --</option>
                          {accounts.map(a => (
                            <option key={a.id} value={a.id}>
                              ({a.code}) {a.name}
                            </option>
                          ))}
                        </select>
                      </div>
                    )}
                  </div>
                )}
              </>
            )}
          </div>

          {/* Sticky Summary & Submit Footer */}
          <div className="bg-white border border-slate-200/90 rounded-xl p-4 shadow-2xs flex flex-wrap items-center justify-between gap-4">
            <div className="space-y-0.5">
              <div className="text-xs text-slate-500">
                Total Pembayaran ({activeAllocations.length} faktur dipilih)
              </div>
              <div className="text-xl font-bold text-slate-900 tabular-nums">{formatIDR(totalAllocated)}</div>
              {totalWriteOff !== 0 && (
                <div className="text-[11px] text-slate-500 tabular-nums">
                  + Selisih/Write-off: {formatIDR(totalWriteOff)}
                </div>
              )}
            </div>

            <div className="flex items-center gap-2.5">
              <button
                type="button"
                onClick={() => router.push('/purchases/payments')}
                className="px-4 py-2 text-xs font-medium text-slate-600 border border-slate-200 rounded-lg hover:bg-slate-50 cursor-pointer"
              >
                Batal
              </button>
              <button
                type="submit"
                disabled={saving || activeAllocations.length === 0}
                className="px-5 py-2 bg-[#2563eb] hover:bg-[#1d4ed8] text-white text-xs font-semibold rounded-lg shadow-xs disabled:opacity-50 cursor-pointer"
              >
                {saving ? 'Menyimpan...' : 'Simpan Pembayaran'}
              </button>
            </div>
          </div>
        </form>
      )}
    </PageLayout>
  )
}

export default function NewPurchasePaymentPage() {
  return (
    <Suspense fallback={<div className="p-8 text-xs text-slate-400">Memuat form pembayaran...</div>}>
      <NewPurchasePaymentFormInner />
    </Suspense>
  )
}
