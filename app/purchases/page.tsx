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
  getCachedPurchaseReturns,
  getCachedPurchasesList,
  getCachedPurchaseSummary,
  invalidatePurchasePaymentsCache,
  invalidatePurchaseReturnsCache,
  removePurchaseFromCache,
  setCachedPurchaseLookups,
  setCachedPurchasePayments,
  setCachedPurchaseReturns,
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
  getPurchaseReturnStatus,
  Purchase,
  PURCHASE_VIEWS,
  PurchaseReturn,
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
  const [selectedReturns, setSelectedReturns] = useState<PurchaseReturn[]>([])
  const [returnsLoading, setReturnsLoading] = useState(false)
  const [returnRefreshKey, setReturnRefreshKey] = useState(0)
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
    if (!selectedId) {
      setSelectedReturns([])
      setReturnsLoading(false)
      return
    }
    let cancelled = false
    const cached = activeBizId ? getCachedPurchaseReturns(activeBizId, selectedId) : null
    if (cached) {
      setSelectedReturns(cached)
      setReturnsLoading(false)
    } else {
      setReturnsLoading(true)
    }
    let retQuery = supabase
      .from('purchase_returns')
      .select(
        'id, purchase_id, return_number, tax_return_number, return_date, status, settlement_method, include_tax, subtotal, tax_amount, total, payable_reduced_amount, cash_refund_amount, supplier_credit_amount, reason, notes, voided_at, void_reason, purchase_return_items(id, purchase_item_id, product_id, variant_id, description, is_physical, quantity, unit_cost, tax_amount, line_total)'
      )
      .eq('purchase_id', selectedId)
      .order('return_date', { ascending: false })
      .order('created_at', { ascending: false })
    if (activeBizId) retQuery = retQuery.eq('business_id', activeBizId)

    retQuery.then(({ data, error }) => {
      if (cancelled) return
      if (!error && data) {
        const rows = data as unknown as PurchaseReturn[]
        setSelectedReturns(rows)
        if (activeBizId) setCachedPurchaseReturns(activeBizId, selectedId, rows)
      } else if (!cached) {
        setSelectedReturns([])
      }
      setReturnsLoading(false)
    })
    return () => {
      cancelled = true
    }
  }, [selectedId, activeBizId, returnRefreshKey])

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
        setReturnRefreshKey(k => k + 1)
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
      invalidatePurchaseReturnsCache(activeBizId, res.purchaseId)
      if (updatedItem) upsertPurchaseInCache(activeBizId, updatedItem, true)
    }
    setReturnRefreshKey(k => k + 1)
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
    const ret = getPurchaseReturnStatus(p)
    return (
      <span className="inline-flex flex-wrap items-center gap-1">
        <span className={`inline-flex whitespace-nowrap text-[11px] font-medium px-2 py-0.5 rounded border ${TONE_CLASSES[s.tone]}`}>{s.label}</span>
        {ret.level !== 'none' && (
          <span
            title={`Total retur aktif: ${formatIDR(ret.returnedTotal)}`}
            className="inline-flex whitespace-nowrap text-[11px] font-medium px-2 py-0.5 rounded border text-rose-700 bg-rose-50 border-rose-200"
          >
            {ret.label}
          </span>
        )}
      </span>
    )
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
    {
      label: 'Total Hutang',
      value: summary?.totalPayable,
      sub: 'Tagihan belum lunas',
      labelTone: 'text-blue-600',
      valueTone: 'text-blue-800',
      onClick: () => setView('unpaid')
    },
    {
      label: 'Jatuh Tempo',
      value: summary?.overdueAmount,
      sub: `${summary?.overdueCount ?? 0} pembelian`,
      labelTone: 'text-rose-600',
      valueTone: 'text-rose-700',
      onClick: () => setView('overdue')
    },
    {
      label: 'Jatuh Tempo ≤ 7 Hari',
      value: summary?.dueSoonAmount,
      sub: `${summary?.dueSoonCount ?? 0} pembelian`,
      labelTone: 'text-amber-600',
      valueTone: 'text-amber-700',
      onClick: () => setView('unpaid')
    },
    {
      label: 'Dibayar Bulan Ini',
      value: summary?.paidThisMonth,
      sub: 'Pembayaran ke pemasok',
      labelTone: 'text-emerald-600',
      valueTone: 'text-emerald-700',
      onClick: undefined
    }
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
        {/* Zoho/Invoice-style segmented KPI bar */}
        <div className="bg-white border border-slate-200 rounded-lg grid grid-cols-2 xl:grid-cols-4 divide-y xl:divide-y-0 xl:divide-x divide-slate-200 overflow-hidden">
          {kpis.map((k, idx) => {
            const formattedVal = summary ? formatIDR(k.value || 0) : '—'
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
                <div className={`text-[11px] font-semibold uppercase tracking-wider truncate ${k.labelTone}`}>{k.label}</div>
                <div title={formattedVal} className={`text-base xl:text-lg font-bold tabular-nums mt-1 truncate ${k.valueTone}`}>
                  {formattedVal}
                </div>
                <div className="text-[11px] text-slate-400 mt-0.5 truncate">{k.sub}</div>
              </button>
            )
          })}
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

        <div className={splitMode ? 'grid grid-cols-[280px_minmax(0,1fr)] xl:grid-cols-[310px_minmax(0,1fr)] 2xl:grid-cols-[340px_minmax(0,1fr)] gap-3 xl:gap-4 items-start' : ''}>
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
                      className={`w-full text-left px-3 py-2.5 xl:px-4 xl:py-3 hover:bg-slate-50 transition-colors cursor-pointer ${active ? 'bg-blue-50/70 border-l-[3px] border-blue-600' : ''}`}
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
                      <div className="mt-2 flex flex-wrap items-center gap-2">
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
              returns={selectedReturns}
              returnsLoading={returnsLoading}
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
            returns={selectedReturns}
            returnsLoading={returnsLoading}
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
            if (activeBizId) {
              invalidateAccountingReportCache(activeBizId)
              invalidatePurchaseReturnsCache(activeBizId, detailModalPurchase.id)
            }
            setReturnRefreshKey(k => k + 1)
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
  returns: PurchaseReturn[]
  returnsLoading: boolean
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

function getReturnSettlementLabel(method: PurchaseReturn['settlement_method']): string {
  if (method === 'reduce_payable') return 'Potong Hutang'
  if (method === 'cash_refund') return 'Refund Kas / Bank'
  return 'Kredit Pemasok'
}

function PurchaseDetailPane({
  purchase: p,
  businessName,
  accounts,
  payments,
  paymentsLoading,
  returns,
  returnsLoading,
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
  const [openMenu, setOpenMenu] = useState<'print' | 'more' | null>(null)

  useEffect(() => {
    if (!openMenu) return
    const onDown = (e: MouseEvent) => {
      if ((e.target as HTMLElement | null)?.closest('[data-purchase-toolbar-menu="true"]')) return
      setOpenMenu(null)
    }
    document.addEventListener('mousedown', onDown, true)
    return () => document.removeEventListener('mousedown', onDown, true)
  }, [openMenu])

  const handlePrintPdf = (mode: PurchasePdfMode) => {
    setOpenMenu(null)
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
  const retStatus = getPurchaseReturnStatus(p)
  const nonPayableReturnAmount = Math.max(0, retStatus.returnedTotal - retStatus.returnedPayable)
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

  const isDraft = p.document_status === 'draft'
  const isVoid = p.document_status === 'void'
  const canEdit = !isVoid
  const canReceive = !isDraft && !isVoid && p.receipt_status !== 'full'
  const canPay = !isDraft && !isVoid && p.payment_status !== 'paid'
  const canReturn = !isDraft && !isVoid && p.receipt_status !== 'none'

  const ribbonInfo = (() => {
    const rec = p.receipt_status || 'full'
    if (isVoid) return { label: 'VOID', cls: 'bg-rose-600 text-white' }
    if (isDraft) return { label: 'DRAFT', cls: 'bg-slate-500 text-white' }
    if (rec === 'full' && p.payment_status === 'paid') return { label: 'SELESAI', cls: 'bg-emerald-500 text-white' }
    if (p.payment_status === 'paid') return { label: 'LUNAS', cls: 'bg-emerald-500 text-white' }
    if (p.due_date && p.due_date < today) return { label: 'JATUH TEMPO', cls: 'bg-rose-600 text-white' }
    if (rec === 'none') return { label: 'DIPESAN', cls: 'bg-blue-600 text-white' }
    if (rec === 'partial') return { label: 'PARSIAL', cls: 'bg-purple-600 text-white' }
    if (p.payment_status === 'partial') return { label: 'DP / SEBAGIAN', cls: 'bg-blue-600 text-white' }
    return { label: 'BELUM BAYAR', cls: 'bg-amber-500 text-white' }
  })()

  return (
    <section
      className={`bg-[#f3f4f6] ${
        inModal ? 'min-h-full' : 'border border-slate-200 rounded-lg overflow-hidden sticky top-[68px] z-20 min-w-0'
      }`}
    >
      {/* Zoho/Invoice-style 2-Row Header */}
      <div className={`bg-white ${inModal ? 'sticky top-0 z-20' : ''}`}>
        {/* Row 1: Top Title Row */}
        <div className="px-4 py-2.5 flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="text-[11px] font-medium text-slate-400 truncate">Unit: {businessName}</div>
            <div className="flex flex-wrap items-center gap-2 mt-0.5">
              {!inModal && <h2 className="text-base font-bold text-slate-900 truncate">{p.purchase_number}</h2>}
              <StatusBadge p={p} />
            </div>
          </div>

          <div className="flex items-center gap-3 shrink-0 pt-0.5">
            <button
              type="button"
              onClick={onOpenFull}
              className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-600 hover:text-blue-600 transition-colors cursor-pointer"
            >
              <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
              </svg>
              <span>Jurnal &amp; Riwayat</span>
            </button>
            {!inModal && (
              <button
                type="button"
                onClick={onClose}
                className="p-1 text-slate-400 hover:text-slate-700 rounded hover:bg-slate-100 cursor-pointer"
                title="Tutup panel"
                aria-label="Tutup panel"
              >
                <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <path d="M18 6 6 18" />
                  <path d="m6 6 12 12" />
                </svg>
              </button>
            )}
          </div>
        </div>

        {/* Row 2: Zoho/Invoice-style Segmented Action Toolbar */}
        <div className="border-y border-slate-200 bg-slate-50/70 flex flex-wrap items-center divide-x divide-slate-200 text-xs">
          {canEdit && (
            <button
              type="button"
              onClick={onEdit}
              className="inline-flex items-center gap-1.5 px-3 py-2 font-medium text-slate-700 hover:bg-white hover:text-blue-600 transition-colors cursor-pointer"
            >
              <svg className="w-3.5 h-3.5 text-slate-500" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="M12 20h9" />
                <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
              </svg>
              <span>Edit</span>
            </button>
          )}

          {canReceive && (
            <button
              type="button"
              onClick={onReceive}
              className="inline-flex items-center gap-1.5 px-3 py-2 font-semibold text-indigo-600 hover:bg-white transition-colors cursor-pointer"
            >
              <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z" />
                <path d="m3.3 7 8.7 5 8.7-5" />
                <path d="M12 22V12" />
              </svg>
              <span>Terima Barang</span>
            </button>
          )}

          {canPay && (
            <button
              type="button"
              onClick={onPay}
              className="inline-flex items-center gap-1.5 px-3 py-2 font-semibold text-blue-600 hover:bg-white transition-colors cursor-pointer"
            >
              <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <rect width="20" height="14" x="2" y="5" rx="2" />
                <line x1="2" x2="22" y1="10" y2="10" />
              </svg>
              <span>Catat Pembayaran</span>
            </button>
          )}

          {/* PDF / Print Dropdown */}
          <div className="relative" data-purchase-toolbar-menu="true">
            <button
              type="button"
              onClick={() => setOpenMenu(prev => (prev === 'print' ? null : 'print'))}
              className="inline-flex items-center gap-1.5 px-3 py-2 font-medium text-slate-700 hover:bg-white hover:text-blue-600 transition-colors cursor-pointer"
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
            {openMenu === 'print' && (
              <div className="absolute left-0 top-full mt-1 w-56 bg-white border border-slate-200 rounded-lg shadow-lg py-1 z-30">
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

          {/* More Actions (⋮) */}
          <div className="relative" data-purchase-toolbar-menu="true">
            <button
              type="button"
              onClick={() => setOpenMenu(prev => (prev === 'more' ? null : 'more'))}
              className="inline-flex items-center justify-center px-2.5 py-2 text-slate-600 hover:bg-white hover:text-slate-900 transition-colors cursor-pointer"
              title="Menu lainnya"
              aria-label="Menu lainnya"
            >
              <svg className="w-4 h-4" viewBox="0 0 24 24" fill="currentColor">
                <circle cx="12" cy="5" r="1.6" />
                <circle cx="12" cy="12" r="1.6" />
                <circle cx="12" cy="19" r="1.6" />
              </svg>
            </button>

            {openMenu === 'more' && (
              <div className="absolute left-0 sm:left-auto sm:right-0 top-full mt-1 w-52 bg-white border border-slate-200 rounded-lg shadow-lg py-1 z-30">
                {canReturn && (
                  <button
                    type="button"
                    onClick={() => {
                      setOpenMenu(null)
                      onReturn()
                    }}
                    className="w-full text-left px-3 py-2 text-xs text-rose-700 hover:bg-rose-50 font-medium cursor-pointer"
                  >
                    Retur Barang
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    setOpenMenu(null)
                    onDuplicate()
                  }}
                  className="w-full text-left px-3 py-2 text-xs text-slate-700 hover:bg-slate-50 font-medium cursor-pointer"
                >
                  Duplikat Pembelian
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setOpenMenu(null)
                    onOpenFull()
                  }}
                  className="w-full text-left px-3 py-2 text-xs text-slate-700 hover:bg-slate-50 font-medium cursor-pointer"
                >
                  Lihat Jurnal &amp; Riwayat
                </button>
                {!isVoid && (
                  <button
                    type="button"
                    onClick={() => {
                      setOpenMenu(null)
                      onDelete()
                    }}
                    className="w-full text-left px-3 py-2 text-xs text-red-600 hover:bg-red-50 font-medium border-t border-slate-100 cursor-pointer"
                  >
                    {isDraft ? 'Hapus Draft' : 'Batalkan (Void)'}
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Paper document sheet with Zoho Corner Ribbon */}
      <div className={inModal ? 'p-3 sm:p-4 space-y-4' : 'p-3 xl:p-4 max-h-[calc(100vh-8.5rem)] overflow-y-auto space-y-4'}>
        <div className="relative bg-white border border-slate-200 rounded-md shadow-xs p-4 xl:p-5 space-y-5 overflow-hidden">
          <div className="pointer-events-none absolute top-0 left-0 w-28 h-28 overflow-hidden z-10">
            <div
              className={`absolute top-5 -left-8 w-32 text-center py-0.5 text-[10px] font-bold uppercase tracking-wider shadow-xs -rotate-45 ${ribbonInfo.cls}`}
            >
              {ribbonInfo.label}
            </div>
          </div>

          <div className="flex flex-wrap justify-between gap-4 border-b border-slate-100 pb-4 pl-8">
            <div>
              <div className="text-[11px] font-medium text-slate-400">Pemasok</div>
              <div className="text-base font-semibold text-slate-900 mt-0.5">{p.suppliers?.name || 'Tanpa Pemasok'}</div>
              {p.supplier_reference && <div className="text-xs text-slate-500 mt-1">Ref. Pemasok: {p.supplier_reference}</div>}
            </div>
            <div className="grid grid-cols-2 gap-x-5 gap-y-1.5 text-xs text-right">
              <span className="text-slate-400">Tanggal</span>
              <span className="font-medium text-slate-800">{formatDisplayDate(p.date, 'medium', timezone)}</span>
              <span className="text-slate-400">Jatuh Tempo</span>
              <span className="font-medium text-slate-800">{p.due_date ? formatDisplayDate(p.due_date, 'medium', timezone) : '—'}</span>
            </div>
          </div>

          <div className="overflow-x-auto -mx-2 px-2">
            <table className="w-full min-w-[420px] text-left text-[13px] border-collapse">
              <thead>
                <tr className="bg-[#f8fafc] border-y border-slate-200 text-[11.5px] font-medium text-slate-500">
                  <th className="py-2 px-2.5 xl:px-3">Barang</th>
                  <th className="py-2 px-2.5 xl:px-3 text-right">Qty</th>
                  <th className="py-2 px-2.5 xl:px-3 text-right">Harga</th>
                  <th className="py-2 px-2.5 xl:px-3 text-right">Diskon</th>
                  <th className="py-2 px-2.5 xl:px-3 text-right">Jumlah</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-slate-700">
                {items.map((it, i) => {
                  const lineDisc = Math.round(Number(it.discount || 0))
                  const lineTotal = Math.max(0, Math.round(Number(it.quantity) * Number(it.price)) - lineDisc)
                  const itemTaxes = Array.isArray(it.tax_ids) ? it.tax_ids.map(id => taxById.get(id)).filter(Boolean) : []
                  return (
                    <tr key={i}>
                      <td className="py-2.5 px-2.5 xl:px-3">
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
                      <td className="py-2.5 px-2.5 xl:px-3 text-right tabular-nums whitespace-nowrap">{it.quantity}</td>
                      <td className="py-2.5 px-2.5 xl:px-3 text-right tabular-nums whitespace-nowrap">{formatIDR(it.price)}</td>
                      <td className="py-2.5 px-2.5 xl:px-3 text-right tabular-nums whitespace-nowrap text-rose-600">
                        {lineDisc > 0 ? `-${formatIDR(lineDisc)}` : <span className="text-slate-300">—</span>}
                      </td>
                      <td className="py-2.5 px-2.5 xl:px-3 text-right tabular-nums whitespace-nowrap font-medium text-slate-900">{formatIDR(lineTotal)}</td>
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

            <div className="w-full sm:w-72 xl:w-80 space-y-1.5 text-[13px] tabular-nums">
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

              {retStatus.returnedPayable > 0 && (
                <div className="flex justify-between text-rose-600 text-xs">
                  <span>Potongan Retur</span>
                  <span className="font-medium">-{formatIDR(retStatus.returnedPayable)}</span>
                </div>
              )}

              {nonPayableReturnAmount > 0.01 && (
                <div className="flex justify-between text-rose-600 text-xs">
                  <span>Retur (Refund / Kredit)</span>
                  <span className="font-medium">{formatIDR(nonPayableReturnAmount)}</span>
                </div>
              )}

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

        {/* Zoho-style Return History Card */}
        {!isDraft && (returns.length > 0 || retStatus.level !== 'none') && (
          <div className="bg-white border border-slate-200 rounded-md shadow-xs overflow-hidden">
            <div className="px-4 py-2.5 border-b border-slate-100 flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <h3 className="text-xs font-semibold text-slate-800">Riwayat Retur ({returns.length})</h3>
                {retStatus.level !== 'none' && (
                  <span className="text-[10.5px] font-medium px-1.5 py-0.5 rounded bg-rose-50 text-rose-700 border border-rose-200">
                    Total Aktif {formatIDR(retStatus.returnedTotal)}
                  </span>
                )}
              </div>
              {canReturn && retStatus.level !== 'full' && (
                <button type="button" onClick={onReturn} className="text-xs font-medium text-rose-600 hover:underline cursor-pointer">
                  + Retur Barang
                </button>
              )}
            </div>
            {returnsLoading ? (
              <div className="p-4 text-xs text-slate-400">Memuat riwayat retur...</div>
            ) : returns.length === 0 ? (
              <div className="p-4 text-xs text-slate-400">
                Total retur tercatat sebesar {formatIDR(retStatus.returnedTotal)}.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full min-w-[460px] text-left text-xs border-collapse">
                  <thead>
                    <tr className="bg-[#f8fafc] border-b border-slate-200 text-[11px] font-medium text-slate-500">
                      <th className="py-2 px-4">No. Retur &amp; Tanggal</th>
                      <th className="py-2 px-4">Penyelesaian</th>
                      <th className="py-2 px-4">Rincian</th>
                      <th className="py-2 px-4 text-right">Total Retur</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 text-slate-700">
                    {returns.map(ret => {
                      const isRetVoid = ret.status === 'void'
                      const retItems = Array.isArray(ret.purchase_return_items) ? ret.purchase_return_items : []
                      return (
                        <tr key={ret.id} className={isRetVoid ? 'opacity-50 line-through bg-slate-50/50' : ''}>
                          <td className="py-2.5 px-4 whitespace-nowrap align-top">
                            <div className="font-medium text-slate-900">{ret.return_number}</div>
                            <div className="text-[11px] text-slate-400">{formatDisplayDate(ret.return_date, 'short', timezone)}</div>
                            {ret.tax_return_number && (
                              <div className="text-[10.5px] text-blue-600 no-underline">Nota Retur: {ret.tax_return_number}</div>
                            )}
                          </td>
                          <td className="py-2.5 px-4 whitespace-nowrap align-top">
                            <div>{getReturnSettlementLabel(ret.settlement_method)}</div>
                            <span
                              className={`mt-1 no-underline inline-block text-[10px] font-medium px-1.5 py-0.5 rounded ${
                                isRetVoid ? 'bg-slate-200 text-slate-600' : 'bg-rose-50 text-rose-700 border border-rose-200'
                              }`}
                            >
                              {isRetVoid ? 'Void' : 'Posted'}
                            </span>
                          </td>
                          <td className="py-2.5 px-4 text-slate-600 align-top">
                            {retItems.length > 0 ? (
                              <ul className="space-y-0.5">
                                {retItems.map(it => (
                                  <li key={it.id} className="leading-snug">
                                    <span className="font-medium text-slate-800">{it.quantity}×</span> {it.description}
                                  </li>
                                ))}
                              </ul>
                            ) : (
                              <span className="text-slate-400">—</span>
                            )}
                            {ret.reason && <div className="text-[11px] text-slate-400 mt-1">Alasan: {ret.reason}</div>}
                          </td>
                          <td className="py-2.5 px-4 text-right font-medium tabular-nums whitespace-nowrap text-rose-700 align-top">
                            {formatIDR(ret.total)}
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
