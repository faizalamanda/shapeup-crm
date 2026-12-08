"use client"
import { useState, useEffect, useMemo, useCallback } from 'react'
import Link from 'next/link'
import { supabase } from '@/lib/supabase'
import { fetchAllSupabaseRows } from '@/lib/chunkedQueryHelper'
import { useUserContext } from '@/components/UserContext'
import { OrderStats } from './components/OrderStats'
import { OrderTable } from './components/OrderTable'
import { OrderCharts } from './components/OrderCharts'
import { FilterBar, OrderFilterRule } from './components/FilterBar'
import { OrderDetailModal } from './components/OrderDetailModal'
import { OrderExportModal } from './components/OrderExportModal'
import { OrderStatsSkeleton, OrderChartsSkeleton, OrderTableSkeleton } from './components/Skeletons'
import { Pagination } from '../components/Pagination'

const CACHE_TTL_MS   = 5 * 60 * 1000  // 5 minutes
const STALE_RECHECK  = 2 * 60 * 1000  // Background refresh after 2 minutes

type CachePayload = {
  metrics: any
  orders: any[]
  total: number
  ts: number
  businessId: string
}

function getCacheKey(bid: string) {
  return `su_orders_${bid}`
}

function readCache(bid: string): CachePayload | null {
  try {
    const raw = localStorage.getItem(getCacheKey(bid))
    if (!raw) return null
    const parsed: CachePayload = JSON.parse(raw)
    if (Date.now() - parsed.ts > CACHE_TTL_MS) return null
    return parsed
  } catch {
    return null
  }
}

function writeCache(bid: string, payloadData: { metrics: any; orders: any[]; total: number }) {
  try {
    const payload: CachePayload = {
      ...payloadData,
      ts: Date.now(),
      businessId: bid
    }
    localStorage.setItem(getCacheKey(bid), JSON.stringify(payload))
  } catch {
    // localStorage might be full — silently ignore
  }
}

export default function OrderPage() {
  // Using singleton supabase client from @/lib/supabase

  const [orders, setOrders]                     = useState<any[]>([])
  const [totalCount, setTotalCount]             = useState<number>(0)
  const [metrics, setMetrics]                   = useState<any>(null)
  const [isFetching, setIsFetching]             = useState(false)
  const [isBackground, setIsBackground]         = useState(false)
  const [currentPage, setCurrentPage]           = useState<number>(1)
  const [pageSize, setPageSize]                 = useState<number>(25)

  const [selectedOrder, setSelectedOrder]       = useState<any>(null)
  const [searchQuery, setSearchQuery]           = useState('')
  const [rules, setRules]                       = useState<OrderFilterRule[]>([])
  const [showCharts, setShowCharts]             = useState(false)
  const [activeBiz, setActiveBiz]               = useState<any>(null)
  const [activeBizId, setActiveBizId]           = useState<string | null>(null)
  const [isExportModalOpen, setIsExportModalOpen] = useState(false)

  // Serialize rules to use in useEffect dependency
  const serializedRules = JSON.stringify(rules)

  // ─── Fetcher function for metrics and orders page ──────────────────
  const fetchMetricsAndOrders = useCallback(async (
    businessId: string,
    search: string,
    rulesArray: OrderFilterRule[],
    page: number,
    limit: number,
    isBg = false
  ) => {
    if (!isBg) {
      setIsFetching(true)
    } else {
      setIsBackground(true)
    }

    const offset = (page - 1) * limit

    try {
      // 1. Fetch metrics (aggregated over all filtered data)
      const { data: metricsData, error: metricsErr } = await supabase
        .rpc('get_order_analytics_metrics', {
          p_business_id: businessId,
          p_search: search,
          p_rules: rulesArray
        })

      if (metricsErr) throw metricsErr
      setMetrics(metricsData)
      const total = metricsData?.stats?.total_orders ?? 0
      setTotalCount(total)

      // 2. Fetch target page of orders
      const { data: ordersData, error: ordersErr } = await supabase
        .rpc('get_order_list', {
          p_business_id: businessId,
          p_search: search,
          p_rules: rulesArray,
          p_limit: limit,
          p_offset: offset
        })

      if (ordersErr) throw ordersErr
      const pageOrders = ordersData || []
      setOrders(pageOrders)

      // Write to cache only for empty filters on page 1
      if (!search && rulesArray.length === 0 && page === 1 && limit === 25) {
        writeCache(businessId, { metrics: metricsData, orders: pageOrders, total })
      }
    } catch (err) {
      console.error('[ShapeUp] Error fetching orders & metrics:', err)
    } finally {
      setIsFetching(false)
      setIsBackground(false)
    }
  }, [supabase])

  const { activeBusiness } = useUserContext()

  // ─── Load profile / active business ID from UserContext ──────────────────
  useEffect(() => {
    if (activeBusiness?.id) {
      setActiveBizId(activeBusiness.id)
      setActiveBiz(activeBusiness)
    }
  }, [activeBusiness])

  // ─── Refresh when active business, applied filters, or page change ───────────────
  useEffect(() => {
    if (!activeBizId) return

    const rulesArray = JSON.parse(serializedRules)

    // Check if we can use cache (only for empty filters on page 1)
    const isDefaultFilters = !searchQuery && rulesArray.length === 0 && currentPage === 1 && pageSize === 25
    if (isDefaultFilters) {
      const cached = readCache(activeBizId)
      if (cached) {
        setMetrics(cached.metrics)
        setOrders(cached.orders)
        setTotalCount(cached.total)

        // Background revalidation
        const age = Date.now() - cached.ts
        if (age > STALE_RECHECK) {
          fetchMetricsAndOrders(activeBizId, searchQuery, rulesArray, currentPage, pageSize, true)
        }
        return
      }
    }

    // Otherwise, fetch fresh data for selected page & applied search/filters
    fetchMetricsAndOrders(activeBizId, searchQuery, rulesArray, currentPage, pageSize, false)
  }, [activeBizId, searchQuery, serializedRules, currentPage, pageSize, fetchMetricsAndOrders])

  // ─── Master Static Dropdown Data for Filters (Never changes on search) ───
  const availableStatuses = useMemo(() => [
    'completed',
    'processing',
    'pending',
    'failed',
    'cancelled',
    'shipped',
    'on-hold',
    'return-request',
    'refunded',
    'trash',
    'draft',
  ], [])

  const availablePaymentMethods = useMemo(() => [
    'cod',
    'bacs',
    'bank_transfer',
    'midtrans',
    'manual',
    'cash',
    'qris',
    'credit_card',
    'ewallet',
  ], [])

  const availableOrderSources = useMemo(() => {
    const defaults = [
      'WooCommerce',
      'Invoice',
      'POS',
      'Manual',
      'Shopee',
      'Tokopedia',
      'TikTok',
      'Lazada',
      'WhatsApp',
      'Instagram',
    ]
    const lowerMap = new Map<string, string>()
    defaults.forEach(s => lowerMap.set(s.toLowerCase(), s))
    orders.forEach(o => {
      const ch = String(o.raw_source_data?.source_order?.channel || o.source_platform || '').trim()
      if (ch && !lowerMap.has(ch.toLowerCase())) {
        lowerMap.set(ch.toLowerCase(), ch)
      }
    })
    if (typeof window !== 'undefined' && activeBizId) {
      try {
        const rawLocal = localStorage.getItem(`su_invoice_custom_opts_${activeBizId}`)
        if (rawLocal) {
          const parsed = JSON.parse(rawLocal)
          if (Array.isArray(parsed.custom_channels)) {
            parsed.custom_channels.forEach((ch: string) => {
              const s = String(ch || '').trim()
              if (s && !lowerMap.has(s.toLowerCase())) lowerMap.set(s.toLowerCase(), s)
            })
          }
        }
      } catch {
        // ignore
      }
    }
    return Array.from(lowerMap.values())
  }, [orders, activeBizId])

  const [availableProducts, setAvailableProducts] = useState<string[]>([])

  useEffect(() => {
    if (!activeBizId) return
    async function loadProducts() {
      try {
        const data = await fetchAllSupabaseRows<{ name: string }>((from, to) =>
          supabase
            .from('products')
            .select('name')
            .eq('business_id', activeBizId)
            .order('name', { ascending: true })
            .order('id', { ascending: true })
            .range(from, to)
        )
        if (data && data.length > 0) {
          setAvailableProducts(Array.from(new Set(data.map(p => p.name).filter(Boolean))).sort())
        }
      } catch (err) {
        console.error('[ShapeUp] Error loading products for filter:', err)
      }
    }
    loadProducts()
  }, [activeBizId, supabase])

  const isLoadingFirst = isFetching && orders.length === 0

  return (
    <div style={{ paddingBottom: '48px' }}>

      {/* ── Page Header ───────────────────────────────────────────────────── */}
      <div style={{
        display: 'flex', flexDirection: 'column', gap: '4px',
        borderBottom: '1px solid var(--su-border)',
        paddingBottom: '20px', marginBottom: '24px',
      }}>
        <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', flexWrap: 'wrap', gap: '12px' }}>
          <div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '6px' }}>
              <span style={{
                fontSize: '9px', fontWeight: 800, letterSpacing: '0.2em', textTransform: 'uppercase',
                color: 'var(--su-primary)', background: 'var(--su-primary-light)',
                padding: '3px 10px', borderRadius: '99px',
                border: '1px solid rgba(37,99,235,0.15)',
              }}>Pesanan & Transaksi</span>
              {activeBiz && (
                <span style={{
                  fontSize: '9px', fontWeight: 800, letterSpacing: '0.12em', textTransform: 'uppercase',
                  color: 'var(--su-accent-dark)', background: 'var(--su-accent-light)',
                  padding: '3px 10px', borderRadius: '99px',
                  border: '1px solid rgba(245,158,11,0.2)',
                }}>📍 {activeBiz.name}</span>
              )}
            </div>
            <h1 style={{ fontSize: '22px', fontWeight: 800, letterSpacing: '-0.02em', color: 'var(--su-text)', margin: 0, lineHeight: 1.2 }}>
              Analisa & Segmentasi Pesanan
            </h1>
            <p style={{ fontSize: '13px', color: 'var(--su-text-muted)', marginTop: '4px', fontWeight: 400 }}>
              Pantau total omzet, net sales, rata-rata order, dan segmentasi transaksi secara real-time.
            </p>
          </div>

          {/* Live data counter */}
          <div style={{ textAlign: 'right', flexShrink: 0 }}>
            <div style={{ fontSize: '22px', fontWeight: 800, color: 'var(--su-text)', lineHeight: 1.1 }}>
              {totalCount.toLocaleString('id-ID')}
            </div>
            <div style={{ fontSize: '10px', fontWeight: 600, color: 'var(--su-text-faint)', textTransform: 'uppercase', letterSpacing: '0.14em' }}>
              Total Transaksi
            </div>
          </div>
        </div>

        {/* Background revalidation indicator */}
        {isBackground && (
          <div style={{
            display: 'flex', alignItems: 'center', gap: '6px', marginTop: '8px',
            fontSize: '10px', fontWeight: 600, color: 'var(--su-text-faint)',
          }}>
            <div style={{ width: '6px', height: '6px', borderRadius: '50%', background: 'var(--su-accent)' }} className="su-pulse-bar" />
            Menyinkronkan data transaksi di background...
          </div>
        )}
      </div>

      {/* ── Filter Bar (FB Ads Style Unified Search Bar ABOVE Metrics) ─────── */}
      <FilterBar
        searchQuery={searchQuery}
        rules={rules}
        onApplyFilters={(newQuery, newRules) => {
          setSearchQuery(newQuery)
          setRules(newRules)
          setCurrentPage(1)
        }}
        showCharts={showCharts}
        setShowCharts={setShowCharts}
        availableStatuses={availableStatuses}
        availablePaymentMethods={availablePaymentMethods}
        availableOrderSources={availableOrderSources}
        availableProducts={availableProducts}
        isFetching={isFetching}
      />

      {/* ── KPI Stats (Metrics Cards BELOW Search Bar) ───────────────────── */}
      {isLoadingFirst ? <OrderStatsSkeleton /> : <OrderStats stats={metrics?.stats ?? null} />}

      {/* ── Charts ────────────────────────────────────────────────────────── */}
      {showCharts && (isLoadingFirst ? <OrderChartsSkeleton /> : <OrderCharts data={metrics} />)}

      {/* ── Order Table ───────────────────────────────────────────────────── */}
      <div>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '10px', padding: '0 2px', flexWrap: 'wrap', gap: '8px' }}>
          <p style={{ fontSize: '11px', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.14em', color: 'var(--su-text-faint)', margin: 0 }}>
            {isLoadingFirst ? 'Memuat data...' : `Halaman ${currentPage} dari ${Math.max(1, Math.ceil(totalCount / pageSize))} (${totalCount.toLocaleString('id-ID')} total pesanan)`}
          </p>
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
            {isFetching && orders.length > 0 && (
              <span style={{ fontSize: '10px', color: 'var(--su-accent)', fontWeight: 600 }}>
                • Memperbarui...
              </span>
            )}
            <Link
              href="/orders/import"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
                padding: '6px 12px',
                borderRadius: '8px',
                fontSize: '11px',
                fontWeight: 700,
                textTransform: 'uppercase',
                letterSpacing: '0.04em',
                background: 'var(--su-primary-light, #EEF2FF)',
                color: 'var(--su-primary, #4F46E5)',
                border: '1px solid rgba(79, 70, 229, 0.25)',
                transition: 'all 0.15s',
                boxShadow: '0 1px 2px rgba(0,0,0,0.04)',
                textDecoration: 'none',
              }}
              onMouseEnter={e => {
                e.currentTarget.style.background = '#E0E7FF'
                e.currentTarget.style.borderColor = '#4F46E5'
              }}
              onMouseLeave={e => {
                e.currentTarget.style.background = 'var(--su-primary-light, #EEF2FF)'
                e.currentTarget.style.borderColor = 'rgba(79, 70, 229, 0.25)'
              }}
              title="Import data pesanan massal dari Excel atau CSV"
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                <polyline points="7 10 12 5 17 10" />
                <line x1="12" y1="5" x2="12" y2="17" />
              </svg>
              <span>Import Pesanan</span>
            </Link>

            <button
              type="button"
              onClick={() => setIsExportModalOpen(true)}
              disabled={isLoadingFirst}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: '6px',
                padding: '6px 12px',
                borderRadius: '8px',
                fontSize: '11px',
                fontWeight: 700,
                textTransform: 'uppercase',
                letterSpacing: '0.04em',
                cursor: isLoadingFirst ? 'not-allowed' : 'pointer',
                background: 'white',
                color: '#16A34A',
                border: '1px solid rgba(22, 163, 74, 0.3)',
                transition: 'all 0.15s',
                boxShadow: '0 1px 2px rgba(0,0,0,0.04)',
              }}
              onMouseEnter={e => {
                e.currentTarget.style.background = '#F0FDF4'
                e.currentTarget.style.borderColor = '#16A34A'
              }}
              onMouseLeave={e => {
                e.currentTarget.style.background = 'white'
                e.currentTarget.style.borderColor = 'rgba(22, 163, 74, 0.3)'
              }}
              title="Ekspor data pesanan ke Excel (.xlsx) atau CSV (.csv)"
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                <polyline points="7 10 12 15 17 10" />
                <line x1="12" y1="15" x2="12" y2="3" />
              </svg>
              <span>Ekspor Data</span>
            </button>
          </div>
        </div>
        {isLoadingFirst ? <OrderTableSkeleton /> : (
          <>
            <Pagination
              currentPage={currentPage}
              totalCount={totalCount}
              pageSize={pageSize}
              onPageChange={(page) => setCurrentPage(page)}
              onPageSizeChange={(newSize) => {
                setPageSize(newSize)
                setCurrentPage(1)
              }}
              isLoading={isFetching}
              position="top"
            />
            <OrderTable
              orders={orders}
              onSelectOrder={(order) => setSelectedOrder(order)}
              timezone={activeBiz?.timezone}
            />
            <Pagination
              currentPage={currentPage}
              totalCount={totalCount}
              pageSize={pageSize}
              onPageChange={(page) => setCurrentPage(page)}
              onPageSizeChange={(newSize) => {
                setPageSize(newSize)
                setCurrentPage(1)
              }}
              isLoading={isFetching}
              position="bottom"
            />
          </>
        )}
      </div>

      {/* ── Order Detail Modal ────────────────────────────────────────────── */}
      <OrderDetailModal 
        order={selectedOrder} 
        onClose={() => setSelectedOrder(null)} 
        timezone={activeBiz?.timezone}
        onOrderUpdated={() => {
          if (activeBizId) {
            fetchMetricsAndOrders(activeBizId, searchQuery, rules, currentPage, pageSize, true)
          }
        }}
      />

      {/* ── Order Export Modal ────────────────────────────────────────────── */}
      <OrderExportModal
        isOpen={isExportModalOpen}
        onClose={() => setIsExportModalOpen(false)}
        businessId={activeBiz?.id}
        businessName={activeBiz?.name}
        businessTimezone={activeBiz?.timezone}
        searchQuery={searchQuery}
        rules={rules}
        currentPageOrders={orders}
        totalFilteredCount={totalCount}
      />
    </div>
  )
}