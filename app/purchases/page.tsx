"use client"
import { useState, useEffect, useMemo, useCallback, useRef } from 'react'
import { useRouter } from 'next/navigation'
import { supabase } from '@/lib/supabase'
import { PageLayout } from '@/components/ui/PageLayout'
import { useUserContext } from '@/components/UserContext'
import { getLocalDateString, formatDisplayDate } from '@/lib/timeUtils'
import { Pagination } from '../components/Pagination'
import { invalidateAccountingReportCache } from '../accounting/utils'
import { FullScreenModal } from '@/components/ui/FullScreenModal'
import { extractPurchaseTaxSummary } from '@/lib/taxEngine'
import { exportPurchasesToFile } from './lib/purchaseExport'
import { printPurchasePdf, type PurchasePdfMode } from './lib/purchasePdf'
import { PurchaseDetailModal } from './components/PurchaseDetailModal'
import { PaymentSuccessPayload, RecordPaymentModal } from './components/RecordPaymentModal'
import { ReceiveGoodsModal, ReceiveSuccessPayload } from './components/ReceiveGoodsModal'
import { ReturnGoodsModal, ReturnSuccessPayload } from './components/ReturnGoodsModal'
import {
  getCachedPurchaseLookups,
  getCachedPurchasePayments,
  getCachedPurchasesList,
  getCachedPurchaseSummary,
  invalidatePurchasePaymentsCache,
  removePurchaseFromCache,
  setCachedPurchaseLookups,
  setCachedPurchasePayments,
  setCachedPurchasesList,
  setCachedPurchaseSummary,
  subscribePurchasesSync,
  upsertPurchaseInCache,
  type PurchasePaymentCacheRow
} from './lib/purchaseCache'
import {
  Account,
  derivePurchaseStatus,
  diffDays,
  DUPLICATE_PURCHASE_KEY,
  formatIDR,
  getPurchaseBalance,
  Purchase,
  PURCHASE_VIEWS,
  PurchaseSummary,
  PurchaseView,
  TONE_CLASSES
} from './lib/purchaseTypes'

type SortField = 'date' | 'purchase_number' | 'due_date' | 'grand_total'

function ProgressDot({ level, title }: { level: 'none' | 'partial' | 'full'; title: string }) {
  const cls =
    level === 'full'
      ? 'bg-emerald-500 border-emerald-500'
      : level === 'partial'
        ? 'border-amber-500 bg-[linear-gradient(90deg,#f59e0b_50%,transparent_50%)]'
        : 'border-slate-300 bg-white'
  return <span title={title} className={`inline-block w-3 h-3 rounded-full border-[1.5px] ${cls}`} />
}

const paymentLevel = (p: Purchase) => (p.payment_status === 'paid' ? 'full' : p.payment_status === 'partial' ? 'partial' : 'none')
const receiptLevel = (p: Purchase) => (p.receipt_status === 'none' ? 'none' : p.receipt_status === 'partial' ? 'partial' : 'full')

const PlusIcon = () => (
  <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.2}>
    <path strokeLinecap="round" strokeLinejoin="round" d="M12 4.5v15m7.5-7.5h-15" />
  </svg>
)

const SearchIcon = () => (
  <svg className="w-3.5 h-3.5 text-slate-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
    <path strokeLinecap="round" strokeLinejoin="round" d="m21 21-4.35-4.35m1.85-5.15a7 7 0 1 1-14 0 7 7 0 0 1 14 0Z" />
  </svg>
)

const PaperclipIcon = () => (
  <svg className="w-3.5 h-3.5 text-slate-400 inline-block" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}>
    <path strokeLinecap="round" strokeLinejoin="round" d="m18.375 12.739-7.693 7.693a4.5 4.5 0 0 1-6.364-6.364l10.94-10.94A3 3 0 1 1 19.5 7.372L8.552 18.32m.009-.01-.01.01m5.699-9.941-7.81 7.81a1.5 1.5 0 0 0 2.112 2.13" />
  </svg>
)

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
  const [isSearching, setIsSearching] = useState(false)
  const abortControllerRef = useRef<AbortController | null>(null)
  const purchasesCountRef = useRef(0)
  purchasesCountRef.current = purchases.length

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
  const [returnPurchase, setReturnPurchase] = useState<Purchase | null>(null)
  const [selectedPayments, setSelectedPayments] = useState<PurchasePaymentCacheRow[]>([])
  const [paymentsLoading, setPaymentsLoading] = useState(false)
  const [paymentRefreshKey, setPaymentRefreshKey] = useState(0)
  const [exportMenuOpen, setExportMenuOpen] = useState(false)
  const [isExporting, setIsExporting] = useState(false)

  useEffect(() => {
    if (!exportMenuOpen) return
    const onDown = (e: MouseEvent) => {
      if ((e.target as HTMLElement | null)?.closest('[data-purchase-export-menu="true"]')) return
      setExportMenuOpen(false)
    }
    document.addEventListener('mousedown', onDown, true)
    return () => document.removeEventListener('mousedown', onDown, true)
  }, [exportMenuOpen])

  useEffect(() => {
    const mq = window.matchMedia('(min-width: 1024px)')
    const update = () => setIsDesktop(mq.matches)
    update()
    mq.addEventListener('change', update)
    return () => mq.removeEventListener('change', update)
  }, [])

  useEffect(() => {
    const t = setTimeout(() => setDebouncedSearch(searchQuery), 180)
    return () => clearTimeout(t)
  }, [searchQuery])

  useEffect(() => setCurrentPage(1), [debouncedSearch, view, sortField, sortOrder])

  const listCacheKey = `${view}_${currentPage}_${pageSize}_${sortField}_${sortOrder}_${debouncedSearch.trim()}`

  const fetchPurchases = useCallback(
    async (opts?: { silent?: boolean }) => {
      const bizId = activeBizId
      let hasCache = false
      if (bizId && !opts?.silent) {
        const cachedList = getCachedPurchasesList(bizId, listCacheKey)
        const cachedSummary = getCachedPurchaseSummary(bizId)
        if (cachedList) {
          setPurchases(cachedList.data)
          setTotalCount(cachedList.totalCount)
          setLoading(false)
          setIsSearching(false)
          hasCache = true
        }
        if (cachedSummary) setSummary(cachedSummary)
      }

      if (abortControllerRef.current) {
        abortControllerRef.current.abort()
      }
      const controller = new AbortController()
      abortControllerRef.current = controller

      if (!opts?.silent && !hasCache) {
        if (purchasesCountRef.current === 0) {
          setLoading(true)
        } else {
          setIsSearching(true)
        }
      }

      try {
        const trimmedSearch = debouncedSearch.trim()
        const params = new URLSearchParams({
          page: String(currentPage),
          limit: String(pageSize),
          view,
          today,
          sortField,
          sortOrder
        })
        if (!trimmedSearch) params.set('includeSummary', '1')
        if (trimmedSearch) params.set('search', trimmedSearch)
        if (bizId) params.set('business_id', bizId)
        const res = await fetch(`/api/purchases?${params.toString()}`, {
          headers: bizId ? { 'x-business-id': bizId } : undefined,
          signal: controller.signal
        })
        if (!res.ok) throw new Error('Gagal memuat data pembelian')
        const result = await res.json()
        const rows: Purchase[] = result.data || []
        const count: number = result.totalCount || 0
        setPurchases(rows)
        setTotalCount(count)
        if (result.summary) {
          setSummary(result.summary)
          if (bizId) setCachedPurchaseSummary(bizId, result.summary)
        }
        if (bizId) setCachedPurchasesList(bizId, listCacheKey, rows, count)
      } catch (err) {
        if ((err as Error)?.name === 'AbortError') return
        console.error('Error fetching purchases:', err)
      } finally {
        if (abortControllerRef.current === controller && !opts?.silent) {
          setLoading(false)
          setIsSearching(false)
        }
      }
    },
    [currentPage, pageSize, view, today, sortField, sortOrder, debouncedSearch, activeBizId, listCacheKey]
  )

  useEffect(() => {
    fetchPurchases()
  }, [fetchPurchases])

  useEffect(() => {
    if (bizLoading || !activeBizId) return
    const cachedLookups = getCachedPurchaseLookups(activeBizId)
    if (cachedLookups?.accounts?.length) {
      setAccounts(cachedLookups.accounts)
    }
    supabase
      .from('accounts')
      .select('id, code, name, type')
      .eq('business_id', activeBizId)
      .order('code', { ascending: true })
      .then(({ data }) => {
        if (!data) return
        setAccounts(data)
        const prev = getCachedPurchaseLookups(activeBizId)
        setCachedPurchaseLookups(activeBizId, {
          suppliers: prev?.suppliers || [],
          accounts: data,
          taxes: prev?.taxes || []
        })
      })
  }, [activeBizId, bizLoading])

  useEffect(() => {
    if (!selectedId) {
      setSelectedPayments([])
      setPaymentsLoading(false)
      return
    }
    let cancelled = false
    const cached = activeBizId ? getCachedPurchasePayments(activeBizId, selectedId) : null
    if (cached) {
      setSelectedPayments(cached)
      setPaymentsLoading(false)
    } else {
      setPaymentsLoading(true)
    }
    supabase
      .from('purchase_payments')
      .select('id, date, amount, write_off_amount, payment_method_account_id, notes, status')
      .eq('purchase_id', selectedId)
      .order('date', { ascending: true })
      .then(({ data, error }) => {
        if (cancelled) return
        if (!error && data) {
          setSelectedPayments(data)
          if (activeBizId) setCachedPurchasePayments(activeBizId, selectedId, data)
        } else if (!cached) {
          setSelectedPayments([])
        }
        setPaymentsLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [selectedId, activeBizId, paymentRefreshKey])

  useEffect(() => {
    if (!activeBizId) return
    return subscribePurchasesSync(activeBizId, changedPurchaseId => {
      const cachedList = getCachedPurchasesList(activeBizId, listCacheKey)
      if (cachedList) {
        setPurchases(cachedList.data)
        setTotalCount(cachedList.totalCount)
      }
      const cachedSummary = getCachedPurchaseSummary(activeBizId)
      if (cachedSummary) setSummary(cachedSummary)
      if (changedPurchaseId && changedPurchaseId === selectedId) {
        setPaymentRefreshKey(k => k + 1)
      }
      fetchPurchases({ silent: true })
    })
  }, [activeBizId, listCacheKey, selectedId, fetchPurchases])

  const handleInjectReceived = (res: ReceiveSuccessPayload) => {
    let updatedItem: Purchase | null = null
    setPurchases(prev =>
      prev.map(item => {
        if (item.id !== res.purchaseId) return item
        updatedItem = { ...item, receipt_status: res.receipt_status }
        return updatedItem
      })
    )
    if (activeBizId) {
      invalidateAccountingReportCache(activeBizId)
      invalidatePurchasePaymentsCache(activeBizId, res.purchaseId)
      if (updatedItem) upsertPurchaseInCache(activeBizId, updatedItem, true)
    }
    setPaymentRefreshKey(k => k + 1)
  }

  const handleInjectPaid = (res: PaymentSuccessPayload) => {
    const cleared = res.paidCash + res.writeOff
    let updatedItem: Purchase | null = null
    let wasOverdue = false
    let prevRem = 0
    setPurchases(prev =>
      prev.map(item => {
        if (item.id !== res.purchaseId) return item
        prevRem = getPurchaseBalance(item)
        wasOverdue = Boolean(item.due_date && item.due_date < today && prevRem > 0)
        const nextBalance = Math.max(0, prevRem - cleared)
        updatedItem = {
          ...item,
          amount_paid: res.amount_paid,
          payment_status: res.payment_status,
          gl_payable_balance: nextBalance
        }
        return updatedItem
      })
    )
    setSummary(prev => {
      if (!prev) return prev
      const delta = Math.min(prevRem, cleared)
      const next: PurchaseSummary = {
        ...prev,
        totalPayable: Math.max(0, prev.totalPayable - delta),
        paidThisMonth: prev.paidThisMonth + res.paidCash,
        overdueAmount: wasOverdue ? Math.max(0, prev.overdueAmount - delta) : prev.overdueAmount,
        overdueCount: wasOverdue && res.payment_status === 'paid' ? Math.max(0, prev.overdueCount - 1) : prev.overdueCount
      }
      if (activeBizId) setCachedPurchaseSummary(activeBizId, next)
      return next
    })
    if (activeBizId) {
      invalidateAccountingReportCache(activeBizId)
      invalidatePurchasePaymentsCache(activeBizId, res.purchaseId)
      if (updatedItem) upsertPurchaseInCache(activeBizId, updatedItem, true)
    }
    setPaymentRefreshKey(k => k + 1)
  }

  const handleInjectReturned = (res: ReturnSuccessPayload) => {
    let updatedItem: Purchase | null = null
    let wasOverdue = false
    let prevRem = 0
    setPurchases(prev =>
      prev.map(item => {
        if (item.id !== res.purchaseId) return item
        prevRem = getPurchaseBalance(item)
        wasOverdue = Boolean(item.due_date && item.due_date < today && prevRem > 0)
        const nextBalance = Math.max(0, prevRem - res.payable_reduced_amount)
        updatedItem = {
          ...item,
          returned_payable_amount: Number(item.returned_payable_amount || 0) + res.payable_reduced_amount,
          returned_total_amount: Number(item.returned_total_amount || 0) + res.total,
          payment_status: res.payment_status,
          gl_payable_balance: nextBalance
        }
        return updatedItem
      })
    )
    if (res.payable_reduced_amount > 0) {
      setSummary(prev => {
        if (!prev) return prev
        const delta = Math.min(prevRem, res.payable_reduced_amount)
        const next: PurchaseSummary = {
          ...prev,
          totalPayable: Math.max(0, prev.totalPayable - delta),
          overdueAmount: wasOverdue ? Math.max(0, prev.overdueAmount - delta) : prev.overdueAmount,
          overdueCount: wasOverdue && res.payment_status === 'paid' ? Math.max(0, prev.overdueCount - 1) : prev.overdueCount
        }
        if (activeBizId) setCachedPurchaseSummary(activeBizId, next)
        return next
      })
    }
    if (activeBizId) {
      invalidateAccountingReportCache(activeBizId)
      if (updatedItem) upsertPurchaseInCache(activeBizId, updatedItem, true)
    }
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
    setSelectedId(p.id)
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
      const nextList = isDraft
        ? purchases.filter(item => item.id !== p.id)
        : purchases.map(item => (item.id === p.id ? { ...item, document_status: 'void' as const, gl_payable_balance: 0 } : item))
      setPurchases(nextList)
      if (activeBizId) {
        invalidateAccountingReportCache(activeBizId)
        if (isDraft) removePurchaseFromCache(activeBizId, p.id)
        else {
          const voided = nextList.find(item => item.id === p.id)
          if (voided) upsertPurchaseInCache(activeBizId, voided, true)
        }
      }
    } catch (err: unknown) {
      alert(err instanceof Error ? err.message : 'Gagal membatalkan pembelian')
    }
  }

  const handleExportList = async (format: 'xlsx' | 'csv') => {
    setExportMenuOpen(false)
    if (isExporting) return
    setIsExporting(true)
    try {
      let rowsToExport = purchases
      if (totalCount > purchases.length) {
        const collected: Purchase[] = []
        const batchLimit = 500
        const totalPages = Math.ceil(totalCount / batchLimit)
        for (let pg = 1; pg <= totalPages; pg++) {
          const params = new URLSearchParams({
            page: String(pg),
            limit: String(batchLimit),
            view,
            today,
            sortField,
            sortOrder,
            search: debouncedSearch.trim()
          })
          if (activeBizId) params.set('business_id', activeBizId)
          const res = await fetch(`/api/purchases?${params.toString()}`)
          if (!res.ok) throw new Error('Gagal mengambil data pembelian untuk diunduh')
          const json = await res.json()
          const batch: Purchase[] = json?.data || []
          collected.push(...batch)
          if (batch.length < batchLimit) break
        }
        rowsToExport = collected
      }
      if (rowsToExport.length === 0) {
        alert('Tidak ada data pembelian untuk diunduh.')
        return
      }
      await exportPurchasesToFile({
        purchases: rowsToExport,
        view,
        today,
        timezone,
        format
      })
    } catch (err: unknown) {
      alert(err instanceof Error ? err.message : 'Gagal mengunduh daftar pembelian')
    } finally {
      setIsExporting(false)
    }
  }

  const pageTotals = useMemo(
    () =>
      purchases.reduce(
        (acc, p) => ({ total: acc.total + p.grand_total, balance: acc.balance + getPurchaseBalance(p) }),
        { total: 0, balance: 0 }
      ),
    [purchases]
  )

  const SortHeader = ({ field, label, align = 'left' }: { field: SortField; label: string; align?: 'left' | 'right' }) => (
    <th className={`py-2.5 px-4 font-medium ${align === 'right' ? 'text-right' : ''}`}>
      <button
        type="button"
        onClick={() => toggleSort(field)}
        className="inline-flex items-center gap-1 text-[11.5px] font-medium text-slate-500 hover:text-slate-900 cursor-pointer"
      >
        {label}
        <span className="text-[9px] text-slate-400">{sortField === field ? (sortOrder === 'asc' ? '▲' : '▼') : '↕'}</span>
      </button>
    </th>
  )

  const StatusBadge = ({ p }: { p: Purchase }) => {
    const s = derivePurchaseStatus(p, today)
    return <span className={`inline-flex whitespace-nowrap text-[11px] font-medium px-2 py-0.5 rounded border ${TONE_CLASSES[s.tone]}`}>{s.label}</span>
  }

  const DueCell = ({ p }: { p: Purchase }) => {
    if (!p.due_date) return <span className="text-slate-300">—</span>
    const days = diffDays(p.due_date, today)
    const hint = p.payment_status === 'paid' || p.document_status === 'void' ? '' : days < 0 ? `Lewat ${-days} hari` : days === 0 ? 'Hari ini' : `${days} hari lagi`
    return (
      <div>
        <div className="text-[13px] text-slate-700">{formatDisplayDate(p.due_date, 'short', timezone)}</div>
        {hint && <div className={`text-[11px] ${days < 0 ? 'text-red-600 font-medium' : days <= 7 ? 'text-amber-600' : 'text-slate-400'}`}>{hint}</div>}
      </div>
    )
  }

  const kpis = [
    { label: 'Total Hutang', value: summary?.totalPayable, sub: 'Tagihan belum lunas', tone: 'text-slate-900', onClick: () => setView('unpaid') },
    { label: 'Jatuh Tempo', value: summary?.overdueAmount, sub: `${summary?.overdueCount ?? 0} pembelian`, tone: 'text-red-600', onClick: () => setView('overdue') },
    { label: 'Jatuh Tempo ≤ 7 Hari', value: summary?.dueSoonAmount, sub: `${summary?.dueSoonCount ?? 0} pembelian`, tone: 'text-amber-600', onClick: () => setView('unpaid') },
    { label: 'Dibayar Bulan Ini', value: summary?.paidThisMonth, sub: 'Pembayaran ke pemasok', tone: 'text-emerald-600', onClick: undefined }
  ]

  return (
    <PageLayout
      title="Pembelian"
      showBackButton={false}
      width="full"
      actions={
        <div className="flex items-center gap-2 w-full sm:w-auto">
          <div className="relative" data-purchase-export-menu="true">
            <button
              type="button"
              disabled={isExporting || totalCount === 0}
              onClick={() => setExportMenuOpen(prev => !prev)}
              className="inline-flex items-center justify-center gap-1.5 px-3 py-2 bg-white border border-slate-200 hover:bg-slate-50 text-slate-700 font-medium text-[13px] rounded-md shadow-xs transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
            >
              <svg className="w-3.5 h-3.5 text-slate-500" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path strokeLinecap="round" strokeLinejoin="round" d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                <polyline points="7 10 12 15 17 10" />
                <line x1="12" x2="12" y1="15" y2="3" />
              </svg>
              <span>{isExporting ? 'Mengunduh...' : 'Unduh'}</span>
              <svg className="w-3 h-3 text-slate-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="m6 9 6 6 6-6" />
              </svg>
            </button>
            {exportMenuOpen && (
              <div className="absolute left-0 sm:left-auto sm:right-0 top-full mt-1 w-52 bg-white border border-slate-200 rounded-lg shadow-lg py-1 z-30">
                <button
                  type="button"
                  onClick={() => handleExportList('xlsx')}
                  className="w-full text-left px-3 py-2 text-xs text-slate-700 hover:bg-blue-50 hover:text-blue-700 font-medium cursor-pointer"
                >
                  Unduh Excel (.xlsx)
                </button>
                <button
                  type="button"
                  onClick={() => handleExportList('csv')}
                  className="w-full text-left px-3 py-2 text-xs text-slate-700 hover:bg-blue-50 hover:text-blue-700 font-medium cursor-pointer"
                >
                  Unduh CSV (.csv)
                </button>
              </div>
            )}
          </div>
          <button
            onClick={() => router.push('/purchases/new')}
            className="flex-1 sm:flex-initial inline-flex items-center justify-center gap-1.5 px-4 py-2 bg-[#2563eb] hover:bg-[#1d4ed8] text-white font-medium text-[13px] rounded-md shadow-xs transition-colors cursor-pointer"
          >
            <PlusIcon />
            <span>Baru</span>
          </button>
        </div>
      }
    >
      <div className="space-y-4">
        {/* Zoho-style segmented KPI bar */}
        <div className="bg-white border border-slate-200 rounded-lg grid grid-cols-2 lg:grid-cols-4 divide-y lg:divide-y-0 lg:divide-x divide-slate-200 overflow-hidden">
          {kpis.map(k => (
            <button
              key={k.label}
              type="button"
              onClick={k.onClick}
              disabled={!k.onClick}
              className="text-left px-4 py-2.5 hover:bg-slate-50/80 transition-colors disabled:hover:bg-white cursor-pointer disabled:cursor-default min-w-0"
            >
              <div className="text-[11px] font-medium text-slate-500 truncate">{k.label}</div>
              <div className={`text-base font-semibold mt-0.5 tabular-nums truncate ${k.tone}`}>{summary ? formatIDR(k.value || 0) : '—'}</div>
              <div className="text-[11px] text-slate-400 truncate">{k.sub}</div>
            </button>
          ))}
        </div>

        {/* View selector + Search bar directly above table */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <select
              value={view}
              onChange={e => setView(e.target.value as PurchaseView)}
              className="pl-3 pr-8 py-1.5 border border-slate-200 rounded-md text-[13px] font-semibold text-slate-800 bg-white outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-500/15 cursor-pointer"
              aria-label="Filter Tampilan"
            >
              {PURCHASE_VIEWS.map(v => (
                <option key={v.key} value={v.key}>
                  {v.label}
                </option>
              ))}
            </select>
            <span className="text-xs text-slate-400 tabular-nums">{totalCount} transaksi</span>
          </div>

          <div className="relative w-full sm:w-72">
            <span className="absolute left-3 top-2.5">
              <SearchIcon />
            </span>
            <input
              type="text"
              placeholder="Cari no., ref., atau pemasok..."
              className="w-full py-1.5 pl-8 pr-8 border border-slate-200 rounded-md text-[13px] text-slate-800 bg-white outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-500/15 placeholder:text-slate-400"
              value={searchQuery}
              onChange={e => setSearchQuery(e.target.value)}
            />
            {isSearching ? (
              <span className="absolute right-2.5 top-2 w-4 h-4 border-2 border-slate-200 border-t-blue-500 rounded-full animate-spin" aria-label="Mencari..." />
            ) : searchQuery ? (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                className="absolute right-2.5 top-1.5 text-slate-400 hover:text-slate-600 text-xs px-1 py-0.5 cursor-pointer"
                aria-label="Hapus pencarian"
              >
                ✕
              </button>
            ) : null}
          </div>
        </div>

        <div className={splitMode ? 'grid grid-cols-[360px_minmax(0,1fr)] gap-4 items-start' : ''}>
          {/* List */}
          <div className="min-w-0">
            {loading ? (
              <div className="bg-white border border-slate-200 rounded-lg p-10 text-center text-[13px] text-slate-400">Memuat data pembelian...</div>
            ) : purchases.length === 0 ? (
              <div className="bg-white border border-slate-200 rounded-lg p-12 text-center">
                <h3 className="text-sm font-semibold text-slate-800">Belum ada data pembelian</h3>
                <p className="text-xs text-slate-400 mt-1">Tidak ada transaksi yang cocok dengan tampilan atau pencarian ini.</p>
              </div>
            ) : splitMode || !isDesktop ? (
              /* Compact list (Zoho split view left pane & mobile cards) */
              <div className="bg-white border border-slate-200 rounded-lg divide-y divide-slate-100 overflow-hidden">
                {purchases.map(p => {
                  const balance = getPurchaseBalance(p)
                  const active = selectedId === p.id
                  return (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => openRow(p)}
                      className={`w-full text-left px-4 py-3 hover:bg-slate-50 transition-colors cursor-pointer ${active ? 'bg-blue-50/70 border-l-[3px] border-blue-600' : ''}`}
                    >
                      <div className="flex justify-between gap-3">
                        <div className="min-w-0">
                          <div className="text-[13px] font-semibold text-slate-900 truncate">{p.suppliers?.name || 'Tanpa Pemasok'}</div>
                          <div className="text-[11.5px] text-slate-500 mt-0.5 truncate">
                            {p.purchase_number} · {formatDisplayDate(p.date, 'short', timezone)}
                          </div>
                        </div>
                        <div className="text-right shrink-0 tabular-nums">
                          <div className="text-[13px] font-semibold text-slate-900">{formatIDR(p.grand_total)}</div>
                          {balance > 0 && p.document_status !== 'void' && <div className="text-[11px] text-red-600">Sisa {formatIDR(balance)}</div>}
                        </div>
                      </div>
                      <div className="mt-2 flex items-center gap-2">
                        <StatusBadge p={p} />
                        <ProgressDot level={receiptLevel(p)} title="Penerimaan barang" />
                        <ProgressDot level={paymentLevel(p)} title="Pembayaran" />
                      </div>
                    </button>
                  )
                })}
              </div>
            ) : (
              /* Full Zoho Books table */
              <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="bg-[#f8fafc] border-b border-slate-200">
                        <SortHeader field="date" label="Tanggal" />
                        <SortHeader field="purchase_number" label="No. Pembelian" />
                        <th className="py-2.5 px-4 text-[11.5px] font-medium text-slate-500">Pemasok</th>
                        <th className="py-2.5 px-4 text-[11.5px] font-medium text-slate-500">Status</th>
                        <th className="py-2.5 px-3 text-[11.5px] font-medium text-slate-500 text-center">Diterima</th>
                        <th className="py-2.5 px-3 text-[11.5px] font-medium text-slate-500 text-center">Dibayar</th>
                        <SortHeader field="due_date" label="Jatuh Tempo" />
                        <SortHeader field="grand_total" label="Total" align="right" />
                        <th className="py-2.5 px-4 text-[11.5px] font-medium text-slate-500 text-right">Sisa Tagihan</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 text-[13px] text-slate-700">
                      {purchases.map(p => {
                        const balance = getPurchaseBalance(p)
                        return (
                          <tr key={p.id} onClick={() => openRow(p)} className="hover:bg-[#f8fafc] transition-colors cursor-pointer">
                            <td className="py-3 px-4 whitespace-nowrap text-slate-600">{formatDisplayDate(p.date, 'short', timezone)}</td>
                            <td className="py-3 px-4">
                              <div className="flex items-center gap-1.5 font-medium text-blue-600 hover:underline">
                                <span>{p.purchase_number}</span>
                                {p.attachment_url && <PaperclipIcon />}
                              </div>
                              {p.supplier_reference && <div className="text-[11px] text-slate-400">{p.supplier_reference}</div>}
                            </td>
                            <td className="py-3 px-4 font-medium text-slate-900">{p.suppliers?.name || 'Tanpa Pemasok'}</td>
                            <td className="py-3 px-4">
                              <StatusBadge p={p} />
                            </td>
                            <td className="py-3 px-3 text-center">
                              <ProgressDot
                                level={receiptLevel(p)}
                                title={p.receipt_status === 'none' ? 'Belum diterima' : p.receipt_status === 'partial' ? 'Diterima sebagian' : 'Diterima penuh'}
                              />
                            </td>
                            <td className="py-3 px-3 text-center">
                              <ProgressDot level={paymentLevel(p)} title={`Dibayar ${formatIDR(p.amount_paid)}`} />
                            </td>
                            <td className="py-3 px-4 whitespace-nowrap">
                              <DueCell p={p} />
                            </td>
                            <td className="py-3 px-4 text-right font-medium text-slate-900 tabular-nums whitespace-nowrap">{formatIDR(p.grand_total)}</td>
                            <td className={`py-3 px-4 text-right font-medium tabular-nums whitespace-nowrap ${balance > 0 && p.document_status !== 'void' ? 'text-slate-900' : 'text-slate-300'}`}>
                              {balance > 0 && p.document_status !== 'void' ? formatIDR(balance) : '—'}
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                    <tfoot>
                      <tr className="bg-[#f8fafc] border-t border-slate-200 text-[12.5px] font-semibold text-slate-700">
                        <td className="py-2.5 px-4" colSpan={7}>
                          Total halaman ini
                        </td>
                        <td className="py-2.5 px-4 text-right tabular-nums whitespace-nowrap">{formatIDR(pageTotals.total)}</td>
                        <td className="py-2.5 px-4 text-right tabular-nums whitespace-nowrap text-red-600">{formatIDR(pageTotals.balance)}</td>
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

          {/* Zoho-style Split View Right Pane */}
          {splitMode && selected && (
            <PurchaseDetailPane
              purchase={selected}
              businessName={activeBusiness?.name || 'Bisnis Saya'}
              accounts={accounts}
              payments={selectedPayments}
              paymentsLoading={paymentsLoading}
              today={today}
              timezone={timezone}
              onClose={() => setSelectedId(null)}
              onEdit={() => router.push(`/purchases/${selected.id}/edit`)}
              onReceive={() => setReceivePurchase(selected)}
              onPay={() => setPayPurchase(selected)}
              onReturn={() => setReturnPurchase(selected)}
              onDuplicate={() => handleDuplicate(selected)}
              onDelete={() => handleDeleteOrVoid(selected)}
              onOpenFull={() => setDetailModalPurchase(selected)}
              StatusBadge={StatusBadge}
            />
          )}
        </div>
      </div>

      {/* Mobile & Tablet Detail View (replaces direct jump to Journal Modal) */}
      {!isDesktop && selected && (
        <FullScreenModal
          isOpen={Boolean(selected)}
          onClose={() => setSelectedId(null)}
          title={selected.purchase_number}
          description={`${selected.suppliers?.name || 'Tanpa Pemasok'} • ${formatDisplayDate(selected.date, 'medium', timezone)}`}
          desktopSize="lg"
        >
          <PurchaseDetailPane
            purchase={selected}
            businessName={activeBusiness?.name || 'Bisnis Saya'}
            accounts={accounts}
            payments={selectedPayments}
            paymentsLoading={paymentsLoading}
            today={today}
            timezone={timezone}
            inModal
            onClose={() => setSelectedId(null)}
            onEdit={() => {
              const id = selected.id
              setSelectedId(null)
              router.push(`/purchases/${id}/edit`)
            }}
            onReceive={() => setReceivePurchase(selected)}
            onPay={() => setPayPurchase(selected)}
            onReturn={() => setReturnPurchase(selected)}
            onDuplicate={() => handleDuplicate(selected)}
            onDelete={() => handleDeleteOrVoid(selected)}
            onOpenFull={() => setDetailModalPurchase(selected)}
            StatusBadge={StatusBadge}
          />
        </FullScreenModal>
      )}

      <ReceiveGoodsModal
        isOpen={Boolean(receivePurchase)}
        purchase={receivePurchase}
        businessId={activeBizId}
        today={today}
        onClose={() => setReceivePurchase(null)}
        onReceived={handleInjectReceived}
      />

      <RecordPaymentModal
        isOpen={Boolean(payPurchase)}
        purchase={payPurchase}
        accounts={accounts}
        businessId={activeBizId}
        today={today}
        onClose={() => setPayPurchase(null)}
        onPaid={handleInjectPaid}
      />

      <ReturnGoodsModal
        isOpen={Boolean(returnPurchase)}
        purchase={returnPurchase}
        accounts={accounts}
        businessId={activeBizId}
        today={today}
        onClose={() => setReturnPurchase(null)}
        onReturned={handleInjectReturned}
      />

      {detailModalPurchase && (
        <PurchaseDetailModal
          purchase={detailModalPurchase}
          accounts={accounts}
          onClose={() => setDetailModalPurchase(null)}
          onEdit={(p: Purchase) => router.push(`/purchases/${p.id}/edit`)}
          onReturnVoided={() => {
            if (activeBizId) invalidateAccountingReportCache(activeBizId)
            fetchPurchases({ silent: true })
          }}
        />
      )}
    </PageLayout>
  )
}

type PaymentRow = {
  id: string
  date: string
  amount: number
  write_off_amount?: number | null
  payment_method_account_id?: string | null
  notes?: string | null
  status?: string | null
}

type PaneProps = {
  purchase: Purchase
  businessName: string
  accounts: Account[]
  payments: PaymentRow[]
  paymentsLoading: boolean
  today: string
  timezone: string
  inModal?: boolean
  onClose: () => void
  onEdit: () => void
  onReceive: () => void
  onPay: () => void
  onReturn: () => void
  onDuplicate: () => void
  onDelete: () => void
  onOpenFull: () => void
  StatusBadge: (props: { p: Purchase }) => React.ReactElement
}

function PurchaseDetailPane({
  purchase: p,
  businessName,
  accounts,
  payments,
  paymentsLoading,
  today,
  timezone,
  inModal = false,
  onClose,
  onEdit,
  onReceive,
  onPay,
  onReturn,
  onDuplicate,
  onDelete,
  onOpenFull,
  StatusBadge
}: PaneProps) {
  const [pdfMenuOpen, setPdfMenuOpen] = useState(false)

  useEffect(() => {
    if (!pdfMenuOpen) return
    const onDown = (e: MouseEvent) => {
      if ((e.target as HTMLElement | null)?.closest('[data-purchase-pdf-menu="true"]')) return
      setPdfMenuOpen(false)
    }
    document.addEventListener('mousedown', onDown, true)
    return () => document.removeEventListener('mousedown', onDown, true)
  }, [pdfMenuOpen])

  const handlePrintPdf = (mode: PurchasePdfMode) => {
    setPdfMenuOpen(false)
    printPurchasePdf({
      purchase: p,
      businessName,
      timezone,
      today,
      accounts,
      payments,
      mode
    })
  }
  const balance = getPurchaseBalance(p)
  const items = Array.isArray(p.items_json) ? p.items_json : []
  const taxSummary = useMemo(() => extractPurchaseTaxSummary(p), [p])
  const taxById = useMemo(() => {
    const map = new Map<string, string>()
    for (const tl of taxSummary.taxLines) {
      if (tl.tax_id) map.set(tl.tax_id, `${tl.short_code || tl.name} ${tl.rate}%`)
    }
    return map
  }, [taxSummary])

  const getAccountLabel = (id?: string | null) => {
    if (!id) return 'Kas / Bank'
    const acc = accounts.find(a => a.id === id)
    return acc ? `(${acc.code}) ${acc.name}` : 'Kas / Bank'
  }

  const activePayments = payments.filter(pay => pay.status !== 'void')
  const primaryDpp =
    taxSummary.taxLines.find(tl => tl.tax_type === 'sales_tax')?.taxable_amount ??
    taxSummary.taxLines[0]?.taxable_amount ??
    0

  const btn = 'px-2.5 py-1.5 rounded-md border text-xs font-medium transition-colors cursor-pointer'
  const isDraft = p.document_status === 'draft'
  const isVoid = p.document_status === 'void'
  const canEdit = !isVoid
  const canReceive = !isDraft && !isVoid && p.receipt_status !== 'full'
  const canPay = !isDraft && !isVoid && p.payment_status !== 'paid'
  const canReturn = !isDraft && !isVoid && p.receipt_status !== 'none'

  return (
    <section className={`bg-[#f3f4f6] ${inModal ? 'min-h-full' : 'border border-slate-200 rounded-lg overflow-hidden sticky top-[68px] z-20 min-w-0'}`}>
      {/* Zoho-style action toolbar */}
      <div className={`px-4 py-2.5 border-b border-slate-200 bg-white flex flex-wrap items-center justify-between gap-2 ${inModal ? 'sticky top-0 z-10' : ''}`}>
        <div className="flex items-center gap-2 min-w-0">
          {!inModal && <h2 className="text-sm font-semibold text-slate-900 truncate">{p.purchase_number}</h2>}
          <StatusBadge p={p} />
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {canEdit && (
            <button onClick={onEdit} className={`${btn} text-slate-700 bg-white border-slate-200 hover:bg-slate-50`}>
              Edit
            </button>
          )}
          {canReceive && (
            <button onClick={onReceive} className={`${btn} text-white bg-indigo-600 border-indigo-600 hover:bg-indigo-700`}>
              Terima Barang
            </button>
          )}
          {canPay && (
            <button onClick={onPay} className={`${btn} text-white bg-blue-600 border-blue-600 hover:bg-blue-700`}>
              Catat Pembayaran
            </button>
          )}
          {canReturn && (
            <button onClick={onReturn} className={`${btn} text-rose-700 bg-rose-50 border-rose-200 hover:bg-rose-100`}>
              Retur Barang
            </button>
          )}
          <div className="relative" data-purchase-pdf-menu="true">
            <button
              type="button"
              onClick={() => setPdfMenuOpen(prev => !prev)}
              className={`${btn} inline-flex items-center gap-1.5 text-slate-700 bg-white border-slate-200 hover:bg-slate-50`}
            >
              <svg className="w-3.5 h-3.5 text-slate-500" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <polyline points="6 9 6 2 18 2 18 9" />
                <path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2" />
                <rect width="12" height="8" x="6" y="14" />
              </svg>
              <span>PDF / Print</span>
              <svg className="w-3 h-3 text-slate-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="m6 9 6 6 6-6" />
              </svg>
            </button>
            {pdfMenuOpen && (
              <div className="absolute left-0 sm:left-auto sm:right-0 top-full mt-1 w-56 bg-white border border-slate-200 rounded-lg shadow-lg py-1 z-30">
                <button
                  type="button"
                  onClick={() => handlePrintPdf('bill')}
                  className="w-full text-left px-3 py-2 text-xs text-slate-700 hover:bg-blue-50 hover:text-blue-700 font-medium cursor-pointer"
                >
                  Download PDF / Cetak Tagihan (Bill)
                </button>
                <button
                  type="button"
                  onClick={() => handlePrintPdf('po')}
                  className="w-full text-left px-3 py-2 text-xs text-slate-700 hover:bg-blue-50 hover:text-blue-700 font-medium cursor-pointer"
                >
                  Download PDF / Cetak Purchase Order
                </button>
              </div>
            )}
          </div>
          <button onClick={onDuplicate} className={`${btn} text-slate-700 bg-white border-slate-200 hover:bg-slate-50`}>
            Duplikat
          </button>
          <button onClick={onOpenFull} className={`${btn} text-slate-700 bg-white border-slate-200 hover:bg-slate-50`}>
            Jurnal &amp; Riwayat
          </button>
          {!isVoid && (
            <button onClick={onDelete} className={`${btn} text-red-600 bg-white border-slate-200 hover:bg-red-50`}>
              {isDraft ? 'Hapus Draft' : 'Void'}
            </button>
          )}
          {!inModal && (
            <button onClick={onClose} className="ml-1 text-slate-400 hover:text-slate-700 text-sm px-1 cursor-pointer" aria-label="Tutup panel">
              ✕
            </button>
          )}
        </div>
      </div>

      {/* Paper document sheet */}
      <div className={inModal ? 'p-3 sm:p-4 space-y-4' : 'p-4 max-h-[calc(100vh-7.5rem)] overflow-y-auto space-y-4'}>
        <div className="bg-white border border-slate-200 rounded-md shadow-xs p-4 sm:p-6 space-y-6">
          <div className="flex flex-wrap justify-between gap-4 border-b border-slate-100 pb-5">
            <div>
              <div className="text-[11px] font-medium text-slate-400">Pemasok</div>
              <div className="text-base font-semibold text-slate-900 mt-0.5">{p.suppliers?.name || 'Tanpa Pemasok'}</div>
              {p.supplier_reference && <div className="text-xs text-slate-500 mt-1">Ref. Pemasok: {p.supplier_reference}</div>}
            </div>
            <div className="grid grid-cols-2 gap-x-6 gap-y-1.5 text-xs text-right">
              <span className="text-slate-400">Tanggal</span>
              <span className="font-medium text-slate-800">{formatDisplayDate(p.date, 'medium', timezone)}</span>
              <span className="text-slate-400">Jatuh Tempo</span>
              <span className="font-medium text-slate-800">{p.due_date ? formatDisplayDate(p.due_date, 'medium', timezone) : '—'}</span>
            </div>
          </div>

          <div className="overflow-x-auto -mx-2 px-2">
            <table className="w-full min-w-[460px] text-left text-[13px] border-collapse">
              <thead>
                <tr className="bg-[#f8fafc] border-y border-slate-200 text-[11.5px] font-medium text-slate-500">
                  <th className="py-2 px-3">Barang</th>
                  <th className="py-2 px-3 text-right">Qty</th>
                  <th className="py-2 px-3 text-right">Harga</th>
                  <th className="py-2 px-3 text-right">Diskon</th>
                  <th className="py-2 px-3 text-right">Jumlah</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-slate-700">
                {items.map((it, i) => {
                  const lineDisc = Math.round(Number(it.discount || 0))
                  const lineTotal = Math.max(0, Math.round(Number(it.quantity) * Number(it.price)) - lineDisc)
                  const itemTaxes = Array.isArray(it.tax_ids) ? it.tax_ids.map(id => taxById.get(id)).filter(Boolean) : []
                  return (
                    <tr key={i}>
                      <td className="py-2.5 px-3">
                        <div className="font-medium text-slate-800">{it.name}</div>
                        {(itemTaxes.length > 0 || it.is_physical === false) && (
                          <div className="flex flex-wrap gap-1 mt-1">
                            {it.is_physical === false && (
                              <span className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-amber-50 text-amber-700 border border-amber-100">
                                Jasa
                              </span>
                            )}
                            {itemTaxes.map((label, ti) => (
                              <span key={ti} className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-blue-50 text-blue-700 border border-blue-100">
                                {label}
                              </span>
                            ))}
                          </div>
                        )}
                      </td>
                      <td className="py-2.5 px-3 text-right tabular-nums whitespace-nowrap">{it.quantity}</td>
                      <td className="py-2.5 px-3 text-right tabular-nums whitespace-nowrap">{formatIDR(it.price)}</td>
                      <td className="py-2.5 px-3 text-right tabular-nums whitespace-nowrap text-rose-600">
                        {lineDisc > 0 ? `-${formatIDR(lineDisc)}` : <span className="text-slate-300">—</span>}
                      </td>
                      <td className="py-2.5 px-3 text-right tabular-nums whitespace-nowrap font-medium text-slate-900">{formatIDR(lineTotal)}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>

          <div className="flex flex-col sm:flex-row justify-between gap-4 pt-2 border-t border-slate-100">
            <div className="text-xs text-slate-500 space-y-2 max-w-xs">
              {p.notes && (
                <div>
                  <div className="font-medium text-slate-400">Catatan</div>
                  <p className="text-slate-600 mt-0.5 whitespace-pre-line">{p.notes}</p>
                </div>
              )}
              {p.attachment_url && (
                <a href={p.attachment_url} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-xs font-medium text-blue-600 hover:underline">
                  <PaperclipIcon /> Lihat lampiran nota
                </a>
              )}
            </div>

            <div className="w-full sm:w-80 space-y-1.5 text-[13px] tabular-nums">
              <div className="flex justify-between text-slate-500">
                <span>Subtotal</span>
                <span>{formatIDR(p.subtotal)}</span>
              </div>
              {p.discount_amount > 0 && (
                <div className="flex justify-between text-rose-600">
                  <span>Diskon</span>
                  <span>-{formatIDR(p.discount_amount)}</span>
                </div>
              )}
              {p.other_fees > 0 && (
                <div className="flex justify-between text-slate-600">
                  <span>Biaya Tambahan</span>
                  <span>+{formatIDR(p.other_fees)}</span>
                </div>
              )}
              {taxSummary.hasTax && primaryDpp > 0 && (
                <div className="flex justify-between text-xs text-slate-500 pt-1.5 border-t border-slate-100">
                  <span>DPP (Dasar Pengenaan Pajak)</span>
                  <span className="font-medium text-slate-700">{formatIDR(primaryDpp)}</span>
                </div>
              )}
              {taxSummary.hasTax ? (
                taxSummary.taxLines.map((tl, i) => (
                  <div
                    key={`${tl.tax_id || tl.name}-${i}`}
                    className={`flex justify-between text-xs ${tl.tax_type === 'withholding_tax' ? 'text-amber-600' : 'text-blue-600'}`}
                  >
                    <span>
                      {tl.name} ({tl.rate}%)
                      <span className="text-[10.5px] text-slate-400 ml-1">
                        {tl.tax_type === 'sales_tax' ? (tl.is_creditable ? '• PKP' : '• Non-PKP') : '• Potong'}
                      </span>
                    </span>
                    <span className="font-medium">
                      {tl.tax_type === 'withholding_tax'
                        ? `-${formatIDR(tl.tax_amount)}`
                        : tl.is_inclusive
                          ? `(Inkl.) ${formatIDR(tl.tax_amount)}`
                          : `+${formatIDR(tl.tax_amount)}`}
                    </span>
                  </div>
                ))
              ) : (
                Number(p.tax_total || 0) !== 0 && (
                  <div className="flex justify-between text-slate-600">
                    <span>Pajak</span>
                    <span>{formatIDR(Number(p.tax_total))}</span>
                  </div>
                )
              )}

              <div className="flex justify-between text-sm font-semibold text-slate-900 pt-2 border-t border-slate-200">
                <span>Total</span>
                <span>{formatIDR(p.grand_total)}</span>
              </div>

              {/* Odoo-style inline payment lines */}
              {paymentsLoading ? (
                <div className="text-[11.5px] text-slate-400 italic py-1">Memuat rincian pembayaran...</div>
              ) : activePayments.length > 0 ? (
                <div className="space-y-1 pt-1">
                  {activePayments.map(pay => {
                    const writeOff = Number(pay.write_off_amount || 0)
                    return (
                      <div key={pay.id} className="flex justify-between items-start gap-2 text-xs text-emerald-700">
                        <span className="min-w-0 leading-snug">
                          ✓ Dibayar {formatDisplayDate(pay.date, 'short', timezone)}
                          <span className="text-slate-400 block text-[11px] truncate">{getAccountLabel(pay.payment_method_account_id)}</span>
                        </span>
                        <span className="shrink-0 font-medium text-right">
                          -{formatIDR(pay.amount)}
                          {writeOff !== 0 && <span className="block text-[10.5px] text-rose-500">Penyesuaian {formatIDR(writeOff)}</span>}
                        </span>
                      </div>
                    )
                  })}
                </div>
              ) : p.amount_paid > 0 ? (
                <div className="flex justify-between text-emerald-700 text-xs">
                  <span>✓ Dibayar</span>
                  <span>-{formatIDR(p.amount_paid)}</span>
                </div>
              ) : null}

              <div className={`flex justify-between text-sm font-semibold pt-2 border-t border-slate-200 ${balance > 0 && !isVoid ? 'text-red-600' : 'text-emerald-700'}`}>
                <span>Sisa Tagihan</span>
                <span>{isVoid ? formatIDR(0) : formatIDR(balance)}</span>
              </div>
            </div>
          </div>
        </div>

        {/* Zoho-style Payment History Card */}
        {!isDraft && (
          <div className="bg-white border border-slate-200 rounded-md shadow-xs overflow-hidden">
            <div className="px-4 py-2.5 border-b border-slate-100 flex items-center justify-between">
              <h3 className="text-xs font-semibold text-slate-800">Daftar Pembayaran ({payments.length})</h3>
              {canPay && (
                <button type="button" onClick={onPay} className="text-xs font-medium text-blue-600 hover:underline cursor-pointer">
                  + Catat Pembayaran
                </button>
              )}
            </div>
            {paymentsLoading ? (
              <div className="p-4 text-xs text-slate-400">Memuat riwayat pembayaran...</div>
            ) : payments.length === 0 ? (
              <div className="p-4 text-xs text-slate-400">
                {p.amount_paid > 0 ? `Pembayaran awal tercatat sebesar ${formatIDR(p.amount_paid)}.` : 'Belum ada pembayaran untuk tagihan ini.'}
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[440px] text-left text-xs border-collapse">
                  <thead>
                    <tr className="bg-[#f8fafc] border-b border-slate-200 text-[11px] font-medium text-slate-500">
                      <th className="py-2 px-4">Tanggal</th>
                      <th className="py-2 px-4">Kas / Bank</th>
                      <th className="py-2 px-4">Catatan</th>
                      <th className="py-2 px-4 text-right">Jumlah</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 text-slate-700">
                    {payments.map(pay => {
                      const isPayVoid = pay.status === 'void'
                      return (
                        <tr key={pay.id} className={isPayVoid ? 'opacity-50 line-through bg-slate-50/50' : ''}>
                          <td className="py-2.5 px-4 whitespace-nowrap">{formatDisplayDate(pay.date, 'short', timezone)}</td>
                          <td className="py-2.5 px-4">{getAccountLabel(pay.payment_method_account_id)}</td>
                          <td className="py-2.5 px-4 text-slate-500">
                            {pay.notes || '—'}
                            {isPayVoid && <span className="ml-1.5 no-underline inline-block text-[10px] px-1.5 py-0.5 rounded bg-slate-200 text-slate-600">Void</span>}
                          </td>
                          <td className="py-2.5 px-4 text-right font-medium tabular-nums whitespace-nowrap text-slate-900">
                            {formatIDR(pay.amount)}
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  )
}
