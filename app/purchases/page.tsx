"use client"
import { useState, useEffect, useMemo, useCallback } from 'react'
import { useRouter } from 'next/navigation'
import { supabase } from '@/lib/supabase'
import { PageLayout } from '@/components/ui/PageLayout'
import { useUserContext } from '@/components/UserContext'
import { getLocalDateString, formatDisplayDate } from '@/lib/timeUtils'
import { Pagination } from '../components/Pagination'
import { invalidateAccountingReportCache } from '../accounting/utils'
import { PurchaseDetailModal } from './components/PurchaseDetailModal'
import { RecordPaymentModal } from './components/RecordPaymentModal'
import { ReceiveGoodsModal } from './components/ReceiveGoodsModal'
import {
  Account,
  derivePurchaseStatus,
  diffDays,
  DUPLICATE_PURCHASE_KEY,
  formatIDR,
  Purchase,
  PURCHASE_VIEWS,
  PurchaseSummary,
  PurchaseView,
  TONE_CLASSES
} from './lib/purchaseTypes'

type SortField = 'date' | 'purchase_number' | 'due_date' | 'grand_total'

/** ○ none · ◐ partial · ● full */
function ProgressDot({ level, title }: { level: 'none' | 'partial' | 'full'; title: string }) {
  const cls = level === 'full' ? 'bg-emerald-500 border-emerald-500' : level === 'partial' ? 'border-amber-500 bg-[linear-gradient(90deg,#f59e0b_50%,transparent_50%)]' : 'border-gray-300 bg-white'
  return <span title={title} className={`inline-block w-3.5 h-3.5 rounded-full border-2 ${cls}`} />
}

const paymentLevel = (p: Purchase) => (p.payment_status === 'paid' ? 'full' : p.payment_status === 'partial' ? 'partial' : 'none')
const receiptLevel = (p: Purchase) => (p.receipt_status === 'none' ? 'none' : p.receipt_status === 'partial' ? 'partial' : 'full')

export default function PurchasesPage() {
  const router = useRouter()
  const { activeBusiness, bizLoading } = useUserContext()
  const activeBizId = activeBusiness?.id || null
  const timezone = activeBusiness?.timezone || 'Asia/Jakarta'
  const today = useMemo(() => getLocalDateString(undefined, timezone), [timezone])

  const [purchases, setPurchases] = useState<Purchase[]>([])
  const [accounts, setAccounts] = useState<Account[]>([])
  const [summary, setSummary] = useState<PurchaseSummary | null>(null)
  const [loading, setLoading] = useState(true)

  const [view, setView] = useState<PurchaseView>('all')
  const [searchQuery, setSearchQuery] = useState('')
  const [debouncedSearch, setDebouncedSearch] = useState('')
  const [sortField, setSortField] = useState<SortField>('date')
  const [sortOrder, setSortOrder] = useState<'asc' | 'desc'>('desc')
  const [currentPage, setCurrentPage] = useState(1)
  const [pageSize, setPageSize] = useState(25)
  const [totalCount, setTotalCount] = useState(0)

  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [isDesktop, setIsDesktop] = useState(false)
  const [detailModalPurchase, setDetailModalPurchase] = useState<Purchase | null>(null)
  const [payPurchase, setPayPurchase] = useState<Purchase | null>(null)
  const [receivePurchase, setReceivePurchase] = useState<Purchase | null>(null)

  useEffect(() => {
    const mq = window.matchMedia('(min-width: 1024px)')
    const update = () => setIsDesktop(mq.matches)
    update()
    mq.addEventListener('change', update)
    return () => mq.removeEventListener('change', update)
  }, [])

  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(searchQuery), 350)
    return () => clearTimeout(t)
  }, [searchQuery])

  useEffect(() => setCurrentPage(1), [debouncedSearch, view, sortField, sortOrder])

  const fetchPurchases = useCallback(async () => {
    setLoading(true)
    try {
      const params = new URLSearchParams({
        page: String(currentPage),
        limit: String(pageSize),
        view,
        today,
        sortField,
        sortOrder
      })
      if (debouncedSearch.trim()) params.set('search', debouncedSearch.trim())
      if (activeBizId) params.set('business_id', activeBizId)
      const res = await fetch(`/api/purchases?${params.toString()}`)
      if (!res.ok) throw new Error('Gagal memuat data pembelian')
      const result = await res.json()
      setPurchases(result.data || [])
      setTotalCount(result.totalCount || 0)
    } catch (err) {
      console.error('Error fetching purchases:', err)
    } finally {
      setLoading(false)
    }
  }, [currentPage, pageSize, view, today, sortField, sortOrder, debouncedSearch, activeBizId])

  const fetchSummary = useCallback(async () => {
    try {
      const params = new URLSearchParams({ summary: 'true', today })
      if (activeBizId) params.set('business_id', activeBizId)
      const res = await fetch(`/api/purchases?${params.toString()}`)
      if (res.ok) setSummary(await res.json())
    } catch (err) {
      console.error('Error fetching purchase summary:', err)
    }
  }, [today, activeBizId])

  // Immediate fetch on mount (API reads auth from cookie)
  useEffect(() => {
    fetchPurchases()
  }, [fetchPurchases])

  useEffect(() => {
    fetchSummary()
  }, [fetchSummary])

  useEffect(() => {
    if (bizLoading || !activeBizId) return
    supabase
      .from('accounts')
      .select('id, code, name, type')
      .eq('business_id', activeBizId)
      .order('code', { ascending: true })
      .then(({ data }) => data && setAccounts(data))
  }, [activeBizId, bizLoading])

  const refreshAll = () => {
    if (activeBizId) invalidateAccountingReportCache(activeBizId)
    fetchPurchases()
    fetchSummary()
  }

  const selected = useMemo(() => purchases.find(p => p.id === selectedId) || null, [purchases, selectedId])
  const splitMode = isDesktop && Boolean(selected)

  const toggleSort = (field: SortField) => {
    if (sortField === field) setSortOrder(o => (o === 'asc' ? 'desc' : 'asc'))
    else {
      setSortField(field)
      setSortOrder(field === 'purchase_number' ? 'asc' : 'desc')
    }
  }

  const openRow = (p: Purchase) => {
    if (isDesktop) setSelectedId(p.id)
    else setDetailModalPurchase(p)
  }

  const handleDuplicate = (p: Purchase) => {
    localStorage.setItem(DUPLICATE_PURCHASE_KEY, JSON.stringify(p))
    router.push('/purchases/new')
  }

  const handleDeleteOrVoid = async (p: Purchase) => {
    const isDraft = p.document_status === 'draft'
    let reason = ''
    if (isDraft) {
      if (!confirm(`Hapus draft "${p.purchase_number}"?`)) return
    } else {
      const input = prompt(`Void pembelian "${p.purchase_number}"? Jurnal dan stok akan dibalik secara append-only.\n\nAlasan void (opsional):`, '')
      if (input === null) return
      reason = input.trim()
    }
    try {
      const params = new URLSearchParams({ id: p.id })
      if (reason) params.set('reason', reason)
      const res = await fetch(`/api/purchases?${params.toString()}`, { method: 'DELETE' })
      if (!res.ok) {
        const err = await res.json().catch(() => null)
        throw new Error(err?.error || 'Gagal membatalkan pembelian')
      }
      if (selectedId === p.id) setSelectedId(null)
      refreshAll()
    } catch (err: unknown) {
      alert(err instanceof Error ? err.message : 'Gagal membatalkan pembelian')
    }
  }

  const pageTotals = useMemo(
    () => purchases.reduce((acc, p) => ({ total: acc.total + p.grand_total, balance: acc.balance + Math.max(0, p.grand_total - p.amount_paid) }), { total: 0, balance: 0 }),
    [purchases]
  )

  const SortHeader = ({ field, label, align = 'left' }: { field: SortField; label: string; align?: 'left' | 'right' }) => (
    <th className={`p-3 ${align === 'right' ? 'text-right' : ''}`}>
      <button type="button" onClick={() => toggleSort(field)} className="inline-flex items-center gap-1 uppercase tracking-widest cursor-pointer hover:text-gray-700">
        {label}
        <span className="text-[8px]">{sortField === field ? (sortOrder === 'asc' ? '▲' : '▼') : '↕'}</span>
      </button>
    </th>
  )

  const StatusBadge = ({ p }: { p: Purchase }) => {
    const s = derivePurchaseStatus(p, today)
    return <span className={`inline-flex whitespace-nowrap text-[9px] font-black uppercase tracking-wider px-2 py-0.5 rounded-full border ${TONE_CLASSES[s.tone]}`}>{s.label}</span>
  }

  const DueCell = ({ p }: { p: Purchase }) => {
    if (!p.due_date) return <span className="text-gray-300">—</span>
    const days = diffDays(p.due_date, today)
    const hint = p.payment_status === 'paid' ? '' : days < 0 ? `lewat ${-days} hari` : days === 0 ? 'hari ini' : `${days} hari lagi`
    return (
      <div>
        <div>{formatDisplayDate(p.due_date, 'short', timezone)}</div>
        {hint && <div className={`text-[10px] font-bold ${days < 0 ? 'text-red-500' : days <= 7 ? 'text-amber-600' : 'text-gray-400'}`}>{hint}</div>}
      </div>
    )
  }

  const cards = [
    { label: 'Total Hutang', value: summary?.totalPayable, sub: 'Seluruh tagihan belum lunas', tone: 'text-gray-900', onClick: () => setView('unpaid') },
    { label: 'Jatuh Tempo', value: summary?.overdueAmount, sub: `${summary?.overdueCount ?? 0} pembelian`, tone: 'text-red-600', onClick: () => setView('overdue') },
    { label: 'Jatuh Tempo ≤ 7 Hari', value: summary?.dueSoonAmount, sub: `${summary?.dueSoonCount ?? 0} pembelian`, tone: 'text-amber-600', onClick: () => setView('unpaid') },
    { label: 'Dibayar Bulan Ini', value: summary?.paidThisMonth, sub: 'Pembayaran ke pemasok', tone: 'text-emerald-600', onClick: undefined }
  ]

  return (
    <PageLayout
      title="Pembelian"
      eyebrow={activeBusiness?.name ? `📍 ${activeBusiness.name}` : undefined}
      description="Catat pembelian dari pemasok, perbarui persediaan, dan kelola pembayaran hutang."
      width="full"
      actions={
        <button
          onClick={() => router.push('/purchases/new')}
          className="w-full sm:w-auto px-5 py-2.5 bg-blue-600 hover:bg-blue-700 text-white font-bold text-xs uppercase tracking-wider rounded-lg shadow-sm transition-all cursor-pointer"
        >
          ➕ Pembelian Baru
        </button>
      }
    >
      <div className="space-y-5">
        {/* Summary cards */}
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          {cards.map(c => (
            <button
              key={c.label}
              type="button"
              onClick={c.onClick}
              disabled={!c.onClick}
              className="text-left bg-white border border-gray-200 rounded-xl p-4 shadow-xs hover:border-blue-300 transition-colors disabled:hover:border-gray-200 cursor-pointer disabled:cursor-default min-w-0"
            >
              <div className="text-[10px] font-bold uppercase tracking-wider text-gray-400 truncate">{c.label}</div>
              <div className={`text-lg font-black mt-1 truncate ${c.tone}`}>{summary ? formatIDR(c.value || 0) : '…'}</div>
              <div className="text-[10px] text-gray-400 font-semibold truncate">{c.sub}</div>
            </button>
          ))}
        </div>

        {/* Toolbar */}
        <div className="bg-white border border-gray-200 rounded-xl p-3 shadow-xs flex flex-col sm:flex-row gap-3 sm:items-center">
          <select
            value={view}
            onChange={e => setView(e.target.value as PurchaseView)}
            className="p-2.5 border border-gray-300 rounded-lg text-xs font-black text-gray-800 bg-white outline-none focus:ring-2 focus:ring-blue-500/20 cursor-pointer"
            aria-label="Tampilan"
          >
            {PURCHASE_VIEWS.map(v => (
              <option key={v.key} value={v.key}>
                {v.label}
              </option>
            ))}
          </select>
          <div className="relative flex-1 max-w-md">
            <input
              type="text"
              placeholder="Cari no. pembelian atau pemasok..."
              className="w-full p-2.5 pl-8 border border-gray-300 rounded-lg text-xs font-semibold text-gray-800 outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 placeholder:text-gray-400"
              value={searchQuery}
              onChange={e => setSearchQuery(e.target.value)}
            />
            <span className="absolute left-3 top-3 text-gray-400 text-xs">🔍</span>
          </div>
        </div>

        <div className={splitMode ? 'grid grid-cols-[380px_minmax(0,1fr)] gap-4 items-start' : ''}>
          {/* List */}
          <div className="min-w-0">
            {loading ? (
              <div className="bg-white border border-gray-200 rounded-xl p-8 text-center text-xs font-bold text-gray-400 uppercase tracking-widest">Memuat data pembelian...</div>
            ) : purchases.length === 0 ? (
              <div className="bg-white border border-gray-200 rounded-xl p-12 text-center shadow-xs">
                <span className="text-3xl">📦</span>
                <h3 className="text-sm font-extrabold text-gray-800 mt-2 uppercase tracking-wide">Belum ada pembelian</h3>
                <p className="text-xs text-gray-400 mt-1">Tidak ada data untuk tampilan dan pencarian ini.</p>
              </div>
            ) : splitMode || !isDesktop ? (
              /* Compact list (split view left pane & mobile cards) */
              <div className="bg-white border border-gray-200 rounded-xl shadow-xs divide-y divide-gray-100 overflow-hidden">
                {purchases.map(p => {
                  const balance = Math.max(0, p.grand_total - p.amount_paid)
                  return (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => openRow(p)}
                      className={`w-full text-left p-3.5 hover:bg-gray-50 transition-colors cursor-pointer ${selectedId === p.id ? 'bg-blue-50/60 border-l-4 border-blue-500' : ''}`}
                    >
                      <div className="flex justify-between gap-2">
                        <div className="min-w-0">
                          <div className="text-xs font-black text-gray-900 truncate">{p.suppliers?.name || 'Tanpa Pemasok'}</div>
                          <div className="text-[10px] text-gray-400 font-semibold">
                            {p.purchase_number} · {formatDisplayDate(p.date, 'short', timezone)}
                          </div>
                        </div>
                        <div className="text-right shrink-0">
                          <div className="text-xs font-black text-gray-900">{formatIDR(p.grand_total)}</div>
                          {balance > 0 && <div className="text-[10px] font-bold text-red-500">Sisa {formatIDR(balance)}</div>}
                        </div>
                      </div>
                      <div className="mt-1.5 flex items-center gap-2">
                        <StatusBadge p={p} />
                        <ProgressDot level={receiptLevel(p)} title="Penerimaan barang" />
                        <ProgressDot level={paymentLevel(p)} title="Pembayaran" />
                      </div>
                    </button>
                  )
                })}
              </div>
            ) : (
              /* Full Zoho-style table */
              <div className="bg-white border border-gray-200 rounded-xl shadow-xs overflow-hidden">
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="bg-gray-50 border-b border-gray-200 text-[10px] text-gray-400 font-bold">
                        <SortHeader field="date" label="Tanggal" />
                        <SortHeader field="purchase_number" label="No. Pembelian" />
                        <th className="p-3 uppercase tracking-widest">Pemasok</th>
                        <th className="p-3 uppercase tracking-widest">Status</th>
                        <th className="p-3 uppercase tracking-widest text-center">Diterima</th>
                        <th className="p-3 uppercase tracking-widest text-center">Dibayar</th>
                        <SortHeader field="due_date" label="Jatuh Tempo" />
                        <SortHeader field="grand_total" label="Total" align="right" />
                        <th className="p-3 uppercase tracking-widest text-right">Sisa Tagihan</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-gray-100 text-xs font-semibold text-gray-700">
                      {purchases.map(p => {
                        const balance = Math.max(0, p.grand_total - p.amount_paid)
                        return (
                          <tr key={p.id} onClick={() => openRow(p)} className="hover:bg-gray-50/70 transition-colors cursor-pointer">
                            <td className="p-3 whitespace-nowrap">{formatDisplayDate(p.date, 'short', timezone)}</td>
                            <td className="p-3">
                              <div className="font-bold text-blue-700">
                                {p.purchase_number}
                                {p.attachment_url && <span className="ml-1.5" title="Ada lampiran">📎</span>}
                              </div>
                              {p.supplier_reference && <div className="text-[10px] text-gray-400 font-semibold">{p.supplier_reference}</div>}
                            </td>
                            <td className="p-3 font-bold text-gray-900">{p.suppliers?.name || 'Tanpa Pemasok'}</td>
                            <td className="p-3">
                              <StatusBadge p={p} />
                            </td>
                            <td className="p-3 text-center">
                              <ProgressDot level={receiptLevel(p)} title={p.receipt_status === 'none' ? 'Belum diterima' : p.receipt_status === 'partial' ? 'Diterima sebagian' : 'Diterima penuh'} />
                            </td>
                            <td className="p-3 text-center">
                              <ProgressDot level={paymentLevel(p)} title={`Dibayar ${formatIDR(p.amount_paid)}`} />
                            </td>
                            <td className="p-3 whitespace-nowrap">
                              <DueCell p={p} />
                            </td>
                            <td className="p-3 text-right font-bold text-gray-900 whitespace-nowrap">{formatIDR(p.grand_total)}</td>
                            <td className={`p-3 text-right font-bold whitespace-nowrap ${balance > 0 ? 'text-red-600' : 'text-gray-300'}`}>{balance > 0 ? formatIDR(balance) : '—'}</td>
                          </tr>
                        )
                      })}
                    </tbody>
                    <tfoot>
                      <tr className="bg-gray-50 border-t border-gray-200 text-xs font-black text-gray-700">
                        <td className="p-3" colSpan={7}>
                          Total halaman ini
                        </td>
                        <td className="p-3 text-right whitespace-nowrap">{formatIDR(pageTotals.total)}</td>
                        <td className="p-3 text-right whitespace-nowrap text-red-600">{formatIDR(pageTotals.balance)}</td>
                      </tr>
                    </tfoot>
                  </table>
                </div>
              </div>
            )}

            {!loading && totalCount > 0 && (
              <div className="mt-3">
                <Pagination
                  currentPage={currentPage}
                  totalCount={totalCount}
                  pageSize={pageSize}
                  onPageChange={setCurrentPage}
                  onPageSizeChange={s => {
                    setPageSize(s)
                    setCurrentPage(1)
                  }}
                  isLoading={loading}
                  position="bottom"
                />
              </div>
            )}
          </div>

          {/* Split view right pane */}
          {splitMode && selected && (
            <PurchaseDetailPane
              purchase={selected}
              today={today}
              timezone={timezone}
              onClose={() => setSelectedId(null)}
              onEdit={() => router.push(`/purchases/${selected.id}/edit`)}
              onReceive={() => setReceivePurchase(selected)}
              onPay={() => setPayPurchase(selected)}
              onDuplicate={() => handleDuplicate(selected)}
              onDelete={() => handleDeleteOrVoid(selected)}
              onOpenFull={() => setDetailModalPurchase(selected)}
              StatusBadge={StatusBadge}
            />
          )}
        </div>
      </div>

      <ReceiveGoodsModal
        isOpen={Boolean(receivePurchase)}
        purchase={receivePurchase}
        businessId={activeBizId}
        today={today}
        onClose={() => setReceivePurchase(null)}
        onReceived={() => {
          setReceivePurchase(null)
          refreshAll()
        }}
      />

      <RecordPaymentModal
        isOpen={Boolean(payPurchase)}
        purchase={payPurchase}
        accounts={accounts}
        businessId={activeBizId}
        today={today}
        onClose={() => setPayPurchase(null)}
        onPaid={() => {
          setPayPurchase(null)
          refreshAll()
        }}
      />

      {detailModalPurchase && (
        <PurchaseDetailModal
          purchase={detailModalPurchase}
          accounts={accounts}
          onClose={() => setDetailModalPurchase(null)}
          onEdit={(p: Purchase) => router.push(`/purchases/${p.id}/edit`)}
        />
      )}
    </PageLayout>
  )
}

type PaneProps = {
  purchase: Purchase
  today: string
  timezone: string
  onClose: () => void
  onEdit: () => void
  onReceive: () => void
  onPay: () => void
  onDuplicate: () => void
  onDelete: () => void
  onOpenFull: () => void
  StatusBadge: (props: { p: Purchase }) => React.ReactElement
}

function PurchaseDetailPane({ purchase: p, timezone, onClose, onEdit, onReceive, onPay, onDuplicate, onDelete, onOpenFull, StatusBadge }: PaneProps) {
  const balance = Math.max(0, p.grand_total - p.amount_paid)
  const items = Array.isArray(p.items_json) ? p.items_json : []
  const btn = 'px-3 py-1.5 rounded-lg border text-[10px] font-black uppercase tracking-wider transition-colors cursor-pointer'
  const isDraft = p.document_status === 'draft'
  const isVoid = p.document_status === 'void'
  const canEdit = !isVoid && (isDraft || p.receipt_status === 'none' || p.payment_status === 'unpaid')
  const canReceive = !isDraft && !isVoid && p.receipt_status !== 'full'
  const canPay = !isDraft && !isVoid && p.payment_status !== 'paid'

  return (
    <section className="bg-white border border-gray-200 rounded-xl shadow-xs overflow-hidden sticky top-4 min-w-0">
      <div className="px-5 py-3 border-b border-gray-200 bg-gray-50 flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <h2 className="text-sm font-black text-gray-900 truncate">{p.purchase_number}</h2>
          <StatusBadge p={p} />
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {canEdit && (
            <button onClick={onEdit} className={`${btn} text-blue-700 bg-blue-50 border-blue-100 hover:bg-blue-100`}>
              ✏️ Edit
            </button>
          )}
          {canReceive && (
            <button onClick={onReceive} className={`${btn} text-indigo-700 bg-indigo-50 border-indigo-100 hover:bg-indigo-100`}>
              📦 Terima Barang
            </button>
          )}
          {canPay && (
            <button onClick={onPay} className={`${btn} text-emerald-700 bg-emerald-50 border-emerald-100 hover:bg-emerald-100`}>
              💰 Bayar
            </button>
          )}
          <button onClick={onDuplicate} className={`${btn} text-gray-700 bg-white border-gray-200 hover:bg-gray-100`}>
            ⧉ Duplikat
          </button>
          <button onClick={onOpenFull} className={`${btn} text-gray-700 bg-white border-gray-200 hover:bg-gray-100`}>
            📄 Detail &amp; Jurnal
          </button>
          {!isVoid && (
            <button onClick={onDelete} className={`${btn} text-red-600 bg-red-50 border-red-100 hover:bg-red-100`}>
              {isDraft ? '🗑️ Hapus Draft' : '⊘ Void'}
            </button>
          )}
          <button onClick={onClose} className="ml-1 text-gray-400 hover:text-gray-700 text-sm cursor-pointer" aria-label="Tutup panel">
            ✕
          </button>
        </div>
      </div>

      <div className="p-6 space-y-6 max-h-[calc(100vh-8rem)] overflow-y-auto">
        <div className="flex flex-wrap justify-between gap-4">
          <div>
            <div className="text-[10px] font-bold uppercase tracking-wider text-gray-400">Pemasok</div>
            <div className="text-base font-black text-gray-900">{p.suppliers?.name || 'Tanpa Pemasok'}</div>
          </div>
          <div className="grid grid-cols-2 gap-x-6 gap-y-1 text-xs">
            <span className="text-gray-400 font-bold">Tanggal</span>
            <span className="font-bold text-gray-800">{formatDisplayDate(p.date, 'medium', timezone)}</span>
            <span className="text-gray-400 font-bold">Jatuh Tempo</span>
            <span className="font-bold text-gray-800">{p.due_date ? formatDisplayDate(p.due_date, 'medium', timezone) : '—'}</span>
          </div>
        </div>

        <table className="w-full text-left text-xs">
          <thead>
            <tr className="border-b-2 border-gray-200 text-[10px] uppercase tracking-widest text-gray-400">
              <th className="py-2">Barang</th>
              <th className="py-2 text-right">Qty</th>
              <th className="py-2 text-right">Harga</th>
              <th className="py-2 text-right">Jumlah</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100 font-semibold text-gray-700">
            {items.map((it, i) => (
              <tr key={i}>
                <td className="py-2 pr-2">{it.name}</td>
                <td className="py-2 text-right">{it.quantity}</td>
                <td className="py-2 text-right whitespace-nowrap">{formatIDR(it.price)}</td>
                <td className="py-2 text-right whitespace-nowrap font-bold text-gray-900">{formatIDR(it.quantity * it.price)}</td>
              </tr>
            ))}
          </tbody>
        </table>

        <div className="ml-auto max-w-xs space-y-1.5 text-xs font-bold">
          <div className="flex justify-between text-gray-500">
            <span>Subtotal</span>
            <span>{formatIDR(p.subtotal)}</span>
          </div>
          {p.discount_amount > 0 && (
            <div className="flex justify-between text-red-500">
              <span>Diskon</span>
              <span>-{formatIDR(p.discount_amount)}</span>
            </div>
          )}
          {Number(p.tax_total || 0) !== 0 && (
            <div className="flex justify-between text-blue-600">
              <span>Pajak</span>
              <span>{formatIDR(Number(p.tax_total))}</span>
            </div>
          )}
          {p.other_fees > 0 && (
            <div className="flex justify-between text-blue-500">
              <span>Biaya Tambahan</span>
              <span>+{formatIDR(p.other_fees)}</span>
            </div>
          )}
          <div className="flex justify-between text-sm font-black text-gray-900 pt-2 border-t border-gray-300">
            <span>Total</span>
            <span>{formatIDR(p.grand_total)}</span>
          </div>
          <div className="flex justify-between text-emerald-700">
            <span>Dibayar</span>
            <span>-{formatIDR(p.amount_paid)}</span>
          </div>
          <div className={`flex justify-between text-sm font-black pt-2 border-t border-gray-300 ${balance > 0 ? 'text-red-600' : 'text-emerald-700'}`}>
            <span>Sisa Tagihan</span>
            <span>{formatIDR(balance)}</span>
          </div>
        </div>

        {p.attachment_url && (
          <a href={p.attachment_url} target="_blank" rel="noopener noreferrer" className="inline-flex text-[10px] font-bold text-amber-700 bg-amber-50 px-2 py-1 rounded border border-amber-100">
            📎 Lihat Nota
          </a>
        )}
      </div>
    </section>
  )
}
