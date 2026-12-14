"use client"

import { useCallback, useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { PageLayout } from '@/components/ui/PageLayout'
import { FullScreenModal } from '@/components/ui/FullScreenModal'
import { useUserContext } from '@/components/UserContext'
import { formatDisplayDate } from '@/lib/timeUtils'
import { InvoiceDetailPane } from './components/InvoiceDetailPane'
import {
  getCachedInvoiceList,
  setCachedInvoiceList,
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

export default function InvoicesPage() {
  const { activeBusiness } = useUserContext()
  const businessId = activeBusiness?.id || ''
  const timezone = activeBusiness?.timezone || 'Asia/Jakarta'

  const [invoices, setInvoices] = useState<InvoiceRecord[]>([])
  const [loading, setLoading] = useState(true)
  const [activeTab, setActiveTab] = useState<string>('all')
  const [searchQuery, setSearchQuery] = useState<string>('')
  const [selectedCreatorId, setSelectedCreatorId] = useState<string>('all')
  const [selectedChannel, setSelectedChannel] = useState<string>('all')
  const [displayLimit, setDisplayLimit] = useState<number>(20)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [isDesktop, setIsDesktop] = useState<boolean>(true)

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

  const fetchInvoices = useCallback(async (silent = false) => {
    if (!businessId) return
    if (!silent) setLoading(true)
    try {
      const response = await fetch(`/api/orders/invoices?business_id=${encodeURIComponent(businessId)}`)
      const result = await response.json()
      if (!response.ok) throw new Error(result.error || 'Gagal memuat invoice')
      const freshInvoices = (result.invoices || []) as InvoiceRecord[]
      setInvoices(freshInvoices)
      setCachedInvoiceList(businessId, freshInvoices, 'all')
    } catch (err) {
      console.error('Failed to load invoices:', err)
    } finally {
      setLoading(false)
    }
  }, [businessId])

  useEffect(() => {
    if (!businessId) return
    const cached = getCachedInvoiceList(businessId, 'all')
    if (cached && cached.length > 0) {
      setInvoices(cached)
      setLoading(false)
      fetchInvoices(true)
    } else {
      fetchInvoices(false)
    }
  }, [businessId, fetchInvoices])

  useEffect(() => {
    if (!businessId) return
    return subscribeInvoicesSync(businessId, () => {
      fetchInvoices(true)
    })
  }, [businessId, fetchInvoices])

  useEffect(() => {
    setDisplayLimit(20)
  }, [activeTab, searchQuery, selectedCreatorId, selectedChannel])

  const loadMoreRef = useCallback((node: HTMLDivElement | null) => {
    if (!node) return
    const observer = new IntersectionObserver(
      entries => {
        if (entries[0].isIntersecting) setDisplayLimit(prev => prev + 20)
      },
      { threshold: 0.1 }
    )
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  // Wave Apps Metrics
  const metrics = useMemo(() => {
    let overdue = 0
    let outstanding = 0
    let draft = 0
    let paid30Days = 0

    const today = new Date()
    const thirtyDaysAgo = new Date(today.getTime() - 30 * 24 * 60 * 60 * 1000)

    invoices.forEach(inv => {
      const grandTotal = Number(inv.grand_total || 0)
      const amountPaid = Number(inv.amount_paid || 0)
      const isPaid = inv.payment_status ? inv.payment_status === 'paid' : inv.status === 'completed'
      const remaining = isPaid ? 0 : Math.max(0, grandTotal - amountPaid)

      if (inv.status === 'pending') {
        draft += grandTotal
      } else if (inv.status !== 'cancelled') {
        if (remaining > 0) {
          outstanding += remaining
          const dueDateStr = inv.raw_source_data?.due_date
          if (dueDateStr && new Date(dueDateStr) < today) {
            overdue += remaining
          }
        }
        if (new Date(inv.order_date) >= thirtyDaysAgo) {
          paid30Days += isPaid ? grandTotal : amountPaid
        }
      }
    })

    return { overdue, outstanding, draft, paid30Days }
  }, [invoices])

  const creatorsList = useMemo(() => {
    const listMap = new Map<string, string>()
    invoices.forEach(inv => {
      if (inv.creator) listMap.set(inv.creator.id, inv.creator.full_name)
    })
    return Array.from(listMap.entries()).map(([id, name]) => ({ id, name }))
  }, [invoices])

  const channelsList = useMemo(() => {
    const set = new Set<string>()
    invoices.forEach(inv => {
      const ch = inv.raw_source_data?.source_order?.channel || inv.source_platform || 'Invoice'
      if (ch) set.add(ch)
    })
    return Array.from(set).sort()
  }, [invoices])

  const filteredInvoices = useMemo(() => {
    return invoices.filter(inv => {
      if (activeTab === 'draft' && inv.status !== 'pending') return false
      if (activeTab === 'shipped' && inv.status !== 'shipped') return false
      if (activeTab === 'unpaid') {
        const isPaid = inv.payment_status ? inv.payment_status === 'paid' : inv.status === 'completed'
        if (isPaid || inv.status === 'pending' || inv.status === 'cancelled') return false
      }
      if (activeTab === 'partial' && inv.payment_status !== 'partial') return false
      if (activeTab === 'paid') {
        const isPaid = inv.payment_status ? inv.payment_status === 'paid' : inv.status === 'completed'
        if (!isPaid) return false
      }
      if (activeTab === 'cancelled' && inv.status !== 'cancelled') return false

      if (selectedCreatorId !== 'all' && inv.creator?.id !== selectedCreatorId) return false

      const invChannel = inv.raw_source_data?.source_order?.channel || inv.source_platform || 'Invoice'
      if (selectedChannel !== 'all' && invChannel !== selectedChannel) return false

      if (searchQuery.trim() === '') return true
      const q = searchQuery.toLowerCase()
      return (
        (inv.order_number || '').toLowerCase().includes(q) ||
        (inv.customers?.name || '').toLowerCase().includes(q) ||
        (inv.customers?.phone || '').toLowerCase().includes(q) ||
        (inv.creator?.full_name || '').toLowerCase().includes(q) ||
        (inv.raw_source_data?.source_order?.reference_no || '').toLowerCase().includes(q) ||
        invChannel.toLowerCase().includes(q)
      )
    })
  }, [invoices, activeTab, selectedCreatorId, selectedChannel, searchQuery])

  const displayedInvoices = useMemo(
    () => filteredInvoices.slice(0, displayLimit),
    [filteredInvoices, displayLimit]
  )

  const selectedInvoice = useMemo(
    () => invoices.find(i => i.id === selectedId) || null,
    [invoices, selectedId]
  )

  const splitMode = isDesktop && Boolean(selectedInvoice)

  const handleInvoiceUpdated = useCallback((updated: InvoiceRecord) => {
    setInvoices(prev => prev.map(item => (item.id === updated.id ? { ...item, ...updated } : item)))
  }, [])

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
            onClick={() => setActiveTab('unpaid')}
            className="p-4 text-left hover:bg-slate-50 transition-colors cursor-pointer"
          >
            <div className="text-[11px] font-semibold uppercase tracking-wider text-rose-600">Jatuh Tempo</div>
            <div className="text-lg font-bold text-rose-700 tabular-nums mt-1 truncate">{formatIDR(metrics.overdue)}</div>
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('unpaid')}
            className="p-4 text-left hover:bg-slate-50 transition-colors cursor-pointer"
          >
            <div className="text-[11px] font-semibold uppercase tracking-wider text-blue-600">Belum Lunas</div>
            <div className="text-lg font-bold text-blue-800 tabular-nums mt-1 truncate">{formatIDR(metrics.outstanding)}</div>
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('draft')}
            className="p-4 text-left hover:bg-slate-50 transition-colors cursor-pointer"
          >
            <div className="text-[11px] font-semibold uppercase tracking-wider text-amber-600">Draft</div>
            <div className="text-lg font-bold text-amber-700 tabular-nums mt-1 truncate">{formatIDR(metrics.draft)}</div>
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('paid')}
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
                onClick={() => setActiveTab(tab.id)}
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
            <input
              type="text"
              placeholder="Cari no. faktur, customer, ref..."
              value={searchQuery}
              onChange={e => setSearchQuery(e.target.value)}
              className="w-full sm:w-56 px-3 py-1.5 text-xs border border-slate-200 rounded-md focus:ring-2 focus:ring-blue-500/15 focus:border-blue-500 outline-none"
            />
            {channelsList.length > 1 && (
              <select
                value={selectedChannel}
                onChange={e => setSelectedChannel(e.target.value)}
                className="px-2.5 py-1.5 text-xs border border-slate-200 rounded-md bg-white text-slate-700 outline-none"
              >
                <option value="all">Semua Kanal</option>
                {channelsList.map(ch => <option key={ch} value={ch}>{ch}</option>)}
              </select>
            )}
            {creatorsList.length > 1 && (
              <select
                value={selectedCreatorId}
                onChange={e => setSelectedCreatorId(e.target.value)}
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
            ) : displayedInvoices.length === 0 ? (
              <div className="bg-white border border-slate-200 rounded-lg p-12 text-center">
                <h3 className="text-sm font-semibold text-slate-800">Tidak ada invoice ditemukan</h3>
                <p className="text-xs text-slate-400 mt-1">Ubah filter atau buat faktur invoice baru.</p>
              </div>
            ) : splitMode || !isDesktop ? (
              <div className="bg-white border border-slate-200 rounded-lg divide-y divide-slate-100 overflow-hidden">
                {displayedInvoices.map(inv => {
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
              <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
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
                      {displayedInvoices.map(inv => {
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

            {displayedInvoices.length < filteredInvoices.length && (
              <div ref={loadMoreRef} className="p-3 text-center text-xs text-slate-400">
                Memuat lebih banyak...
              </div>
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
