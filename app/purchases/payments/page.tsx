"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import { PageLayout } from '@/components/ui/PageLayout'
import { FullScreenModal } from '@/components/ui/FullScreenModal'
import { useUserContext } from '@/components/UserContext'
import { formatIDR } from '@/app/purchases/lib/purchaseTypes'
import { subscribePurchasesSync } from '@/app/purchases/lib/purchaseCache'
import {
  getCachedPaymentsList,
  getCachedPaymentSummary,
  getCachedUnpaidVendors,
  setCachedPaymentsList,
  setCachedPaymentSummary,
  setCachedUnpaidVendors,
  subscribePurchasePaymentsSync,
  upsertPaymentBatchInCache
} from './lib/paymentCache'
import {
  PAYMENT_STATUS_VIEWS,
  type PaymentStatusView,
  type PurchasePaymentBatchItem,
  type PurchasePaymentSummary,
  type UnpaidVendorGroup
} from './lib/paymentTypes'
import { PaymentDetailPane } from './components/PaymentDetailPane'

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

export default function PurchasePaymentsPage() {
  const { activeBusiness } = useUserContext()
  const businessId = activeBusiness?.id || null

  const [activeTab, setActiveTab] = useState<'history' | 'unpaid'>('history')
  const [statusView, setStatusView] = useState<PaymentStatusView>('all')
  const [search, setSearch] = useState('')
  const [debouncedSearch, setDebouncedSearch] = useState('')
  const [page, setPage] = useState(1)
  const limit = 25

  const [items, setItems] = useState<PurchasePaymentBatchItem[]>([])
  const [totalCount, setTotalCount] = useState(0)
  const [canVoid, setCanVoid] = useState(false)
  const [loading, setLoading] = useState(true)
  const [summary, setSummary] = useState<PurchasePaymentSummary>({
    paidThisMonth: 0,
    totalPayable: 0,
    overdueAmount: 0,
    overdueCount: 0,
    totalSupplierCredit: 0
  })

  const [unpaidVendors, setUnpaidVendors] = useState<UnpaidVendorGroup[]>([])
  const [unpaidLoading, setUnpaidLoading] = useState(false)
  const [unpaidSearch, setUnpaidSearch] = useState('')

  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [isDesktop, setIsDesktop] = useState(true)
  const hasHydratedRef = useRef(false)

  useEffect(() => {
    const mq = window.matchMedia('(min-width: 1024px)')
    const sync = () => setIsDesktop(mq.matches)
    sync()
    mq.addEventListener('change', sync)
    return () => mq.removeEventListener('change', sync)
  }, [])

  useEffect(() => {
    const t = setTimeout(() => {
      setDebouncedSearch(search)
      setPage(1)
    }, 220)
    return () => clearTimeout(t)
  }, [search])

  const cacheKey = useMemo(
    () => `${statusView}_p${page}_q${debouncedSearch.trim().toLowerCase()}`,
    [statusView, page, debouncedSearch]
  )

  // 0ms Instant Cache Hydration on mount / filter change
  useEffect(() => {
    if (!businessId) return
    const cachedList = getCachedPaymentsList(businessId, cacheKey)
    const cachedSum = getCachedPaymentSummary(businessId)
    if (cachedSum) setSummary(cachedSum)
    if (cachedList) {
      setItems(cachedList.data)
      setTotalCount(cachedList.totalCount)
      if (typeof cachedList.canVoid === 'boolean') setCanVoid(cachedList.canVoid)
      setLoading(false)
      hasHydratedRef.current = true
    }
  }, [businessId, cacheKey])

  const fetchPayments = useCallback(
    async (silent = false) => {
      if (!businessId) return
      const cached = getCachedPaymentsList(businessId, cacheKey)
      if (!silent && !cached) setLoading(true)
      try {
        const params = new URLSearchParams({
          business_id: businessId,
          status: statusView,
          page: String(page),
          limit: String(limit),
          includeSummary: '1'
        })
        if (debouncedSearch.trim()) params.set('search', debouncedSearch.trim())

        const res = await fetch(`/api/purchases/payments?${params.toString()}`, {
          headers: { 'x-business-id': businessId }
        })
        const json = await res.json().catch(() => null)
        if (!res.ok) throw new Error(json?.error || 'Gagal memuat pembayaran pembelian')

        const rows: PurchasePaymentBatchItem[] = json.data || []
        const count = Number(json.totalCount || 0)
        setItems(rows)
        setTotalCount(count)
        setCanVoid(Boolean(json.canVoid))
        setCachedPaymentsList(businessId, cacheKey, rows, count, Boolean(json.canVoid))

        if (json.summary) {
          setSummary(json.summary)
          setCachedPaymentSummary(businessId, json.summary)
        }
      } catch (err) {
        console.error('fetchPayments error:', err)
      } finally {
        setLoading(false)
      }
    },
    [businessId, cacheKey, statusView, page, debouncedSearch]
  )

  const fetchUnpaidVendors = useCallback(
    async (silent = false) => {
      if (!businessId) return
      const cached = getCachedUnpaidVendors(businessId)
      if (cached) {
        setUnpaidVendors(cached.vendors)
        setUnpaidLoading(false)
      } else if (!silent) {
        setUnpaidLoading(true)
      }
      try {
        const res = await fetch(
          `/api/purchases/payments?mode=unpaid_by_vendor&business_id=${encodeURIComponent(businessId)}`,
          { headers: { 'x-business-id': businessId } }
        )
        const json = await res.json().catch(() => null)
        if (res.ok && Array.isArray(json?.vendors)) {
          setUnpaidVendors(json.vendors)
          setCachedUnpaidVendors(businessId, json.vendors, json.today || '')
        }
      } catch (err) {
        console.error('fetchUnpaidVendors error:', err)
      } finally {
        setUnpaidLoading(false)
      }
    },
    [businessId]
  )

  useEffect(() => {
    if (!businessId) return
    fetchPayments(hasHydratedRef.current)
  }, [businessId, fetchPayments])

  useEffect(() => {
    if (!businessId || activeTab !== 'unpaid') return
    fetchUnpaidVendors(false)
  }, [businessId, activeTab, fetchUnpaidVendors])

  // Reactive cross-tab & cross-module sync (BroadcastChannel)
  useEffect(() => {
    if (!businessId) return
    const refresh = () => {
      fetchPayments(true)
      if (activeTab === 'unpaid') fetchUnpaidVendors(true)
    }
    const unsubPay = subscribePurchasePaymentsSync(businessId, refresh)
    const unsubPur = subscribePurchasesSync(businessId, refresh)
    return () => {
      unsubPay()
      unsubPur()
    }
  }, [businessId, activeTab, fetchPayments, fetchUnpaidVendors])

  const selectedItem = useMemo(
    () => (selectedId ? items.find(x => x.id === selectedId) || null : null),
    [items, selectedId]
  )

  const filteredUnpaidVendors = useMemo(() => {
    const q = unpaidSearch.trim().toLowerCase()
    if (!q) return unpaidVendors
    return unpaidVendors.filter(
      v =>
        v.supplier_name.toLowerCase().includes(q) ||
        v.bills.some(b => b.purchase_number.toLowerCase().includes(q))
    )
  }, [unpaidVendors, unpaidSearch])

  const totalPages = Math.max(1, Math.ceil(totalCount / limit))

  const handleVoided = (updatedItem: PurchasePaymentBatchItem, updatedPurchases?: any[]) => {
    if (businessId) {
      upsertPaymentBatchInCache(businessId, updatedItem, updatedPurchases)
    }
    setItems(prev => prev.map(x => (x.id === updatedItem.id ? updatedItem : x)))
    fetchPayments(true)
  }

  const businessName = activeBusiness?.name || 'Bisnis'

  const kpis = [
    {
      label: 'Dibayar Bulan Ini',
      value: summary.paidThisMonth,
      sub: 'Kas & Bank keluar aktif',
      labelTone: 'text-emerald-600',
      valueTone: 'text-emerald-700',
      onClick: undefined
    },
    {
      label: 'Total Hutang Aktif',
      value: summary.totalPayable,
      sub: 'Lihat per pemasok ›',
      labelTone: 'text-blue-600',
      valueTone: 'text-blue-800',
      onClick: () => setActiveTab('unpaid')
    },
    {
      label: 'Jatuh Tempo',
      value: summary.overdueAmount,
      sub: `${summary.overdueCount} faktur lewat tempo`,
      labelTone: 'text-rose-600',
      valueTone: 'text-rose-700',
      onClick: () => setActiveTab('unpaid')
    },
    {
      label: 'Saldo Kredit Pemasok',
      value: summary.totalSupplierCredit,
      sub: 'Siap dipotong ke faktur (105200)',
      labelTone: 'text-indigo-600',
      valueTone: 'text-indigo-700',
      onClick: () => {
        setActiveTab('history')
        setStatusView('credit')
        setPage(1)
      }
    }
  ]

  return (
    <PageLayout
      title="Pembayaran Pembelian"
      showBackButton={false}
      width="full"
      actions={
        <div className="flex items-center gap-2 w-full sm:w-auto">
          <Link
            href="/purchases/payments/new"
            className="flex-1 sm:flex-initial inline-flex items-center justify-center gap-1.5 px-4 py-2 bg-[#2563eb] hover:bg-[#1d4ed8] text-white font-medium text-[13px] rounded-md shadow-xs transition-colors"
          >
            <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
              <path strokeLinecap="round" strokeLinejoin="round" d="M12 5v14M5 12h14" />
            </svg>
            <span>Catat Pembayaran</span>
          </Link>
        </div>
      }
    >
      <div className="w-full max-w-full min-w-0 space-y-4">
        {/* Zoho/Purchase-style segmented KPI bar */}
        <div className="bg-white border border-slate-200 rounded-lg grid grid-cols-2 xl:grid-cols-4 divide-y xl:divide-y-0 xl:divide-x divide-slate-200 overflow-hidden">
          {kpis.map((k, idx) => {
            const formattedVal = formatIDR(k.value || 0)
            return (
              <button
                key={k.label}
                type="button"
                onClick={k.onClick}
                disabled={!k.onClick}
                className={`p-3.5 xl:p-4 text-left hover:bg-slate-50 transition-colors disabled:hover:bg-white cursor-pointer disabled:cursor-default min-w-0 overflow-hidden ${
                  idx % 2 === 1 ? 'border-l border-slate-200 xl:border-l-0' : ''
                }`}
              >
                <div className={`text-[11px] font-semibold uppercase tracking-wider truncate ${k.labelTone}`}>
                  {k.label}
                </div>
                <div title={formattedVal} className={`text-base xl:text-lg font-bold tabular-nums mt-1 truncate ${k.valueTone}`}>
                  {formattedVal}
                </div>
                <div className="text-[11px] text-slate-400 mt-0.5 truncate">{k.sub}</div>
              </button>
            )
          })}
        </div>

        {/* Mode Switcher Tabs */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200">
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => setActiveTab('history')}
              className={`px-4 py-2.5 text-xs font-semibold border-b-2 transition-colors cursor-pointer ${
                activeTab === 'history'
                  ? 'border-blue-600 text-blue-600'
                  : 'border-transparent text-slate-500 hover:text-slate-800'
              }`}
            >
              Riwayat Pembayaran
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('unpaid')}
              className={`px-4 py-2.5 text-xs font-semibold border-b-2 transition-colors cursor-pointer ${
                activeTab === 'unpaid'
                  ? 'border-blue-600 text-blue-600'
                  : 'border-transparent text-slate-500 hover:text-slate-800'
              }`}
            >
              Belum Lunas per Pemasok
            </button>
          </div>
        </div>

        {/* TAB 1: PAYMENT HISTORY (Zoho Master-Detail Split View) */}
        {activeTab === 'history' && (
          <div className="space-y-4">
            {/* Toolbar */}
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-2">
                <select
                  value={statusView}
                  onChange={e => {
                    setStatusView(e.target.value as PaymentStatusView)
                    setPage(1)
                  }}
                  className="px-3 py-2 text-xs font-medium bg-white border border-slate-200 rounded-lg text-slate-700 outline-none focus:border-blue-500"
                >
                  {PAYMENT_STATUS_VIEWS.map(v => (
                    <option key={v.key} value={v.key}>
                      {v.label}
                    </option>
                  ))}
                </select>
              </div>
              <div className="w-full sm:w-72">
                <input
                  type="search"
                  value={search}
                  onChange={e => setSearch(e.target.value)}
                  placeholder="Cari no. bayar, pemasok, faktur, ref..."
                  className="w-full px-3 py-2 text-xs bg-white border border-slate-200 rounded-lg outline-none focus:ring-2 focus:ring-blue-500/15 focus:border-blue-500"
                />
              </div>
            </div>

            <div
              className={
                selectedItem && isDesktop
                  ? 'grid grid-cols-[360px_minmax(0,1fr)] gap-5 items-start'
                  : 'block'
              }
            >
              {/* Master List Card */}
              <div className="bg-white border border-slate-200/90 rounded-xl shadow-2xs overflow-hidden min-w-0">
                {loading && items.length === 0 ? (
                  <div className="p-10 text-center text-xs text-slate-400">Memuat riwayat pembayaran...</div>
                ) : items.length === 0 ? (
                  <div className="p-10 text-center space-y-3">
                    <div className="text-sm font-medium text-slate-700">Belum ada pembayaran pembelian</div>
                    <p className="text-xs text-slate-400 max-w-sm mx-auto">
                      Catat pelunasan 1 faktur atau gabungkan beberapa faktur pemasok dalam 1 bukti transfer.
                    </p>
                    <Link
                      href="/purchases/payments/new"
                      className="inline-flex items-center px-3.5 py-2 bg-[#2563eb] hover:bg-[#1d4ed8] text-white text-xs font-medium rounded-lg"
                    >
                      + Catat Pembayaran Pertama
                    </Link>
                  </div>
                ) : selectedItem && isDesktop ? (
                  /* Compact Master List in Split View */
                  <div className="divide-y divide-slate-100 max-h-[calc(100vh-14rem)] overflow-y-auto">
                    {items.map(item => {
                      const active = item.id === selectedId
                      return (
                        <button
                          key={item.id}
                          type="button"
                          onClick={() => setSelectedId(item.id)}
                          className={`w-full text-left px-4 py-3 transition-colors cursor-pointer ${
                            active ? 'bg-blue-50/80 border-l-2 border-l-blue-600' : 'hover:bg-slate-50'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-xs font-semibold text-slate-900 truncate">{item.supplier_name}</span>
                            <span
                              className={`text-xs font-semibold tabular-nums shrink-0 ${
                                item.status === 'void' ? 'text-slate-400 line-through' : 'text-slate-900'
                              }`}
                            >
                              {formatIDR(item.status === 'void' ? item.total_amount : item.active_amount)}
                            </span>
                          </div>
                          <div className="flex items-center justify-between gap-2 mt-1 text-[11px] text-slate-500">
                            <span className="truncate">
                              {item.payment_number} · {item.allocations.length} Faktur
                            </span>
                            <span className="shrink-0">{formatDateID(item.date)}</span>
                          </div>
                        </button>
                      )
                    })}
                  </div>
                ) : (
                  /* Full Table (Desktop) & Cards (Mobile) */
                  <>
                    <div className="hidden md:block overflow-x-auto">
                      <table className="w-full text-xs">
                        <thead className="bg-slate-50 border-b border-slate-200 text-slate-500">
                          <tr>
                            <th className="text-left py-3 px-4 font-medium">Tanggal</th>
                            <th className="text-left py-3 px-4 font-medium">No. Bukti</th>
                            <th className="text-left py-3 px-4 font-medium">Pemasok</th>
                            <th className="text-left py-3 px-4 font-medium">Faktur</th>
                            <th className="text-left py-3 px-4 font-medium">Sumber Dana</th>
                            <th className="text-left py-3 px-4 font-medium">Status</th>
                            <th className="text-right py-3 px-4 font-medium">Nominal</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {items.map(item => (
                            <tr
                              key={item.id}
                              onClick={() => setSelectedId(item.id)}
                              className="hover:bg-slate-50/80 cursor-pointer transition-colors"
                            >
                              <td className="py-3 px-4 text-slate-600 whitespace-nowrap">{formatDateID(item.date)}</td>
                              <td className="py-3 px-4 font-semibold text-blue-600 whitespace-nowrap">
                                {item.payment_number}
                                {item.reference_number && (
                                  <div className="text-[10.5px] font-normal text-slate-400">Ref: {item.reference_number}</div>
                                )}
                              </td>
                              <td className="py-3 px-4 font-medium text-slate-900">{item.supplier_name}</td>
                              <td className="py-3 px-4 text-slate-600">
                                {item.allocations.length === 1
                                  ? item.allocations[0].purchase_number
                                  : `${item.allocations.length} Faktur`}
                              </td>
                              <td className="py-3 px-4 text-slate-600">{item.account_name}</td>
                              <td className="py-3 px-4">
                                {item.status === 'void' ? (
                                  <span className="px-2 py-0.5 rounded-full text-[11px] font-medium bg-rose-50 text-rose-700 border border-rose-200">
                                    Void
                                  </span>
                                ) : item.status === 'partial_void' ? (
                                  <span className="px-2 py-0.5 rounded-full text-[11px] font-medium bg-amber-50 text-amber-700 border border-amber-200">
                                    Sebagian Void
                                  </span>
                                ) : (
                                  <span className="px-2 py-0.5 rounded-full text-[11px] font-medium bg-emerald-50 text-emerald-700 border border-emerald-200">
                                    Tercatat
                                  </span>
                                )}
                              </td>
                              <td
                                className={`py-3 px-4 text-right font-semibold tabular-nums whitespace-nowrap ${
                                  item.status === 'void' ? 'text-slate-400 line-through' : 'text-slate-900'
                                }`}
                              >
                                {formatIDR(item.status === 'void' ? item.total_amount : item.active_amount)}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>

                    {/* Mobile Cards */}
                    <div className="md:hidden divide-y divide-slate-100">
                      {items.map(item => (
                        <button
                          key={item.id}
                          type="button"
                          onClick={() => setSelectedId(item.id)}
                          className="w-full text-left p-4 hover:bg-slate-50 space-y-1.5 cursor-pointer"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-xs font-semibold text-blue-600">{item.payment_number}</span>
                            <span
                              className={`text-sm font-bold tabular-nums ${
                                item.status === 'void' ? 'text-slate-400 line-through' : 'text-slate-900'
                              }`}
                            >
                              {formatIDR(item.status === 'void' ? item.total_amount : item.active_amount)}
                            </span>
                          </div>
                          <div className="text-xs font-medium text-slate-800">{item.supplier_name}</div>
                          <div className="flex items-center justify-between text-[11px] text-slate-500">
                            <span>
                              {formatDateID(item.date)} · {item.account_name}
                            </span>
                            <span>{item.allocations.length} Faktur</span>
                          </div>
                        </button>
                      ))}
                    </div>
                  </>
                )}

                {/* Pagination */}
                {totalPages > 1 && (
                  <div className="px-4 py-3 border-t border-slate-100 flex items-center justify-between text-xs text-slate-500">
                    <span>
                      Hal {page} / {totalPages} ({totalCount} data)
                    </span>
                    <div className="flex gap-1.5">
                      <button
                        type="button"
                        disabled={page <= 1}
                        onClick={() => setPage(p => Math.max(1, p - 1))}
                        className="px-2.5 py-1 border border-slate-200 rounded-md disabled:opacity-40 cursor-pointer"
                      >
                        Sebelumnya
                      </button>
                      <button
                        type="button"
                        disabled={page >= totalPages}
                        onClick={() => setPage(p => Math.min(totalPages, p + 1))}
                        className="px-2.5 py-1 border border-slate-200 rounded-md disabled:opacity-40 cursor-pointer"
                      >
                        Berikutnya
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {/* Desktop Split View Detail Pane */}
              {selectedItem && isDesktop && (
                <PaymentDetailPane
                  item={selectedItem}
                  businessId={businessId}
                  businessName={businessName}
                  canVoid={canVoid}
                  onClose={() => setSelectedId(null)}
                  onVoided={handleVoided}
                />
              )}
            </div>
          </div>
        )}

        {/* TAB 2: UNPAID BILLS GROUPED BY VENDOR */}
        {activeTab === 'unpaid' && (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="text-xs text-slate-500">
                Pilih pemasok untuk langsung melunasi satu atau beberapa faktur sekaligus dalam 1 bukti transfer.
              </p>
              <div className="w-full sm:w-72">
                <input
                  type="search"
                  value={unpaidSearch}
                  onChange={e => setUnpaidSearch(e.target.value)}
                  placeholder="Cari nama pemasok atau no. faktur..."
                  className="w-full px-3 py-2 text-xs bg-white border border-slate-200 rounded-lg outline-none focus:ring-2 focus:ring-blue-500/15 focus:border-blue-500"
                />
              </div>
            </div>

            {unpaidLoading && unpaidVendors.length === 0 ? (
              <div className="bg-white border border-slate-200 rounded-xl p-10 text-center text-xs text-slate-400">
                Memuat daftar hutang per pemasok...
              </div>
            ) : filteredUnpaidVendors.length === 0 ? (
              <div className="bg-white border border-slate-200 rounded-xl p-10 text-center space-y-2">
                <div className="text-sm font-semibold text-emerald-700">Semua tagihan pembelian lunas</div>
                <p className="text-xs text-slate-500">Tidak ada faktur pembelian yang belum dibayar saat ini.</p>
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
                {filteredUnpaidVendors.map(v => (
                  <div
                    key={v.supplier_id || v.supplier_name}
                    className="bg-white border border-slate-200/90 rounded-xl p-4 shadow-2xs flex flex-col justify-between gap-4 min-w-0"
                  >
                    <div className="space-y-2">
                      <div className="flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="text-sm font-semibold text-slate-900 truncate">{v.supplier_name}</div>
                          <div className="text-[11px] text-slate-500 mt-0.5">
                            {v.bill_count} faktur belum lunas
                            {v.nearest_due_date ? ` · Tempo terdekat ${formatDateID(v.nearest_due_date)}` : ''}
                          </div>
                        </div>
                        {v.overdue_count > 0 && (
                          <span className="shrink-0 px-2 py-0.5 rounded-full text-[10.5px] font-semibold bg-rose-50 text-rose-700 border border-rose-200">
                            {v.overdue_count} Jatuh Tempo
                          </span>
                        )}
                      </div>

                      <div className="pt-2 border-t border-slate-100 flex items-baseline justify-between gap-2">
                        <span className="text-xs text-slate-500">Sisa Hutang</span>
                        <span className="text-base font-bold text-slate-900 tabular-nums">
                          {formatIDR(v.total_remaining)}
                        </span>
                      </div>

                      {v.supplier_credit_balance > 0 && (
                        <div className="text-[11px] text-emerald-700 bg-emerald-50 border border-emerald-100 rounded-md px-2.5 py-1.5 tabular-nums">
                          Kredit retur tersedia: <span className="font-semibold">{formatIDR(v.supplier_credit_balance)}</span>
                        </div>
                      )}
                    </div>

                    <div className="flex items-center justify-end pt-2 border-t border-slate-100">
                      {v.supplier_id ? (
                        <Link
                          href={`/purchases/payments/new?supplier_id=${encodeURIComponent(v.supplier_id)}`}
                          className="w-full text-center px-3.5 py-2 bg-[#2563eb] hover:bg-[#1d4ed8] text-white text-xs font-semibold rounded-lg transition-colors"
                        >
                          Bayar Pemasok Ini →
                        </Link>
                      ) : (
                        <Link
                          href="/purchases?view=unpaid"
                          className="w-full text-center px-3.5 py-2 border border-slate-200 hover:bg-slate-50 text-slate-700 text-xs font-medium rounded-lg"
                        >
                          Lihat di Daftar Pembelian →
                        </Link>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Mobile & Tablet (< 1024px) FullScreenModal Detail (LIFO Back) */}
      <FullScreenModal
        isOpen={Boolean(selectedItem) && !isDesktop}
        onClose={() => setSelectedId(null)}
        title={selectedItem?.payment_number || 'Detail Pembayaran'}
        description={
          selectedItem ? `${selectedItem.supplier_name} • ${formatDateID(selectedItem.date)}` : undefined
        }
        desktopSize="lg"
      >
        {selectedItem && (
          <PaymentDetailPane
            item={selectedItem}
            businessId={businessId}
            businessName={businessName}
            canVoid={canVoid}
            inModal
            onVoided={handleVoided}
          />
        )}
      </FullScreenModal>
    </PageLayout>
  )
}
