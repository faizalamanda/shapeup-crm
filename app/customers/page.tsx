"use client"
import { useState, useEffect, useMemo, useCallback } from 'react'
import Link from 'next/link'
import { supabase } from '@/lib/supabase'
import { fetchAllSupabaseRows } from '@/lib/chunkedQueryHelper'
import { useUserContext } from '@/components/UserContext'
import { notifyCustomerDirectoryUpdate } from '@/lib/customerDirectoryStore'
import { StatsPanel } from './components/StatsPanel'
import { FilterBar, FilterRule } from './components/FilterBar'
import { AnalyticsCharts } from './components/AnalyticsCharts'
import { CustomerTable } from './components/CustomerTable'
import { CustomerDetail } from './components/CustomerDetail'
import { Pagination } from '../components/Pagination'

const CACHE_TTL_MS   = 5 * 60 * 1000  // 5 menit
const STALE_RECHECK  = 2 * 60 * 1000  // Background refresh setelah 2 menit

type CachePayload = {
  data: any[]
  statsData: any[]
  total: number
  overallTotal?: number
  ts: number
  businessId: string
}

function getCacheKey(bid: string) {
  return `su_customers_v3_${bid}`
}

function readCache(bid: string): CachePayload | null {
  try {
    const raw = sessionStorage.getItem(getCacheKey(bid))
    if (!raw) return null
    const parsed: CachePayload = JSON.parse(raw)
    if (Date.now() - parsed.ts > CACHE_TTL_MS) return null
    return parsed
  } catch {
    return null
  }
}

function writeCache(bid: string, payloadData: { data: any[]; statsData: any[]; total: number; overallTotal?: number }) {
  try {
    const payload: CachePayload = {
      ...payloadData,
      ts: Date.now(),
      businessId: bid
    }
    sessionStorage.setItem(getCacheKey(bid), JSON.stringify(payload))
  } catch {
    // sessionStorage might be full — silently ignore
  }
}

function applyCustomerFilters(query: any, search: string, rules: FilterRule[], productCustomerIds: string[] | null = null) {
  if (search) {
    const s = search.trim()
    query = query.or(`name.ilike.%${s}%,phone.ilike.%${s}%`)
  }

  if (productCustomerIds !== null) {
    if (productCustomerIds.length === 0) {
      query = query.eq('customer_id', '00000000-0000-0000-0000-000000000000')
    } else {
      query = query.in('customer_id', productCustomerIds)
    }
  }

  for (const rule of rules) {
    if (!rule.value && rule.operator !== 'is_empty') continue
    const { field, operator, value } = rule

    if (['ltv', 'aov', 'total_order_count', 'days_since_last_order'].includes(field)) {
      const v = Number(value)
      if (isNaN(v) && operator !== 'between') continue
      if (operator === 'greater_or_equal') query = query.gte(field, v)
      else if (operator === 'less_or_equal') query = query.lte(field, v)
      else if (operator === 'equal') query = query.eq(field, v)
      else if (operator === 'greater') query = query.gt(field, v)
      else if (operator === 'less') query = query.lt(field, v)
      else if (operator === 'between') {
        const [minV, maxV] = value.split(',').map(Number)
        if (!isNaN(minV) && !isNaN(maxV)) {
          query = query.gte(field, minV).lte(field, maxV)
        }
      }
    }

    if (field === 'last_order_status') {
      const arr = value.split(',').map(s => s.trim().toLowerCase()).filter(Boolean)
      if (arr.length > 0) {
        if (operator === 'is') query = query.in(field, arr)
        else if (operator === 'is_not') query = query.not(field, 'in', arr)
      } else {
        if (operator === 'is') query = query.ilike(field, value)
        else if (operator === 'is_not') query = query.neq(field, value)
      }
    }

    if (field === 'last_order_date' || field === 'joined_at') {
      if (operator === 'after') query = query.gte(field, value)
      else if (operator === 'before') query = query.lte(field, value)
      else if (operator === 'between') {
        const [minD, maxD] = value.split(',')
        if (minD && maxD) query = query.gte(field, minD).lte(field, maxD)
      }
    }

    if (field === 'rfm_segment') {
      const d30 = new Date(Date.now() - 30 * 86400000).toISOString()
      const isEq = operator === 'is'

      if (value === 'vip') {
        if (isEq) query = query.gte('ltv', 1000000).gte('total_order_count', 2)
        else query = query.or('ltv.lt.1000000,total_order_count.lt.2')
      } else if (value === 'loyal') {
        if (isEq) query = query.gte('total_order_count', 3).lte('days_since_last_order', 30)
        else query = query.or('total_order_count.lt.3,days_since_last_order.gt.30')
      } else if (value === 'new') {
        if (isEq) query = query.lte('total_order_count', 1).or(`days_since_last_order.lte.30,joined_at.gte.${d30}`)
        else query = query.gt('total_order_count', 1)
      } else if (value === 'regular') {
        if (isEq) query = query.gte('total_order_count', 2).lte('days_since_last_order', 60)
        else query = query.or('total_order_count.lt.2,days_since_last_order.gt.60')
      } else if (value === 'at_risk') {
        if (isEq) query = query.gte('total_order_count', 1).gt('days_since_last_order', 60).lte('days_since_last_order', 90)
        else query = query.or('total_order_count.eq.0,days_since_last_order.lte.60,days_since_last_order.gt.90')
      } else if (value === 'churned') {
        if (isEq) query = query.gte('total_order_count', 1).gt('days_since_last_order', 90)
        else query = query.or('total_order_count.eq.0,days_since_last_order.lte.90')
      } else if (value === 'one_time') {
        if (isEq) query = query.eq('total_order_count', 1).gt('days_since_last_order', 30)
        else query = query.or('total_order_count.neq.1,days_since_last_order.lte.30')
      } else if (value === 'lost' || value === 'prospect') {
        if (isEq) query = query.eq('total_order_count', 0)
        else query = query.gt('total_order_count', 0)
      }
    }

    if (field === 'tags') {
      if (operator === 'is_empty') {
        query = query.or('tags.is.null,tags.eq.[]')
      } else {
        const selectedTags = value.split(',').map(s => s.trim()).filter(Boolean)
        if (selectedTags.length > 0) {
          if (operator === 'is_all') {
            query = query.contains('tags', JSON.stringify(selectedTags))
          } else if (operator === 'is_not') {
            for (const t of selectedTags) {
              query = query.not('tags', 'cs', JSON.stringify([t]))
            }
          } else {
            if (selectedTags.length === 1) {
              query = query.contains('tags', JSON.stringify([selectedTags[0]]))
            } else {
              query = query.or(
                selectedTags
                  .map(t => {
                    const json = JSON.stringify([t])
                    return /[,()]/.test(json)
                      ? `tags.cs."${json.replace(/"/g, '\\"')}"`
                      : `tags.cs.${json}`
                  })
                  .join(',')
              )
            }
          }
        }
      }
    }
  }

  return query
}

export default function CustomerPage() {
  // Using singleton supabase client from @/lib/supabase

  const [customers, setCustomers]         = useState<any[]>([])
  const [statsCustomers, setStatsCustomers] = useState<any[]>([])
  const [totalCount, setTotalCount]       = useState<number>(0)
  const [overallTotalCount, setOverallTotalCount] = useState<number>(0)
  const [isFetching, setIsFetching]       = useState(false)
  const [fetchError, setFetchError]       = useState<string | null>(null)
  const [isBackground, setIsBackground]   = useState(false)
  const [currentPage, setCurrentPage]     = useState<number>(1)
  const [pageSize, setPageSize]           = useState<number>(25)

  const [selectedCustomer, setSelectedCustomer] = useState<any>(null)
  const [searchQuery, setSearchQuery]     = useState('')
  const [debouncedSearch, setDebouncedSearch] = useState('')
  const [rules, setRules]                 = useState<FilterRule[]>([])
  const [showCharts, setShowCharts]       = useState(true)
  const [businessId, setBusinessId]       = useState<string>('')
  const [userId, setUserId]               = useState<string>('')

  // ─── Search Debounce ──────────────────────────────────────────────────────
  useEffect(() => {
    const handler = setTimeout(() => {
      setDebouncedSearch(searchQuery)
    }, 400)
    return () => clearTimeout(handler)
  }, [searchQuery])

  const serializedRules = JSON.stringify(rules)

  // Reset to page 1 when search or rules change
  useEffect(() => {
    setCurrentPage(1)
    setStatsCustomers([])
  }, [debouncedSearch, serializedRules])

  // ─── Fetcher for Page Data & Lightweight Full Stats ────────────────────────
  const fetchCustomerData = useCallback(async (
    bid: string,
    search: string,
    rulesArray: FilterRule[],
    page: number,
    limit: number,
    background = false
  ) => {
    if (!background) {
      setIsFetching(true)
      setFetchError(null)
    } else setIsBackground(true)

    const from = (page - 1) * limit
    const to = page * limit - 1

    try {
      // 0. Pre-fetch matching customer IDs if product_name rule is present
      const productRule = rulesArray.find(r => r.field === 'product_name' && r.value?.trim())
      let productCustomerIds: string[] | null = null

      if (productRule) {
        const val = productRule.value.trim().toLowerCase()
        const op = productRule.operator || 'contains'

        const { data: orderRows } = await supabase
          .from('orders')
          .select('customer_id, items_json')
          .eq('business_id', bid)
          .not('customer_id', 'is', null)

        const matchingSet = new Set<string>()
        if (orderRows) {
          for (const o of orderRows) {
            const itemsStr = JSON.stringify(o.items_json || '').toLowerCase()
            const matches = itemsStr.includes(val)
            if (op === 'is_not' ? !matches : matches) {
              matchingSet.add(o.customer_id)
            }
          }
        }
        productCustomerIds = Array.from(matchingSet)
      }

      // 1. Fetch Paginated Customer Table Data
      let pageQuery = supabase
        .from('customer_metrics')
        .select('*', { count: 'exact' })
        .eq('business_id', bid)

      pageQuery = applyCustomerFilters(pageQuery, search, rulesArray, productCustomerIds)
      pageQuery = pageQuery.order('ltv', { ascending: false }).range(from, to)

      const { data: pageData, count, error: pageErr } = await pageQuery
      if (pageErr) throw pageErr

      let finalPageData = pageData || []
      if (finalPageData.length > 0) {
        const pageCustomerIds = finalPageData.map((c: any) => c.customer_id)
        try {
          const metaRes = await fetch('/api/customers/metadata', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ids: pageCustomerIds, business_id: bid })
          })
          const metaResult = await metaRes.json()
          if (metaRes.ok && metaResult.metadataMap) {
            finalPageData = finalPageData.map((c: any) => {
              const meta = metaResult.metadataMap[c.customer_id] || {}
              const rowTags = Array.isArray(meta.tags)
                ? meta.tags
                : (Array.isArray(c.tags) ? c.tags : [])
              return {
                ...c,
                tags: rowTags,
                metadata: { ...meta, tags: rowTags }
              }
            })
          }
        } catch (mErr) {
          console.error('[ShapeUp] Failed to fetch customer metadata:', mErr)
        }
      }

      const total = count ?? 0
      setTotalCount(total)
      setCustomers(finalPageData)

      if (!search && rulesArray.length === 0) {
        setOverallTotalCount(total)
      }

      // Unblock main UI immediately so user sees page 1 table in < 200ms
      if (!background) {
        setIsFetching(false)
      }

      // 2. Fetch 100% ACCURATE summary stats for ALL filtered customers in background (non-blocking)
      if (page === 1) {
        try {
          const STATS_CHUNK = 1000
          let allStatsData: any[] = []

          if (total > 0) {
            const numChunks = Math.ceil(total / STATS_CHUNK)
            const chunkPromises = []

            for (let i = 0; i < numChunks; i++) {
              const chunkFrom = i * STATS_CHUNK
              const chunkTo = Math.min((i + 1) * STATS_CHUNK - 1, total - 1)

              let statsQuery = supabase
                .from('customer_metrics')
                .select('ltv, aov, total_order_count, days_since_last_order, last_order_date, joined_at, last_order_status')
                .eq('business_id', bid)

              statsQuery = applyCustomerFilters(statsQuery, search, rulesArray, productCustomerIds)
              statsQuery = statsQuery
                .order('ltv', { ascending: false })
                .order('customer_id', { ascending: true })
                .range(chunkFrom, chunkTo)

              chunkPromises.push(statsQuery)
            }

            const results = await Promise.all(chunkPromises)
            for (const res of results) {
              if (res.data) {
                allStatsData.push(...res.data)
              }
            }
          }

          const finalStatsData = allStatsData.length > 0 ? allStatsData : finalPageData
          setStatsCustomers(finalStatsData)

          // Write cache only for default initial page
          if (!search && rulesArray.length === 0 && page === 1 && limit === 25) {
            writeCache(bid, { data: finalPageData, statsData: finalStatsData, total, overallTotal: total })
          }
        } catch (statsErr) {
          console.error('[ShapeUp] Non-fatal error loading 100% stats:', statsErr)
        }
      }

    } catch (err: any) {
      console.error('[ShapeUp] Error fetching customer page:', err)
      const msg = String(err?.message || '')
      if (err?.code === '42703' || err?.code === 'PGRST204' || msg.includes('tags')) {
        setFetchError('Kolom label belum tersedia di database. Pastikan migrasi SQL terbaru sudah dijalankan.')
      } else {
        setFetchError(msg || 'Gagal memuat data pelanggan.')
      }
    } finally {
      setIsFetching(false)
      setIsBackground(false)
    }
  }, [supabase])

  const { userProfile, activeBusiness } = useUserContext()

  // ─── Initial Load & Business Profile from UserContext ─────────────────────
  useEffect(() => {
    if (userProfile?.id) {
      setUserId(userProfile.id)
    }
    if (activeBusiness?.id) {
      setBusinessId(activeBusiness.id)
    }
  }, [userProfile, activeBusiness])

  // ─── Fetch data on businessId, search, rules, or page change ─────────────
  useEffect(() => {
    if (!businessId) return

    const rulesArray = JSON.parse(serializedRules)
    const isDefaultFilters = !debouncedSearch && rulesArray.length === 0 && currentPage === 1 && pageSize === 25

    if (isDefaultFilters) {
      const cached = readCache(businessId)
      if (cached && cached.data && cached.data.length > 0) {
        setCustomers(cached.data)
        setStatsCustomers(cached.statsData || cached.data)
        setTotalCount(cached.total)
        setOverallTotalCount(cached.overallTotal || cached.total)
        setIsFetching(false)

        const age = Date.now() - cached.ts
        if (age > STALE_RECHECK) {
          fetchCustomerData(businessId, debouncedSearch, rulesArray, currentPage, pageSize, true)
        }
        return
      }
    }

    fetchCustomerData(businessId, debouncedSearch, rulesArray, currentPage, pageSize, false)
  }, [businessId, debouncedSearch, serializedRules, currentPage, pageSize, fetchCustomerData])

  // Listen to global customer directory mutations (e.g. from Invoice, POS, or another tab)
  useEffect(() => {
    if (!businessId) return
    const handleGlobalUpdate = () => {
      try { sessionStorage.removeItem(getCacheKey(businessId)) } catch {}
      const rulesArray = JSON.parse(serializedRules)
      loadTags(businessId)
      fetchCustomerData(businessId, debouncedSearch, rulesArray, currentPage, pageSize, true)
    }
    window.addEventListener('shapeup:customer_updated', handleGlobalUpdate)
    return () => window.removeEventListener('shapeup:customer_updated', handleGlobalUpdate)
  }, [businessId, debouncedSearch, serializedRules, currentPage, pageSize, fetchCustomerData])

  // ─── Fetch available products & customer tags for filter ───────────────
  const [availableProducts, setAvailableProducts] = useState<string[]>([])
  const [availableTags, setAvailableTags] = useState<{ tag: string; count: number }[]>([])

  const loadTags = useCallback(async (bid: string) => {
    if (!bid) return
    try {
      const { data, error } = await supabase.rpc('get_customer_tags_summary', {
        p_business_id: bid
      })
      if (!error && Array.isArray(data)) {
        setAvailableTags(
          data
            .filter((row: any) => row?.tag)
            .map((row: any) => ({
              tag: String(row.tag),
              count: Number(row.customer_count || 0)
            }))
        )
      }
    } catch (err) {
      console.warn('[ShapeUp] Customer tags summary RPC not ready yet:', err)
    }
  }, [supabase])

  useEffect(() => {
    if (!businessId) return
    loadTags(businessId)
  }, [businessId, loadTags])

  useEffect(() => {
    if (!businessId) return
    async function loadProducts() {
      try {
        const data = await fetchAllSupabaseRows<{ name: string }>((from, to) =>
          supabase
            .from('products')
            .select('name')
            .eq('business_id', businessId)
            .order('name', { ascending: true })
            .order('id', { ascending: true })
            .range(from, to)
        )
        if (data && data.length > 0) {
          setAvailableProducts(Array.from(new Set(data.map(p => p.name).filter(Boolean))).sort())
        }
      } catch (err) {
        console.error('[ShapeUp] Error loading products for customer filter:', err)
      }
    }
    loadProducts()
  }, [businessId, supabase])

  const availableStatuses = useMemo(() => {
    const defaultStatuses = ['completed', 'on-hold', 'pending', 'shipped', 'cancelled', 'return-request']
    const statuses = new Set<string>(defaultStatuses)
    statsCustomers.forEach(c => {
      if (c.last_order_status) statuses.add(c.last_order_status.toLowerCase())
    })
    return Array.from(statuses).sort()
  }, [statsCustomers])

  const isLoadingFirst = isFetching && customers.length === 0

  const handleTagUpdate = useCallback((customerId: string, newTags: string[]) => {
    if (businessId) {
      try { sessionStorage.removeItem(getCacheKey(businessId)) } catch {}
    }
    notifyCustomerDirectoryUpdate({ id: customerId, business_id: businessId, metadata: { tags: newTags } }, 'upsert', businessId)
    loadTags(businessId)
    setCustomers(prev => prev.map(c => {
      if (c.customer_id === customerId || c.id === customerId) {
        return {
          ...c,
          tags: newTags,
          metadata: {
            ...(c.metadata || {}),
            tags: newTags
          }
        }
      }
      return c
    }))

    setSelectedCustomer((prev: any) => {
      if (prev && (prev.customer_id === customerId || prev.id === customerId)) {
        return {
          ...prev,
          metadata: {
            ...(prev.metadata || {}),
            tags: newTags
          }
        }
      }
      return prev
    })
  }, [businessId])

  const handleCustomerUpdate = useCallback((updatedCustomer: any) => {
    if (businessId) {
      try { sessionStorage.removeItem(getCacheKey(businessId)) } catch {}
    }
    notifyCustomerDirectoryUpdate(updatedCustomer, 'upsert', businessId)
    setCustomers(prev => prev.map(c => {
      if (c.customer_id === updatedCustomer.id || c.id === updatedCustomer.id) {
        let newAddressString = ''
        if (updatedCustomer.address_data) {
          const ad = updatedCustomer.address_data
          const parts = [
            ad.address_line1,
            ad.address_line2,
            ad.subdistrict ? `Kec. ${ad.subdistrict}` : '',
            ad.city,
            ad.state,
            ad.postcode,
            ad.country
          ].filter(Boolean)
          newAddressString = parts.join(', ')
        }

        return {
          ...c,
          name: updatedCustomer.name,
          phone: updatedCustomer.phone,
          email: updatedCustomer.email,
          category: updatedCustomer.category,
          address: newAddressString || null,
          metadata: updatedCustomer.metadata || c.metadata
        }
      }
      return c
    }))

    setSelectedCustomer((prev: any) => {
      if (prev && (prev.customer_id === updatedCustomer.id || prev.id === updatedCustomer.id)) {
        let newAddressString = ''
        if (updatedCustomer.address_data) {
          const ad = updatedCustomer.address_data
          const parts = [
            ad.address_line1,
            ad.address_line2,
            ad.subdistrict ? `Kec. ${ad.subdistrict}` : '',
            ad.city,
            ad.state,
            ad.postcode,
            ad.country
          ].filter(Boolean)
          newAddressString = parts.join(', ')
        }

        return {
          ...prev,
          name: updatedCustomer.name,
          phone: updatedCustomer.phone,
          email: updatedCustomer.email,
          category: updatedCustomer.category,
          address: newAddressString || null,
          metadata: updatedCustomer.metadata || prev.metadata
        }
      }
      return prev
    })
  }, [businessId])

  if (isLoadingFirst) {
    return (
      <div style={{
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        minHeight: '60vh', flexDirection: 'column', gap: '16px',
      }}>
        <div style={{
          width: '36px', height: '36px', border: '3px solid var(--su-border)',
          borderTopColor: 'var(--su-primary)', borderRadius: '50%',
        }} className="su-spinner" />
        <div style={{ textAlign: 'center' }}>
          <p style={{ fontSize: '11px', fontWeight: 700, color: 'var(--su-text-faint)', textTransform: 'uppercase', letterSpacing: '0.18em' }}>
            Memuat Data Pelanggan
          </p>
        </div>
      </div>
    )
  }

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
              }}>Pelanggan & CRM</span>
            </div>
            <h1 style={{ fontSize: '22px', fontWeight: 800, letterSpacing: '-0.02em', color: 'var(--su-text)', margin: 0, lineHeight: 1.2 }}>
              Analisa & Segmentasi Pelanggan
            </h1>
            <p style={{ fontSize: '13px', color: 'var(--su-text-muted)', marginTop: '4px', fontWeight: 400 }}>
              Segmentasi, pantau LTV dan AOV berdasarkan order <strong>completed</strong>.
            </p>
          </div>

          {/* Live data counter & Action */}
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flexShrink: 0 }}>
            <Link
              href="/customers/import"
              className="px-3.5 py-2.5 bg-gray-100 hover:bg-gray-200 text-gray-800 rounded-xl text-xs font-bold shadow-xs transition-all flex items-center gap-1.5 border border-gray-300"
            >
              <span>📤</span> Import Customer
            </Link>

            <Link
              href="/customers/new"
              className="px-4 py-2.5 bg-blue-600 hover:bg-blue-700 text-white rounded-xl text-xs font-bold shadow-sm transition-all flex items-center gap-1.5"
            >
              <span>+</span> Tambah Customer
            </Link>

            <div style={{ textAlign: 'right' }}>
              <div style={{ fontSize: '22px', fontWeight: 800, color: 'var(--su-text)', lineHeight: 1.1 }}>
                {(overallTotalCount || totalCount).toLocaleString('id-ID')}
              </div>
              <div style={{ fontSize: '10px', fontWeight: 600, color: 'var(--su-text-faint)', textTransform: 'uppercase', letterSpacing: '0.14em' }}>
                Total Pelanggan
              </div>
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
            Menyinkronkan data terbaru di background...
          </div>
        )}
      </div>

      {/* ── KPI Stats ─────────────────────────────────────────────────────── */}
      <StatsPanel customers={statsCustomers} totalCount={totalCount} />

      {/* ── Filter Bar ────────────────────────────────────────────────────── */}
      {fetchError && (
        <div style={{
          marginBottom: '16px', padding: '12px 16px', borderRadius: '10px',
          background: '#FEF2F2', border: '1px solid #FCA5A5', color: '#B91C1C',
          fontSize: '12px', fontWeight: 700, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '12px'
        }}>
          <span>⚠️ {fetchError}</span>
          <button
            type="button"
            onClick={() => setFetchError(null)}
            style={{ border: 'none', background: 'none', color: '#B91C1C', cursor: 'pointer', fontWeight: 800 }}
          >
            ✕
          </button>
        </div>
      )}
      <FilterBar
        searchQuery={searchQuery}
        rules={rules}
        onApplyFilters={(query, newRules) => {
          setSearchQuery(query)
          setRules(newRules)
        }}
        showCharts={showCharts}
        setShowCharts={setShowCharts}
        availableStatuses={availableStatuses}
        availableProducts={availableProducts}
        availableTags={availableTags}
        businessId={businessId}
        userId={userId}
        isFetching={isFetching}
      />

      {/* ── Charts ────────────────────────────────────────────────────────── */}
      {showCharts && <AnalyticsCharts customers={statsCustomers} />}

      {/* ── Customer Table ────────────────────────────────────────────────── */}
      <div>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '10px', padding: '0 2px' }}>
          <p style={{ fontSize: '11px', fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.14em', color: 'var(--su-text-faint)' }}>
            Halaman {currentPage} dari {Math.max(1, Math.ceil(totalCount / pageSize))} ({totalCount.toLocaleString('id-ID')} total pelanggan)
          </p>
          {isFetching && customers.length > 0 && (
            <span style={{ fontSize: '10px', color: 'var(--su-accent)', fontWeight: 600 }}>
              • Memperbarui...
            </span>
          )}
        </div>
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
        <CustomerTable
          customers={customers}
          onSelect={(customer) => setSelectedCustomer(customer)}
          onTagUpdate={handleTagUpdate}
          isLoading={isFetching}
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
      </div>

      {/* ── Customer Detail Modal ─────────────────────────────────────────── */}
      <CustomerDetail
        customer={selectedCustomer}
        onClose={() => setSelectedCustomer(null)}
        onUpdate={handleCustomerUpdate}
      />
    </div>
  )
}