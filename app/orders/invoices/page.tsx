"use client"

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import Link from 'next/link'
import { PageLayout } from '@/components/ui/PageLayout'
import { FullScreenModal } from '@/components/ui/FullScreenModal'
import { useUserContext } from '@/components/UserContext'
import { Pagination } from '@/app/components/Pagination'
import { formatDisplayDate } from '@/lib/timeUtils'
import { InvoiceDetailPane } from './components/InvoiceDetailPane'
import {
  findCachedInvoiceById,
  getCachedInvoiceList,
  getCachedInvoiceListMeta,
  setCachedInvoiceList,
  setCachedInvoiceListMeta,
  subscribeInvoicesSync
} from './lib/invoiceCache'
import { formatIDR, InvoiceRecord } from './lib/invoiceTypes'

function ProgressDot({ level, title }: { level: 'none' | 'partial' | 'full'; title: string }) {
  const cls =
    level === 'full'
      ? 'bg-emerald-500 border-emerald-500'
      : level === 'partial'
        ? 'border-amber-500 bg-[linear-gradient(90deg,#f59e0b_50%,transparent_50%)]'
        : 'border-slate-300 bg-white'
  return <span title={title} className={`inline-block w-3 h-3 rounded-full border-[1.5px] ${cls}`} />
}

const getDocStatusBadge = (status: string) => {
  switch (status) {
    case 'pending':
      return <span className="inline-flex items-center px-2 py-0.5 text-[11px] font-semibold rounded bg-amber-50 text-amber-700 border border-amber-200">Draft</span>
    case 'processing':
      return <span className="inline-flex items-center px-2 py-0.5 text-[11px] font-semibold rounded bg-blue-50 text-blue-700 border border-blue-200">Terbit</span>
    case 'shipped':
      return <span className="inline-flex items-center px-2 py-0.5 text-[11px] font-semibold rounded bg-indigo-50 text-indigo-700 border border-indigo-200">Dikirim</span>
    case 'completed':
      return <span className="inline-flex items-center px-2 py-0.5 text-[11px] font-semibold rounded bg-slate-100 text-slate-700 border border-slate-200">Selesai</span>
    case 'cancelled':
      return <span className="inline-flex items-center px-2 py-0.5 text-[11px] font-semibold rounded bg-rose-50 text-rose-700 border border-rose-200">Batal</span>
    default:
      return <span className="inline-flex items-center px-2 py-0.5 text-[11px] font-semibold rounded bg-slate-50 text-slate-700 border border-slate-200">{status}</span>
  }
}

const getPaymentStatusBadge = (paymentStatus?: string, status?: string, amountPaid?: number, grandTotal?: number) => {
  const effective = paymentStatus || (status === 'completed' ? 'paid' : (Number(amountPaid || 0) >= Number(grandTotal || 0) - 0.01 && Number(grandTotal || 0) > 0 ? 'paid' : Number(amountPaid || 0) > 0 ? 'partial' : 'unpaid'))
  switch (effective) {
    case 'paid':
      return <span className="inline-flex items-center px-2 py-0.5 text-[11px] font-semibold rounded bg-emerald-50 text-emerald-700 border border-emerald-200">Lunas</span>
    case 'partial':
      return <span className="inline-flex items-center px-2 py-0.5 text-[11px] font-semibold rounded bg-amber-50 text-amber-700 border border-amber-200">Sebagian (DP)</span>
    default:
      return <span className="inline-flex items-center px-2 py-0.5 text-[11px] font-semibold rounded bg-rose-50 text-rose-700 border border-rose-200">Belum Bayar</span>
  }
}

const EMPTY_METRICS = { overdue: 0, outstanding: 0, draft: 0, paid30Days: 0 }

export default function InvoicesPage() {
  const { activeBusiness } = useUserContext()
  const businessId = activeBusiness?.id || ''
  const timezone = activeBusiness?.timezone || 'Asia/Jakarta'

  const [invoices, setInvoices] = useState<InvoiceRecord[]>([])
  const [totalCount, setTotalCount] = useState<number>(0)
  const [currentPage, setCurrentPage] = useState<number>(1)
  const [pageSize, setPageSize] = useState<number>(25)
  const [loading, setLoading] = useState(true)
  const [isFetching, setIsFetching] = useState(false)

  const [activeTab, setActiveTab] = useState<string>('all')
  const [searchQuery, setSearchQuery] = useState<string>('')
  const [debouncedSearch, setDebouncedSearch] = useState<string>('')
  const [selectedCreatorId, setSelectedCreatorId] = useState<string>('all')
  const [selectedChannel, setSelectedChannel] = useState<string>('all')

  const [metrics, setMetrics] = useState(EMPTY_METRICS)
  const [channelsList, setChannelsList] = useState<string[]>([])
  const [creatorsList, setCreatorsList] = useState<{ id: string; name: string }[]>([])

  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [selectedInvoiceFallback, setSelectedInvoiceFallback] = useState<InvoiceRecord | null>(null)
  const [isDesktop, setIsDesktop] = useState<boolean>(true)

  const abortRef = useRef<AbortController | null>(null)
  const hasLoadedSummaryRef = useRef<string>('')

  useEffect(() => {
    if (typeof window === 'undefined') return
    const sel = new URLSearchParams(window.location.search).get('selected')
    if (sel) setSelectedId(sel)
  }, [])

  useEffect(() => {
    if (typeof window === 'undefined') return
    const mq = window.matchMedia('(min-width: 1024px)')
    setIsDesktop(mq.matches)
    const onChange = (e: MediaQueryListEvent) => setIsDesktop(e.matches)
    mq.addEventListener('change', onChange)
    return () => mq.removeEventListener('change', onChange)
  }, [])

  // Debounce search input (250ms) and trim accidental whitespace
  useEffect(() => {
    const trimmed = searchQuery.trim()
    const timer = setTimeout(() => {
      setDebouncedSearch(prev => {
        if (prev !== trimmed) {
          setCurrentPage(1)
        }
        return trimmed
      })
    }, 250)
    return () => clearTimeout(timer)
  }, [searchQuery])

  const fetchInvoices = useCallback(
    async (opts?: { silent?: boolean; forceSummary?: boolean }) => {
      if (!businessId) return
      const silent = Boolean(opts?.silent)
      const isDefaultView =
        currentPage === 1 &&
        pageSize === 25 &&
        activeTab === 'all' &&
        debouncedSearch === '' &&
        selectedChannel === 'all' &&
        selectedCreatorId === 'all'

      const includeSummary =
        Boolean(opts?.forceSummary) || hasLoadedSummaryRef.current !== businessId

      if (abortRef.current) {
        abortRef.current.abort()
      }
      const controller = new AbortController()
      abortRef.current = controller

      if (!silent) setIsFetching(true)
      try {
        const params = new URLSearchParams({
          business_id: businessId,
          page: String(currentPage),
          limit: String(pageSize),
          tab: activeTab,
          channel: selectedChannel,
          creator_id: selectedCreatorId
        })
        if (debouncedSearch) params.set('search', debouncedSearch)
        if (includeSummary) params.set('include_summary', '1')

        const response = await fetch(`/api/orders/invoices?${params.toString()}`, {
          signal: controller.signal
        })
        const result = await response.json()
        if (!response.ok) throw new Error(result.error || 'Gagal memuat invoice')

        const freshInvoices = (result.invoices || []) as InvoiceRecord[]
        const freshTotal = Number(result.totalCount ?? freshInvoices.length)
        setInvoices(freshInvoices)
        setTotalCount(freshTotal)

        if (result.summary) {
          setMetrics(result.summary)
          hasLoadedSummaryRef.current = businessId
        }
        if (result.facets) {
          setChannelsList(result.facets.channels || [])
          setCreatorsList(result.facets.creators || [])
        }

        if (isDefaultView) {
          setCachedInvoiceList(businessId, freshInvoices, 'all')
          if (result.summary && result.facets) {
            setCachedInvoiceListMeta(businessId, {
              totalCount: freshTotal,
              summary: result.summary,
              facets: result.facets
            })
          }
        }
      } catch (err: unknown) {
        if (err instanceof Error && err.name === 'AbortError') return
        console.error('Failed to load invoices:', err)
      } finally {
        if (abortRef.current === controller) {
          setLoading(false)
          setIsFetching(false)
        }
      }
    },
    [businessId, currentPage, pageSize, activeTab, debouncedSearch, selectedChannel, selectedCreatorId]
  )

  // Instant 0ms cache hydration on business switch / mount
  useEffect(() => {
    if (!businessId) return
    hasLoadedSummaryRef.current = ''
    setCurrentPage(1)
    setSelectedInvoiceFallback(null)

    const cachedList = getCachedInvoiceList(businessId, 'all')
    const cachedMeta = getCachedInvoiceListMeta(businessId)
    if (cachedList && cachedList.length > 0) {
      setInvoices(cachedList.slice(0, 25))
      setTotalCount(cachedMeta?.totalCount ?? cachedList.length)
      if (cachedMeta?.summary) setMetrics(cachedMeta.summary)
      if (cachedMeta?.facets) {
        setChannelsList(cachedMeta.facets.channels || [])
        setCreatorsList(cachedMeta.facets.creators || [])
      }
      setLoading(false)
    } else {
      setInvoices([])
      setTotalCount(0)
      setMetrics(EMPTY_METRICS)
      setChannelsList([])
      setCreatorsList([])
      setLoading(true)
    }
  }, [businessId])

  // Fetch from server whenever businessId, page, pageSize, or filters/search change
  useEffect(() => {
    if (!businessId) return
    const hasWarmData = invoices.length > 0
    fetchInvoices({ silent: hasWarmData && currentPage === 1 && !debouncedSearch && activeTab === 'all' && selectedChannel === 'all' && selectedCreatorId === 'all' })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fetchInvoices])

  // Cross-tab & mutation sync
  useEffect(() => {
    if (!businessId) return
    return subscribeInvoicesSync(businessId, () => {
      fetchInvoices({ silent: true, forceSummary: true })
    })
  }, [businessId, fetchInvoices])

  // Resolve selected invoice even if it is not on the currently visible page (e.g. ?selected=<id>)
  const selectedInvoiceInPage = useMemo(
    () => invoices.find(i => i.id === selectedId) || null,
    [invoices, selectedId]
  )

  useEffect(() => {
    if (!selectedId || !businessId) {
      setSelectedInvoiceFallback(null)
      return
    }
    if (selectedInvoiceInPage) {
      setSelectedInvoiceFallback(selectedInvoiceInPage)
      return
    }
    const cached = findCachedInvoiceById(businessId, selectedId)
    if (cached) {
      setSelectedInvoiceFallback(cached)
    }
    let cancelled = false
    fetch(`/api/orders/invoices/${encodeURIComponent(selectedId)}?business_id=${encodeURIComponent(businessId)}`)
      .then(r => (r.ok ? r.json() : null))
      .then(data => {
        if (!cancelled && data?.invoice) {
          setSelectedInvoiceFallback(data.invoice)
        }
      })
      .catch(() => {
        /* ignore */
      })
    return () => {
      cancelled = true
    }
  }, [selectedId, businessId, selectedInvoiceInPage])

  const selectedInvoice = selectedInvoiceInPage || selectedInvoiceFallback
  const splitMode = isDesktop && Boolean(selectedInvoice)
  const totalPages = Math.max(1, Math.ceil(totalCount / pageSize))

  const handleTabChange = useCallback((tabId: string) => {
    setActiveTab(tabId)
    setCurrentPage(1)
  }, [])

  const handleChannelChange = useCallback((val: string) => {
    setSelectedChannel(val)
    setCurrentPage(1)
  }, [])

  const handleCreatorChange = useCallback((val: string) => {
    setSelectedCreatorId(val)
    setCurrentPage(1)
  }, [])

  const handleInvoiceUpdated = useCallback(
    (updated: InvoiceRecord) => {
      setInvoices(prev => prev.map(item => (item.id === updated.id ? { ...item, ...updated } : item)))
      setSelectedInvoiceFallback(prev => (prev && prev.id === updated.id ? { ...prev, ...updated } : prev))
      fetchInvoices({ silent: true, forceSummary: true })
    },
    [fetchInvoices]
  )

  return (
    <PageLayout
      title="Tagihan (Invoices)"
      actions={
        <Link
          href="/orders/invoices/new"
          className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-md shadow-xs transition-colors"
        >
          <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4">
            <path d="M5 12h14" /><path d="M12 5v14" />
          </svg>
          Buat Invoice Baru
        </Link>
      }
    >
      <div className="space-y-4">
        {/* Zoho-style segmented KPI bar */}
        <div className="bg-white border border-slate-200 rounded-lg grid grid-cols-2 lg:grid-cols-4 divide-y lg:divide-y-0 lg:divide-x divide-slate-200 overflow-hidden">
          <button
            type="button"
            onClick={() => handleTabChange('unpaid')}
            className="p-4 text-left hover:bg-slate-50 transition-colors cursor-pointer"
          >
            <div className="text-[11px] font-semibold uppercase tracking-wider text-rose-600">Jatuh Tempo</div>
            <div className="text-lg font-bold text-rose-700 tabular-nums mt-1 truncate">{formatIDR(metrics.overdue)}</div>
          </button>
          <button
            type="button"
            onClick={() => handleTabChange('unpaid')}
            className="p-4 text-left hover:bg-slate-50 transition-colors cursor-pointer"
          >
            <div className="text-[11px] font-semibold uppercase tracking-wider text-blue-600">Belum Lunas</div>
            <div className="text-lg font-bold text-blue-800 tabular-nums mt-1 truncate">{formatIDR(metrics.outstanding)}</div>
          </button>
          <button
            type="button"
            onClick={() => handleTabChange('draft')}
            className="p-4 text-left hover:bg-slate-50 transition-colors cursor-pointer"
          >
            <div className="text-[11px] font-semibold uppercase tracking-wider text-amber-600">Draft</div>
            <div className="text-lg font-bold text-amber-700 tabular-nums mt-1 truncate">{formatIDR(metrics.draft)}</div>
          </button>
          <button
            type="button"
            onClick={() => handleTabChange('paid')}
            className="p-4 text-left hover:bg-slate-50 transition-colors cursor-pointer"
          >
            <div className="text-[11px] font-semibold uppercase tracking-wider text-emerald-600">Terbayar (30 Hari)</div>
            <div className="text-lg font-bold text-emerald-700 tabular-nums mt-1 truncate">{formatIDR(metrics.paid30Days)}</div>
          </button>
        </div>

        {/* Filter & Search Bar */}
        <div className="bg-white border border-slate-200 rounded-lg p-3 flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-1.5">
            {[
              { id: 'all', label: 'Semua' },
              { id: 'unpaid', label: 'Belum Lunas' },
              { id: 'partial', label: 'DP' },
              { id: 'paid', label: 'Lunas' },
              { id: 'draft', label: 'Draft' },
              { id: 'shipped', label: 'Dikirim' },
              { id: 'cancelled', label: 'Batal' }
            ].map(tab => (
              <button
                key={tab.id}
                type="button"
                onClick={() => handleTabChange(tab.id)}
                className={`px-2.5 py-1.5 rounded-md text-xs font-medium transition cursor-pointer ${
                  activeTab === tab.id
                    ? 'bg-slate-800 text-white'
                    : 'text-slate-600 hover:bg-slate-100'
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-2 flex-1 sm:flex-initial justify-end">
            <div className="relative w-full sm:w-64">
              <input
                type="text"
                placeholder="Cari no. faktur, customer, HP, ref..."
                value={searchQuery}
                onChange={e => setSearchQuery(e.target.value)}
                className="w-full px-3 pr-8 py-1.5 text-xs border border-slate-200 rounded-md focus:ring-2 focus:ring-blue-500/15 focus:border-blue-500 outline-none"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery('')}
                  aria-label="Hapus pencarian"
                  className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 text-xs px-1 cursor-pointer"
                >
                  ✕
                </button>
              )}
            </div>
            {channelsList.length > 1 && (
              <select
                value={selectedChannel}
                onChange={e => handleChannelChange(e.target.value)}
                className="px-2.5 py-1.5 text-xs border border-slate-200 rounded-md bg-white text-slate-700 outline-none"
              >
                <option value="all">Semua Kanal</option>
                {channelsList.map(ch => <option key={ch} value={ch}>{ch}</option>)}
              </select>
            )}
            {creatorsList.length > 1 && (
              <select
                value={selectedCreatorId}
                onChange={e => handleCreatorChange(e.target.value)}
                className="px-2.5 py-1.5 text-xs border border-slate-200 rounded-md bg-white text-slate-700 outline-none"
              >
                <option value="all">Semua Pembuat</option>
                {creatorsList.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
            )}
          </div>
        </div>

        {/* Master-Detail Split View */}
        <div className={splitMode ? 'grid grid-cols-[360px_minmax(0,1fr)] gap-4 items-start' : ''}>
          {/* Left / Full List (Zoho Purchases Style) */}
          <div className="min-w-0">
            {loading ? (
              <div className="bg-white border border-slate-200 rounded-lg p-10 text-center text-[13px] text-slate-400">Memuat daftar invoice...</div>
            ) : invoices.length === 0 ? (
              <div className="bg-white border border-slate-200 rounded-lg p-12 text-center">
                <h3 className="text-sm font-semibold text-slate-800">
                  {isFetching ? 'Mencari invoice...' : 'Tidak ada invoice ditemukan'}
                </h3>
                <p className="text-xs text-slate-400 mt-1">
                  {debouncedSearch
                    ? `Tidak ada hasil untuk "${debouncedSearch}" pada filter saat ini.`
                    : 'Ubah filter atau buat faktur invoice baru.'}
                </p>
                {!isFetching && (activeTab !== 'all' || selectedChannel !== 'all' || selectedCreatorId !== 'all') && (
                  <button
                    type="button"
                    onClick={() => {
                      setActiveTab('all')
                      setSelectedChannel('all')
                      setSelectedCreatorId('all')
                      setCurrentPage(1)
                    }}
                    className="mt-3 inline-flex items-center px-3 py-1.5 text-xs font-medium text-blue-600 bg-blue-50 hover:bg-blue-100 rounded-md transition-colors cursor-pointer"
                  >
                    Tampilkan di Semua Status & Filter
                  </button>
                )}
              </div>
            ) : splitMode || !isDesktop ? (
              <div className={`bg-white border border-slate-200 rounded-lg divide-y divide-slate-100 overflow-hidden transition-opacity ${isFetching ? 'opacity-60' : ''}`}>
                {invoices.map(inv => {
                  const active = inv.id === selectedId
                  const grandTotal = Number(inv.grand_total || 0)
                  const amountPaid = Number(inv.amount_paid || 0)
                  const isPaid = inv.payment_status ? inv.payment_status === 'paid' : inv.status === 'completed'
                  const remaining = isPaid ? 0 : Math.max(0, grandTotal - amountPaid)
                  const shipLvl: 'none' | 'partial' | 'full' =
                    inv.status === 'shipped' || inv.status === 'completed'
                      ? 'full'
                      : inv.status === 'processing'
                        ? 'partial'
                        : 'none'
                  const payLvl: 'none' | 'partial' | 'full' =
                    isPaid ? 'full' : inv.payment_status === 'partial' || amountPaid > 0 ? 'partial' : 'none'

                  return (
                    <button
                      key={inv.id}
                      type="button"
                      onClick={() => setSelectedId(inv.id)}
                      className={`w-full text-left px-4 py-3 hover:bg-slate-50 transition-colors cursor-pointer ${
                        active ? 'bg-blue-50/70 border-l-[3px] border-blue-600' : ''
                      }`}
                    >
                      <div className="flex justify-between gap-3">
                        <div className="min-w-0">
                          <div className="text-[13px] font-semibold text-slate-900 truncate">
                            {inv.customers?.name || 'Pelanggan Umum'}
                          </div>
                          <div className="text-[11.5px] text-slate-500 mt-0.5 truncate">
                            {inv.order_number} · {formatDisplayDate(inv.order_date, 'short', timezone)}
                          </div>
                        </div>
                        <div className="text-right shrink-0 tabular-nums">
                          <div className="text-[13px] font-semibold text-slate-900">{formatIDR(grandTotal)}</div>
                          {remaining > 0 && inv.status !== 'cancelled' && inv.status !== 'pending' && (
                            <div className="text-[11px] text-red-600">Sisa {formatIDR(remaining)}</div>
                          )}
                        </div>
                      </div>
                      <div className="mt-2 flex items-center gap-2">
                        {inv.status === 'pending' || inv.status === 'cancelled'
                          ? getDocStatusBadge(inv.status)
                          : getPaymentStatusBadge(inv.payment_status, inv.status, inv.amount_paid, inv.grand_total)}
                        <ProgressDot
                          level={shipLvl}
                          title={
                            shipLvl === 'full'
                              ? 'Dikirim / Selesai'
                              : shipLvl === 'partial'
                                ? 'Diterbitkan (Belum Dikirim)'
                                : 'Draft'
                          }
                        />
                        <ProgressDot
                          level={payLvl}
                          title={
                            payLvl === 'full'
                              ? 'Lunas'
                              : payLvl === 'partial'
                                ? `Dibayar ${formatIDR(amountPaid)}`
                                : 'Belum Bayar'
                          }
                        />
                      </div>
                    </button>
                  )
                })}
              </div>
            ) : (
              <div className={`bg-white border border-slate-200 rounded-lg overflow-hidden transition-opacity ${isFetching ? 'opacity-60' : ''}`}>
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="bg-[#f8fafc] border-b border-slate-200">
                        <th className="py-2.5 px-4 text-[11.5px] font-medium text-slate-500">Tanggal</th>
                        <th className="py-2.5 px-4 text-[11.5px] font-medium text-slate-500">No. Faktur</th>
                        <th className="py-2.5 px-4 text-[11.5px] font-medium text-slate-500">Pelanggan</th>
                        <th className="py-2.5 px-4 text-[11.5px] font-medium text-slate-500">Kanal</th>
                        <th className="py-2.5 px-4 text-[11.5px] font-medium text-slate-500">Status</th>
                        <th className="py-2.5 px-3 text-[11.5px] font-medium text-slate-500 text-center">Dikirim</th>
                        <th className="py-2.5 px-3 text-[11.5px] font-medium text-slate-500 text-center">Dibayar</th>
                        <th className="py-2.5 px-4 text-[11.5px] font-medium text-slate-500">Jatuh Tempo</th>
                        <th className="py-2.5 px-4 text-[11.5px] font-medium text-slate-500 text-right">Total</th>
                        <th className="py-2.5 px-4 text-[11.5px] font-medium text-slate-500 text-right">Sisa Tagihan</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 text-[13px] text-slate-700">
                      {invoices.map(inv => {
                        const grandTotal = Number(inv.grand_total || 0)
                        const amountPaid = Number(inv.amount_paid || 0)
                        const isPaid = inv.payment_status ? inv.payment_status === 'paid' : inv.status === 'completed'
                        const remaining = isPaid ? 0 : Math.max(0, grandTotal - amountPaid)
                        const shipLvl: 'none' | 'partial' | 'full' =
                          inv.status === 'shipped' || inv.status === 'completed'
                            ? 'full'
                            : inv.status === 'processing'
                              ? 'partial'
                              : 'none'
                        const payLvl: 'none' | 'partial' | 'full' =
                          isPaid ? 'full' : inv.payment_status === 'partial' || amountPaid > 0 ? 'partial' : 'none'
                        const dueStr = inv.raw_source_data?.due_date
                        const invChannel = inv.raw_source_data?.source_order?.channel || inv.source_platform || 'Invoice'

                        return (
                          <tr
                            key={inv.id}
                            onClick={() => setSelectedId(inv.id)}
                            className="hover:bg-[#f8fafc] transition-colors cursor-pointer"
                          >
                            <td className="py-3 px-4 whitespace-nowrap text-slate-600">
                              {formatDisplayDate(inv.order_date, 'short', timezone)}
                            </td>
                            <td className="py-3 px-4">
                              <div className="font-medium text-blue-600 hover:underline">{inv.order_number}</div>
                              {inv.raw_source_data?.source_order?.reference_no && (
                                <div className="text-[11px] text-slate-400 font-mono">Ref: {inv.raw_source_data.source_order.reference_no}</div>
                              )}
                            </td>
                            <td className="py-3 px-4 font-medium text-slate-900">
                              {inv.customers?.name || 'Pelanggan Umum'}
                            </td>
                            <td className="py-3 px-4">
                              <span className="inline-flex items-center px-2 py-0.5 text-[11px] font-medium rounded bg-slate-100 text-slate-700 border border-slate-200">
                                {invChannel}
                              </span>
                            </td>
                            <td className="py-3 px-4">
                              {inv.status === 'pending' || inv.status === 'cancelled'
                                ? getDocStatusBadge(inv.status)
                                : getPaymentStatusBadge(inv.payment_status, inv.status, inv.amount_paid, inv.grand_total)}
                            </td>
                            <td className="py-3 px-3 text-center">
                              <ProgressDot
                                level={shipLvl}
                                title={shipLvl === 'full' ? 'Dikirim / Selesai' : shipLvl === 'partial' ? 'Diterbitkan' : 'Draft'}
                              />
                            </td>
                            <td className="py-3 px-3 text-center">
                              <ProgressDot level={payLvl} title={`Dibayar ${formatIDR(amountPaid)}`} />
                            </td>
                            <td className="py-3 px-4 whitespace-nowrap text-slate-600">
                              {dueStr ? formatDisplayDate(dueStr, 'short', timezone) : '—'}
                            </td>
                            <td className="py-3 px-4 text-right font-medium text-slate-900 tabular-nums whitespace-nowrap">
                              {formatIDR(grandTotal)}
                            </td>
                            <td className={`py-3 px-4 text-right font-medium tabular-nums whitespace-nowrap ${remaining > 0 && inv.status !== 'cancelled' && inv.status !== 'pending' ? 'text-slate-900' : 'text-slate-300'}`}>
                              {remaining > 0 && inv.status !== 'cancelled' && inv.status !== 'pending' ? formatIDR(remaining) : '—'}
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {/* Pagination Controls */}
            {!loading && totalCount > 0 && (
              splitMode || !isDesktop ? (
                <div className="mt-3 flex items-center justify-between gap-2 px-1 text-xs text-slate-500">
                  <span className="tabular-nums">
                    Hal {currentPage}/{totalPages} ({totalCount.toLocaleString('id-ID')})
                  </span>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      disabled={currentPage <= 1 || isFetching}
                      onClick={() => setCurrentPage(p => Math.max(1, p - 1))}
                      className="px-2.5 py-1 rounded border border-slate-200 bg-white text-slate-700 font-medium disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed"
                    >
                      ← Prev
                    </button>
                    <button
                      type="button"
                      disabled={currentPage >= totalPages || isFetching}
                      onClick={() => setCurrentPage(p => Math.min(totalPages, p + 1))}
                      className="px-2.5 py-1 rounded border border-slate-200 bg-white text-slate-700 font-medium disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed"
                    >
                      Next →
                    </button>
                  </div>
                </div>
              ) : (
                <Pagination
                  currentPage={currentPage}
                  totalCount={totalCount}
                  pageSize={pageSize}
                  onPageChange={setCurrentPage}
                  onPageSizeChange={sz => {
                    setPageSize(sz)
                    setCurrentPage(1)
                  }}
                  pageSizeOptions={[25, 50, 100]}
                  isLoading={isFetching}
                />
              )
            )}
          </div>

          {/* Right Split View Pane (Desktop) */}
          {splitMode && selectedInvoice && (
            <InvoiceDetailPane
              invoice={selectedInvoice}
              businessId={businessId}
              businessName={activeBusiness?.name || 'Bisnis Saya'}
              timezone={timezone}
              onClose={() => setSelectedId(null)}
              onInvoiceUpdated={handleInvoiceUpdated}
            />
          )}
        </div>
      </div>

      {/* Mobile & Tablet Detail View */}
      {!isDesktop && selectedInvoice && (
        <FullScreenModal
          isOpen={Boolean(selectedInvoice)}
          onClose={() => setSelectedId(null)}
          title={selectedInvoice.order_number}
          description={`${selectedInvoice.customers?.name || 'Pelanggan Umum'} • ${formatDisplayDate(selectedInvoice.order_date, 'medium', timezone)}`}
          desktopSize="lg"
        >
          <InvoiceDetailPane
            invoice={selectedInvoice}
            businessId={businessId}
            businessName={activeBusiness?.name || 'Bisnis Saya'}
            timezone={timezone}
            inModal
            onClose={() => setSelectedId(null)}
            onInvoiceUpdated={handleInvoiceUpdated}
          />
        </FullScreenModal>
      )}
    </PageLayout>
  )
}
