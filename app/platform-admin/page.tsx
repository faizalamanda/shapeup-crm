"use client"

import { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import { PageLayout } from '@/components/ui/PageLayout'
import { useUserContext } from '@/components/UserContext'
import { isPlatformSuperadmin } from '@/lib/platformAuth'
import { UniversalExportModal } from '@/components/ui/UniversalExportModal'
import type { ExportSheetConfig } from '@/lib/fileExporter'
import Link from 'next/link'
import { SubscriptionManagementTab } from './components/SubscriptionManagementTab'
import { PartnerManagementTab } from './components/PartnerManagementTab'

// Types
interface PlatformSummary {
  totalGmv: number
  currentPeriodGmv: number
  previousPeriodGmv: number
  gmvGrowthPct: number
  totalOrders: number
  currentPeriodOrdersCount: number
  aov: number
  totalBusinesses: number
  activeBusinesses30d: number
  totalUsers: number
  mau: number
  dau: number
  stickinessRatio: number
  projectedMrr: number
  projectedArr: number
  arpu: number
}

interface TierInfo {
  name: string
  price: number
  count: number
  mrr: number
  color: string
}

interface DailyPoint {
  date: string
  gmv: number
  orders: number
}

interface TopTenant {
  id: string
  name: string
  created_at?: string
  tier: string
  gmv: number
  ordersCount: number
  lastOrderDate: string | null
  isActive30d: boolean
}

interface ApiResponse {
  summary: PlatformSummary
  tiers: TierInfo[]
  dailyTrend: DailyPoint[]
  topTenants: TopTenant[]
  serverTime: string
  timeframeDays: number
}

type RegistrationStatus = 'active' | 'setup' | 'no_business' | 'unverified' | 'dormant'
type AccountTypeFilter = 'owner' | 'all' | 'staff'
type RegSortField =
  | 'registered_at'
  | 'last_active_at'
  | 'name'
  | 'business_name'
  | 'status'
  | 'gmv'
  | 'orders_count'

interface RegisteredCustomerItem {
  id: string
  name: string
  email: string
  accountType: 'owner' | 'staff'
  registeredAt: string
  emailConfirmedAt: string | null
  isEmailConfirmed: boolean
  lastSignInAt: string | null
  lastActiveAt: string | null
  lastActiveSource: string | null
  businessCount: number
  primaryBusinessName: string | null
  businessNames: string[]
  ordersCount: number
  gmv: number
  status: RegistrationStatus
}

interface RegistrationsSummary {
  totalRegistered: number
  active: number
  setup: number
  noBusiness: number
  unverified: number
  dormant: number
  ownerCount: number
  staffCount: number
}

interface RegistrationsApiResponse {
  summary: RegistrationsSummary
  items: RegisteredCustomerItem[]
  pagination: {
    page: number
    limit: number
    total: number
    totalPages: number
  }
  serverTime: string
}

// Helpers
const formatIDR = (val: number) => {
  return new Intl.NumberFormat('id-ID', {
    style: 'currency',
    currency: 'IDR',
    maximumFractionDigits: 0,
  }).format(val || 0)
}

const formatCompactIDR = (val: number) => {
  if (val >= 1_000_000_000) return `Rp ${(val / 1_000_000_000).toFixed(2)}M`
  if (val >= 1_000_000) return `Rp ${(val / 1_000_000).toFixed(1)}jt`
  if (val >= 1_000) return `Rp ${(val / 1_000).toFixed(0)}rb`
  return formatIDR(val)
}

const formatNumber = (val: number) => {
  return new Intl.NumberFormat('id-ID', {
    maximumFractionDigits: 0,
  }).format(val || 0)
}

const formatDateTimeID = (iso: string | null | undefined) => {
  if (!iso) return '-'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return '-'
  return d.toLocaleString('id-ID', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
}

const formatRelativeTimeID = (iso: string | null | undefined) => {
  if (!iso) return 'Belum tercatat'
  const ts = new Date(iso).getTime()
  if (Number.isNaN(ts)) return 'Belum tercatat'
  const diffMs = Date.now() - ts
  if (diffMs < 0) return 'Baru saja'
  const mins = Math.floor(diffMs / 60_000)
  if (mins < 1) return 'Baru saja'
  if (mins < 60) return `${mins} menit lalu`
  const hours = Math.floor(mins / 60)
  if (hours < 24) return `${hours} jam lalu`
  const days = Math.floor(hours / 24)
  if (days < 30) return `${days} hari lalu`
  const months = Math.floor(days / 30)
  if (months < 12) return `${months} bulan lalu`
  return `${Math.floor(months / 12)} tahun lalu`
}

const REG_STATUS_META: Record<
  RegistrationStatus,
  { label: string; badgeClass: string; dotClass: string }
> = {
  active: {
    label: 'Aktif (≤30h)',
    badgeClass: 'bg-emerald-50 text-emerald-700 border-emerald-200',
    dotClass: 'bg-emerald-500',
  },
  setup: {
    label: 'Setup (0 Order)',
    badgeClass: 'bg-blue-50 text-blue-700 border-blue-200',
    dotClass: 'bg-blue-500',
  },
  no_business: {
    label: 'Belum Buat Toko',
    badgeClass: 'bg-amber-50 text-amber-800 border-amber-200',
    dotClass: 'bg-amber-500',
  },
  unverified: {
    label: 'Belum Verifikasi',
    badgeClass: 'bg-rose-50 text-rose-700 border-rose-200',
    dotClass: 'bg-rose-500',
  },
  dormant: {
    label: 'Dorman (>30h)',
    badgeClass: 'bg-slate-100 text-slate-600 border-slate-200',
    dotClass: 'bg-slate-400',
  },
}

export default function PlatformAdminDashboard() {
  const { userProfile, bizLoading } = useUserContext()

  // Default tab: Register Customer Baru; Ringkasan & SaaS Analytics is lazy-loaded only on click
  const [activeTab, setActiveTab] = useState<'registrations' | 'subscriptions' | 'partners' | 'overview'>('registrations')
  const [subRefreshSignal, setSubRefreshSignal] = useState(0)
  const [partnerRefreshSignal, setPartnerRefreshSignal] = useState(0)
  const [timeframe, setTimeframe] = useState<'7' | '30' | '90' | 'all'>('30')

  // Overview (Ringkasan & SaaS Analytics) state
  const [data, setData] = useState<ApiResponse | null>(null)
  const [loading, setLoading] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [searchTenant, setSearchTenant] = useState('')
  const loadedOverviewRangeRef = useRef<string | null>(null)

  // Registrations tab state
  const [regData, setRegData] = useState<RegistrationsApiResponse | null>(null)
  const [regLoading, setRegLoading] = useState(true)
  const [regErrorMsg, setRegErrorMsg] = useState<string | null>(null)
  const [regAccountType, setRegAccountType] = useState<AccountTypeFilter>('owner')
  const [regStatusFilter, setRegStatusFilter] = useState<'all' | RegistrationStatus>('all')
  const [regSearchInput, setRegSearchInput] = useState('')
  const [regSearchQuery, setRegSearchQuery] = useState('')
  const [regSortField, setRegSortField] = useState<RegSortField>('registered_at')
  const [regSortOrder, setRegSortOrder] = useState<'asc' | 'desc'>('desc')
  const [regPage, setRegPage] = useState(1)
  const [regLimit, setRegLimit] = useState(25)
  const [isExportModalOpen, setIsExportModalOpen] = useState(false)

  // Simulator state for Founder Sandbox
  const [simTargetTenants, setSimTargetTenants] = useState(150)
  const [simAvgPrice, setSimAvgPrice] = useState(349000)

  // Debounce registration search (300ms)
  useEffect(() => {
    const timer = setTimeout(() => {
      setRegSearchQuery(prev => {
        if (prev !== regSearchInput.trim()) {
          setRegPage(1)
        }
        return regSearchInput.trim()
      })
    }, 300)
    return () => clearTimeout(timer)
  }, [regSearchInput])

  const fetchMetrics = useCallback(async (range: string) => {
    setLoading(true)
    setErrorMsg(null)
    try {
      const res = await fetch(`/api/platform/metrics?range=${range}`)
      const json = await res.json().catch(() => null)
      if (!res.ok || !json) {
        throw new Error(json?.error || `HTTP ${res.status}: Gagal memuat data platform`)
      }
      setData(json as ApiResponse)
      loadedOverviewRangeRef.current = range
      if (json.summary?.totalBusinesses) {
        setSimTargetTenants(Math.max(json.summary.totalBusinesses * 2, 50))
      }
    } catch (err: any) {
      console.error('[PlatformAdmin] Fetch error:', err)
      setErrorMsg(err.message || 'Terjadi kesalahan sistem')
    } finally {
      setLoading(false)
    }
  }, [])

  const fetchRegistrations = useCallback(async () => {
    setRegLoading(true)
    setRegErrorMsg(null)
    try {
      const params = new URLSearchParams({
        range: timeframe,
        accountType: regAccountType,
        status: regStatusFilter,
        search: regSearchQuery,
        sortField: regSortField,
        sortOrder: regSortOrder,
        page: String(regPage),
        limit: String(regLimit),
      })
      const res = await fetch(`/api/platform/registrations?${params.toString()}`)
      const json = await res.json().catch(() => null)
      if (!res.ok || !json) {
        throw new Error(json?.error || `HTTP ${res.status}: Gagal memuat daftar registrasi`)
      }
      setRegData(json as RegistrationsApiResponse)
    } catch (err: any) {
      console.error('[PlatformAdmin] Registrations fetch error:', err)
      setRegErrorMsg(err.message || 'Terjadi kesalahan saat memuat registrasi customer')
    } finally {
      setRegLoading(false)
    }
  }, [timeframe, regAccountType, regStatusFilter, regSearchQuery, regSortField, regSortOrder, regPage, regLimit])

  // Strict Lazy Loading:
  // - Registrations tab fetches on mount and when registration filters/page/sort/timeframe change while active
  // - Overview tab ONLY fetches when activeTab === 'overview' (and when timeframe changes while active or not yet fetched for that timeframe)
  useEffect(() => {
    if (activeTab === 'registrations') {
      fetchRegistrations()
    }
  }, [activeTab, fetchRegistrations])

  useEffect(() => {
    if (activeTab === 'overview' && loadedOverviewRangeRef.current !== timeframe) {
      fetchMetrics(timeframe)
    }
  }, [activeTab, timeframe, fetchMetrics])

  const handleSortHeader = (field: RegSortField) => {
    if (regSortField === field) {
      setRegSortOrder(prev => (prev === 'desc' ? 'asc' : 'desc'))
    } else {
      setRegSortField(field)
      setRegSortOrder(field === 'name' || field === 'business_name' || field === 'status' ? 'asc' : 'desc')
    }
    setRegPage(1)
  }

  const handleBuildRegistrationExport = async ({
    scope,
    setProgress,
  }: {
    scope: string
    setProgress: (percent: number, text: string) => void
  }): Promise<ExportSheetConfig[]> => {
    let exportItems: RegisteredCustomerItem[] = []

    if (scope === 'page') {
      setProgress(40, 'Mengambil data halaman aktif...')
      exportItems = regData?.items || []
    } else {
      setProgress(25, 'Mengambil seluruh data registrasi sesuai filter...')
      const params = new URLSearchParams({
        range: timeframe,
        accountType: regAccountType,
        status: regStatusFilter,
        search: regSearchQuery,
        sortField: regSortField,
        sortOrder: regSortOrder,
        page: '1',
        limit: '5000',
      })
      const res = await fetch(`/api/platform/registrations?${params.toString()}`)
      const json = await res.json().catch(() => null)
      if (!res.ok || !json) {
        throw new Error(json?.error || 'Gagal mengunduh data registrasi untuk ekspor')
      }
      exportItems = json.items || []
    }

    setProgress(70, 'Memformat kolom Excel / CSV...')
    const rows = exportItems.map((item, idx) => ({
      No: idx + 1,
      Nama: item.name,
      Email: item.email,
      'Tipe Akun': item.accountType === 'owner' ? 'Customer / Owner' : 'Staf Cabang',
      'Unit Bisnis': item.businessNames?.length ? item.businessNames.join(', ') : '-',
      'Jumlah Toko': item.businessCount,
      Status: REG_STATUS_META[item.status]?.label || item.status,
      'Email Terkonfirmasi': item.isEmailConfirmed ? 'Ya' : 'Belum',
      'Waktu Register': formatDateTimeID(item.registeredAt),
      'Terakhir Aktif': item.lastActiveAt ? formatDateTimeID(item.lastActiveAt) : 'Belum tercatat',
      'Sumber Aktivitas Terakhir': item.lastActiveSource || '-',
      'Terakhir Login': item.lastSignInAt ? formatDateTimeID(item.lastSignInAt) : '-',
      'Total Order': item.ordersCount,
      'Total GMV (IDR)': item.gmv,
    }))

    return [
      {
        sheetName: 'Register Customer Baru',
        rows,
      },
    ]
  }

  // Computed simulation
  const simMrr = simTargetTenants * simAvgPrice
  const simArr = simMrr * 12
  const simValuation = simArr * 5 // Standard B2B SaaS multiple (5x ARR)

  // Filtered leaderboard (null-safe per high-cardinality-data rule #3.4)
  const filteredTenants = useMemo(() => {
    if (!data?.topTenants) return []
    const q = searchTenant.toLowerCase().trim()
    if (!q) return data.topTenants
    return data.topTenants.filter(t => (t.name || '').toLowerCase().includes(q))
  }, [data?.topTenants, searchTenant])

  // Maximum value for SVG chart scaling
  const maxDailyGmv = useMemo(() => {
    if (!data?.dailyTrend || data.dailyTrend.length === 0) return 1000000
    const highest = Math.max(...data.dailyTrend.map(d => Number(d.gmv) || 0))
    return highest > 0 ? highest * 1.15 : 1000000
  }, [data?.dailyTrend])

  if (bizLoading) {
    return (
      <PageLayout title="Platform Intelligence" width="full">
        <div className="flex h-96 items-center justify-center">
          <div className="flex items-center gap-3 text-sm font-semibold text-[var(--su-text-muted)]">
            <span className="size-4 animate-spin rounded-full border-2 border-[var(--su-accent)] border-t-transparent" />
            Memverifikasi hak akses Superadmin...
          </div>
        </div>
      </PageLayout>
    )
  }

  // Strict check: Block regular tenant merchants from viewing entire platform metrics
  if (!isPlatformSuperadmin(userProfile?.email)) {
    return (
      <PageLayout title="Akses Ditolak — Khusus Pemilik Platform" width="md">
        <div className="flex flex-col items-center justify-center py-16 text-center space-y-4">
          <div className="size-16 rounded-2xl bg-red-100 flex items-center justify-center text-3xl">
            🚫
          </div>
          <h2 className="text-xl font-black text-slate-900 uppercase tracking-tight">
            Akses Terbatas: Khusus Pemilik Platform (Superadmin)
          </h2>
          <p className="text-xs text-[var(--su-text-muted)] max-w-md leading-relaxed">
            Data analitik ini memuat metrik rahasia seluruh ekosistem ShapeUp CRM (GMV seluruh toko, MAU, dan MRR) dan hanya dapat diakses oleh tim pemilik/pengembang platform. Akun Anda (<span className="font-bold text-slate-800">{userProfile?.email || 'Tidak Diketahui'}</span>) bukan akun Superadmin.
          </p>
          <div className="pt-2">
            <Link
              href="/onboarding"
              className="inline-block rounded-xl bg-slate-900 px-5 py-2.5 text-xs font-bold text-white transition hover:bg-slate-800"
            >
              Kembali ke Beranda
            </Link>
          </div>
        </div>
      </PageLayout>
    )
  }

  return (
    <PageLayout
      title="Platform Intelligence & SaaS Analytics"
      description="Pusat komando pemilik platform untuk memantau Gross Merchandise Value (GMV), Monthly Active Users (MAU), dan Monthly Recurring Revenue (MRR) lintas ekosistem ShapeUp CRM."
      eyebrow={
        <div className="inline-flex items-center gap-1.5 rounded-full border border-amber-500/30 bg-amber-500/10 px-2.5 py-1 text-[11px] font-bold uppercase tracking-wider text-amber-600 dark:text-amber-400">
          <span>👑 Founder & Superadmin Console</span>
        </div>
      }
      width="full"
      actions={
        <div className="flex w-full flex-wrap items-center justify-between gap-2 sm:w-auto sm:justify-end">
          <div className="grid flex-1 grid-cols-4 rounded-xl border border-[var(--su-border)] bg-[var(--su-surface)] p-1 shadow-sm sm:inline-flex sm:flex-initial">
            {(['7', '30', '90', 'all'] as const).map(tf => (
              <button
                key={tf}
                type="button"
                onClick={() => {
                  setTimeframe(tf)
                  setRegPage(1)
                }}
                className={`rounded-lg px-2.5 py-1.5 text-center text-xs font-bold whitespace-nowrap transition-all sm:px-3 ${
                  timeframe === tf
                    ? 'bg-[#1C1C1A] text-white shadow-sm'
                    : 'text-[var(--su-text-muted)] hover:text-[var(--su-text)]'
                }`}
              >
                {tf === '7' ? '7 Hari' : tf === '30' ? '30 Hari' : tf === '90' ? '90 Hari' : 'Semua'}
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={() => {
              if (activeTab === 'registrations') {
                fetchRegistrations()
              } else if (activeTab === 'subscriptions') {
                setSubRefreshSignal((n) => n + 1)
              } else if (activeTab === 'partners') {
                setPartnerRefreshSignal((n) => n + 1)
              } else {
                fetchMetrics(timeframe)
              }
            }}
            disabled={activeTab === 'registrations' ? regLoading : activeTab === 'overview' ? loading : false}
            className="inline-flex shrink-0 items-center justify-center gap-1.5 rounded-xl border border-[var(--su-border)] bg-[var(--su-card)] px-3.5 py-2 text-xs font-bold text-[var(--su-text)] shadow-sm transition hover:border-[var(--su-accent)] disabled:opacity-60"
            title="Muat Ulang Data"
          >
            <span className={`size-3.5 ${(activeTab === 'registrations' ? regLoading : activeTab === 'overview' ? loading : false) ? 'animate-spin' : ''}`}>🔄</span>
            <span>{(activeTab === 'registrations' ? regLoading : activeTab === 'overview' ? loading : false) ? 'Memuat...' : 'Refresh'}</span>
          </button>
        </div>
      }
    >
      <div className="w-full max-w-full min-w-0 space-y-6">
        {/* ── TAB NAVIGATION ──────────────────────────────────────────────── */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--su-border)] pb-3">
          <div className="inline-flex flex-wrap items-center gap-1.5 rounded-xl border border-[var(--su-border)] bg-[var(--su-surface)] p-1 shadow-sm">
            <button
              type="button"
              onClick={() => setActiveTab('registrations')}
              className={`inline-flex items-center gap-2 rounded-lg px-3.5 py-2 text-xs font-bold transition-all ${
                activeTab === 'registrations'
                  ? 'bg-[#1C1C1A] text-white shadow-sm'
                  : 'text-[var(--su-text-muted)] hover:text-[var(--su-text)]'
              }`}
            >
              <span>🆕</span>
              <span>Register Customer Baru</span>
              {regData?.summary && (
                <span
                  className={`rounded-full px-2 py-0.5 text-[10px] font-extrabold ${
                    activeTab === 'registrations'
                      ? 'bg-amber-400 text-slate-950'
                      : 'bg-slate-200 text-slate-700'
                  }`}
                >
                  {formatNumber(regData.summary.totalRegistered)}
                </span>
              )}
            </button>

            <button
              type="button"
              onClick={() => setActiveTab('subscriptions')}
              className={`inline-flex items-center gap-2 rounded-lg px-3.5 py-2 text-xs font-bold transition-all ${
                activeTab === 'subscriptions'
                  ? 'bg-[#1C1C1A] text-white shadow-sm'
                  : 'text-[var(--su-text-muted)] hover:text-[var(--su-text)]'
              }`}
            >
              <span>💳</span>
              <span>Paket & Langganan</span>
            </button>

            <button
              type="button"
              onClick={() => setActiveTab('partners')}
              className={`inline-flex items-center gap-2 rounded-lg px-3.5 py-2 text-xs font-bold transition-all ${
                activeTab === 'partners'
                  ? 'bg-[#1C1C1A] text-white shadow-sm'
                  : 'text-[var(--su-text-muted)] hover:text-[var(--su-text)]'
              }`}
            >
              <span>🤝</span>
              <span>Partner & Affiliate</span>
            </button>

            <button
              type="button"
              onClick={() => setActiveTab('overview')}
              className={`inline-flex items-center gap-2 rounded-lg px-3.5 py-2 text-xs font-bold transition-all ${
                activeTab === 'overview'
                  ? 'bg-[#1C1C1A] text-white shadow-sm'
                  : 'text-[var(--su-text-muted)] hover:text-[var(--su-text)]'
              }`}
            >
              <span>📊</span>
              <span>Ringkasan & SaaS Analytics</span>
            </button>
          </div>

          <div className="text-[11px] font-medium text-[var(--su-text-muted)]">
            {activeTab === 'registrations'
              ? 'Memantau seluruh akun pendaftar, status aktivasi toko, dan aktivitas terakhir.'
              : activeTab === 'subscriptions'
                ? 'Kelola paket custom, status trial 30 hari, masa tenggang 7 hari, dan pencatatan pembayaran user.'
                : activeTab === 'partners'
                  ? 'Kelola partner, Wallet Ledger append-only, skema komisi custom, penarikan saldo, dan kebijakan atribusi.'
                  : 'Metrik makro GMV, MAU, MRR, dan Power Tenants lintas platform.'}
          </div>
        </div>

        {/* ── TAB 1 (DEFAULT): REGISTER CUSTOMER BARU ─────────────────────── */}
        {activeTab === 'registrations' && (
          <div className="w-full max-w-full min-w-0 space-y-5">
            {regErrorMsg && (
              <div className="rounded-xl border border-red-300 bg-red-50 p-4 text-xs font-semibold text-red-800">
                ⚠️ {regErrorMsg}
              </div>
            )}

            {/* Funnel Status KPI Cards (clickable as quick filter) */}
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-6 min-w-0">
              {(
                [
                  {
                    key: 'all',
                    label: 'Total Register',
                    count: regData?.summary?.totalRegistered ?? 0,
                    sub: timeframe === 'all' ? 'Semua Waktu' : `${timeframe} Hari Terakhir`,
                    accent: 'border-slate-200 bg-white text-slate-900',
                    activeRing: 'ring-2 ring-slate-900 border-slate-900',
                  },
                  {
                    key: 'active',
                    label: 'Aktif (≤30h)',
                    count: regData?.summary?.active ?? 0,
                    sub: 'Punya order & aktif',
                    accent: 'border-emerald-200 bg-emerald-50/40 text-emerald-700',
                    activeRing: 'ring-2 ring-emerald-600 border-emerald-600',
                  },
                  {
                    key: 'setup',
                    label: 'Setup (0 Order)',
                    count: regData?.summary?.setup ?? 0,
                    sub: 'Ada toko, belum order',
                    accent: 'border-blue-200 bg-blue-50/40 text-blue-700',
                    activeRing: 'ring-2 ring-blue-600 border-blue-600',
                  },
                  {
                    key: 'no_business',
                    label: 'Belum Buat Toko',
                    count: regData?.summary?.noBusiness ?? 0,
                    sub: 'Drop-off onboarding',
                    accent: 'border-amber-200 bg-amber-50/40 text-amber-700',
                    activeRing: 'ring-2 ring-amber-600 border-amber-600',
                  },
                  {
                    key: 'unverified',
                    label: 'Belum Verifikasi',
                    count: regData?.summary?.unverified ?? 0,
                    sub: 'Email belum klik link',
                    accent: 'border-rose-200 bg-rose-50/40 text-rose-700',
                    activeRing: 'ring-2 ring-rose-600 border-rose-600',
                  },
                  {
                    key: 'dormant',
                    label: 'Dorman (>30h)',
                    count: regData?.summary?.dormant ?? 0,
                    sub: 'Tidak aktif > 30 hari',
                    accent: 'border-slate-200 bg-slate-50 text-slate-600',
                    activeRing: 'ring-2 ring-slate-600 border-slate-600',
                  },
                ] as const
              ).map(card => {
                const isSelected = regStatusFilter === card.key
                return (
                  <button
                    key={card.key}
                    type="button"
                    onClick={() => {
                      setRegStatusFilter(card.key)
                      setRegPage(1)
                    }}
                    className={`min-w-0 overflow-hidden rounded-2xl border p-3.5 text-left shadow-sm transition hover:shadow-md ${card.accent} ${
                      isSelected ? card.activeRing : ''
                    }`}
                  >
                    <div className="truncate text-[10px] font-extrabold uppercase tracking-wider text-[var(--su-text-muted)]">
                      {card.label}
                    </div>
                    <div className="mt-1.5 truncate text-xl font-black tabular-nums sm:text-2xl">
                      {formatNumber(card.count)}
                    </div>
                    <div className="mt-1 truncate text-[10px] font-medium text-[var(--su-text-muted)]">
                      {card.sub}
                    </div>
                  </button>
                )
              })}
            </div>

            {/* Table Card with Filters, Sortable Headers, Pagination & Export */}
            <div className="min-w-0 overflow-hidden rounded-2xl border border-[var(--su-border)] bg-[var(--su-card)] p-5 shadow-sm">
              {/* Toolbar */}
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--su-border)]/70 pb-4">
                <div className="flex flex-wrap items-center gap-2">
                  {/* Account Type Filter (Default: Pendaftar Utama / Owner) */}
                  <div className="inline-flex rounded-xl border border-[var(--su-border)] bg-[var(--su-surface)] p-1">
                    {(
                      [
                        { key: 'owner', label: 'Pendaftar Utama', count: regData?.summary?.ownerCount },
                        {
                          key: 'all',
                          label: 'Semua Akun',
                          count:
                            regData?.summary !== undefined
                              ? (regData.summary.ownerCount || 0) + (regData.summary.staffCount || 0)
                              : undefined,
                        },
                        { key: 'staff', label: 'Staf Cabang', count: regData?.summary?.staffCount },
                      ] as const
                    ).map(opt => (
                      <button
                        key={opt.key}
                        type="button"
                        onClick={() => {
                          setRegAccountType(opt.key)
                          setRegPage(1)
                        }}
                        className={`rounded-lg px-2.5 py-1.5 text-xs font-bold whitespace-nowrap transition ${
                          regAccountType === opt.key
                            ? 'bg-[#1C1C1A] text-white shadow-sm'
                            : 'text-[var(--su-text-muted)] hover:text-[var(--su-text)]'
                        }`}
                      >
                        {opt.label}
                        {opt.count !== undefined ? ` (${formatNumber(opt.count)})` : ''}
                      </button>
                    ))}
                  </div>

                  {/* Status Filter Dropdown */}
                  <select
                    value={regStatusFilter}
                    onChange={e => {
                      setRegStatusFilter(e.target.value as 'all' | RegistrationStatus)
                      setRegPage(1)
                    }}
                    className="rounded-xl border border-[var(--su-border)] bg-[var(--su-bg)] px-3 py-2 text-xs font-bold text-[var(--su-text)] outline-none focus:border-[var(--su-accent)]"
                  >
                    <option value="all">Semua Status</option>
                    <option value="active">Aktif (≤30h)</option>
                    <option value="setup">Setup (0 Order)</option>
                    <option value="no_business">Belum Buat Toko</option>
                    <option value="unverified">Belum Verifikasi</option>
                    <option value="dormant">Dorman (&gt;30h)</option>
                  </select>
                </div>

                <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
                  <input
                    type="text"
                    placeholder="Cari nama, email, atau nama toko..."
                    value={regSearchInput}
                    onChange={e => setRegSearchInput(e.target.value)}
                    className="w-full min-w-[200px] flex-1 rounded-xl border border-[var(--su-border)] bg-[var(--su-bg)] px-3.5 py-2 text-xs font-medium text-[var(--su-text)] outline-none transition focus:border-[var(--su-accent)] focus:bg-white sm:w-64 sm:flex-initial"
                  />

                  <button
                    type="button"
                    onClick={() => setIsExportModalOpen(true)}
                    disabled={regLoading && !regData}
                    className="inline-flex shrink-0 items-center justify-center gap-1.5 rounded-xl bg-emerald-600 px-3.5 py-2 text-xs font-bold text-white shadow-sm transition hover:bg-emerald-700 disabled:opacity-50"
                  >
                    <span>📥</span>
                    <span>Export Excel / CSV</span>
                  </button>
                </div>
              </div>

              {/* Sortable Data Table */}
              <div className="mt-4 overflow-x-auto">
                <table className="w-full min-w-[880px] text-left text-xs">
                  <thead>
                    <tr className="border-b border-[var(--su-border)] text-[10px] font-extrabold uppercase tracking-wider text-[var(--su-text-faint)]">
                      <th className="py-3 pl-2 w-10">#</th>
                      {(
                        [
                          { field: 'name', label: 'Customer / User', align: 'text-left' },
                          { field: 'business_name', label: 'Toko / Unit Bisnis', align: 'text-left' },
                          { field: 'status', label: 'Status', align: 'text-left' },
                          { field: 'registered_at', label: 'Waktu Register', align: 'text-left' },
                          { field: 'last_active_at', label: 'Terakhir Aktif', align: 'text-left' },
                          { field: 'gmv', label: 'Order / GMV', align: 'text-right pr-2' },
                        ] as const
                      ).map(col => {
                        const isActive = regSortField === col.field
                        const sortIcon = isActive ? (regSortOrder === 'asc' ? '▲' : '▼') : '⇅'
                        return (
                          <th key={col.field} className={`py-3 ${col.align}`}>
                            <button
                              type="button"
                              onClick={() => handleSortHeader(col.field)}
                              className={`inline-flex items-center gap-1 uppercase tracking-wider transition hover:text-slate-900 ${
                                col.align.includes('text-right') ? 'flex-row-reverse' : ''
                              } ${isActive ? 'text-slate-900 font-black' : ''}`}
                              title={`Urutkan berdasarkan ${col.label}`}
                            >
                              <span>{col.label}</span>
                              <span className={`text-[10px] ${isActive ? 'text-amber-600' : 'opacity-50'}`}>
                                {sortIcon}
                              </span>
                            </button>
                          </th>
                        )
                      })}
                    </tr>
                  </thead>

                  <tbody className="divide-y divide-[var(--su-border)]/60">
                    {regLoading && !regData ? (
                      <tr>
                        <td colSpan={7} className="py-12 text-center text-xs text-[var(--su-text-muted)]">
                          Memuat data pendaftar customer...
                        </td>
                      </tr>
                    ) : regData?.items && regData.items.length > 0 ? (
                      regData.items.map((item, idx) => {
                        const meta = REG_STATUS_META[item.status] || REG_STATUS_META.dormant
                        const rowNumber = ((regData.pagination?.page || 1) - 1) * (regData.pagination?.limit || 25) + idx + 1
                        return (
                          <tr key={item.id} className="transition-colors hover:bg-[var(--su-bg)]/80">
                            <td className="py-3.5 pl-2 font-bold text-slate-400 tabular-nums">{rowNumber}</td>

                            {/* Customer / User */}
                            <td className="py-3.5 pr-3">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="font-bold text-slate-900">{item.name}</span>
                                <span
                                  className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${
                                    item.accountType === 'owner'
                                      ? 'bg-indigo-50 text-indigo-700 border border-indigo-200'
                                      : 'bg-slate-100 text-slate-600 border border-slate-200'
                                  }`}
                                >
                                  {item.accountType === 'owner' ? 'Owner' : 'Staf'}
                                </span>
                              </div>
                              <div className="mt-0.5 text-[11px] text-[var(--su-text-muted)]">{item.email || '-'}</div>
                            </td>

                            {/* Toko / Unit Bisnis */}
                            <td className="py-3.5 pr-3">
                              {item.businessCount > 0 && item.primaryBusinessName ? (
                                <div>
                                  <div className="font-semibold text-slate-800">{item.primaryBusinessName}</div>
                                  {item.businessCount > 1 && (
                                    <div className="mt-0.5 text-[10px] font-semibold text-indigo-600">
                                      +{item.businessCount - 1} cabang lainnya
                                    </div>
                                  )}
                                </div>
                              ) : (
                                <span className="text-[11px] italic text-slate-400">Belum ada toko</span>
                              )}
                            </td>

                            {/* Status */}
                            <td className="py-3.5 pr-3">
                              <span
                                className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[10px] font-bold whitespace-nowrap ${meta.badgeClass}`}
                              >
                                <span className={`size-1.5 rounded-full ${meta.dotClass}`} />
                                <span>{meta.label}</span>
                              </span>
                            </td>

                            {/* Waktu Register */}
                            <td className="py-3.5 pr-3 whitespace-nowrap">
                              <div className="font-semibold text-slate-800">{formatDateTimeID(item.registeredAt)}</div>
                              <div className="mt-0.5 text-[10px] text-[var(--su-text-muted)]">
                                {formatRelativeTimeID(item.registeredAt)}
                              </div>
                            </td>

                            {/* Terakhir Aktif */}
                            <td className="py-3.5 pr-3 whitespace-nowrap">
                              {item.lastActiveAt ? (
                                <div>
                                  <div className="font-semibold text-slate-800">{formatDateTimeID(item.lastActiveAt)}</div>
                                  <div className="mt-0.5 flex items-center gap-1.5 text-[10px] text-[var(--su-text-muted)]">
                                    <span>{formatRelativeTimeID(item.lastActiveAt)}</span>
                                    {item.lastActiveSource && (
                                      <span className="rounded bg-slate-100 px-1.5 py-0.5 font-semibold text-slate-600">
                                        via {item.lastActiveSource}
                                      </span>
                                    )}
                                  </div>
                                </div>
                              ) : (
                                <span className="text-[11px] italic text-slate-400">Belum pernah login</span>
                              )}
                            </td>

                            {/* Order / GMV */}
                            <td className="py-3.5 pr-2 text-right whitespace-nowrap tabular-nums">
                              <div className="font-black text-slate-900">{formatIDR(item.gmv)}</div>
                              <div className="mt-0.5 text-[10px] text-[var(--su-text-muted)]">
                                {formatNumber(item.ordersCount)} pesanan
                              </div>
                            </td>
                          </tr>
                        )
                      })
                    ) : (
                      <tr>
                        <td colSpan={7} className="py-10 text-center text-xs text-[var(--su-text-muted)]">
                          {regSearchQuery || regStatusFilter !== 'all'
                            ? 'Tidak ada pendaftar yang cocok dengan filter saat ini.'
                            : 'Belum ada data pendaftaran customer pada periode ini.'}
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>

              {/* Pagination Footer */}
              {regData?.pagination && (
                <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-[var(--su-border)]/70 pt-4 text-xs text-[var(--su-text-muted)]">
                  <div>
                    Menampilkan{' '}
                    <span className="font-bold text-slate-900">
                      {regData.pagination.total === 0
                        ? 0
                        : (regData.pagination.page - 1) * regData.pagination.limit + 1}
                    </span>
                    –
                    <span className="font-bold text-slate-900">
                      {Math.min(regData.pagination.page * regData.pagination.limit, regData.pagination.total)}
                    </span>{' '}
                    dari <span className="font-bold text-slate-900">{formatNumber(regData.pagination.total)}</span> akun
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <select
                      value={regLimit}
                      onChange={e => {
                        setRegLimit(Number(e.target.value))
                        setRegPage(1)
                      }}
                      className="rounded-lg border border-[var(--su-border)] bg-[var(--su-bg)] px-2.5 py-1.5 text-xs font-semibold text-slate-700"
                    >
                      <option value={25}>25 / halaman</option>
                      <option value={50}>50 / halaman</option>
                      <option value={100}>100 / halaman</option>
                    </select>

                    <button
                      type="button"
                      disabled={regData.pagination.page <= 1 || regLoading}
                      onClick={() => setRegPage(p => Math.max(1, p - 1))}
                      className="rounded-lg border border-[var(--su-border)] bg-white px-3 py-1.5 text-xs font-bold text-slate-700 transition hover:bg-slate-50 disabled:opacity-40"
                    >
                      ‹ Sebelumnya
                    </button>

                    <span className="px-2 text-xs font-bold text-slate-800">
                      Hal {regData.pagination.page} / {regData.pagination.totalPages}
                    </span>

                    <button
                      type="button"
                      disabled={regData.pagination.page >= regData.pagination.totalPages || regLoading}
                      onClick={() => setRegPage(p => Math.min(regData.pagination.totalPages, p + 1))}
                      className="rounded-lg border border-[var(--su-border)] bg-white px-3 py-1.5 text-xs font-bold text-slate-700 transition hover:bg-slate-50 disabled:opacity-40"
                    >
                      Berikutnya ›
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        )}

        {/* ── TAB 2: RINGKASAN & SAAS ANALYTICS (LAZY LOADED) ─────────────── */}
        {activeTab === 'overview' && (
          <div className="w-full max-w-full min-w-0 space-y-6">
            {/* Error notification if any */}
            {errorMsg && (
              <div className="rounded-xl border border-red-300 bg-red-50 p-4 text-xs font-semibold text-red-800">
                ⚠️ {errorMsg}
              </div>
            )}

        {/* ── 1. THE BIG 4 HERO KPI CARDS ─────────────────────────────────── */}
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4 min-w-0">
          {/* CARD 1: MRR */}
          <div className="relative min-w-0 overflow-hidden rounded-2xl border border-[var(--su-border)] bg-gradient-to-br from-white via-white to-amber-50/40 p-5 shadow-sm transition hover:shadow-md">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0 flex-1">
                <p className="text-xs font-bold uppercase tracking-wider text-[var(--su-text-muted)]">
                  Monthly Recurring Revenue (MRR)
                </p>
                <div className="mt-2 truncate text-2xl font-black text-slate-900 lg:text-3xl">
                  {formatCompactIDR(data?.summary?.projectedMrr || 0)}
                </div>
              </div>
              <div className="flex size-11 shrink-0 items-center justify-center rounded-xl bg-amber-500/10 text-xl text-amber-600">
                💎
              </div>
            </div>

            <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--su-border)]/60 pt-3 text-xs text-[var(--su-text-muted)]">
              <div>
                ARR: <span className="font-bold text-slate-900">{formatCompactIDR(data?.summary?.projectedArr || 0)}</span>
              </div>
              <div>
                ARPU: <span className="font-bold text-amber-600">{formatCompactIDR(data?.summary?.arpu || 0)}/toko</span>
              </div>
            </div>
            <div className="mt-1 text-[10px] font-semibold text-emerald-600">
              ● Berdasarkan Model Langganan 3-Tier SaaS
            </div>
          </div>

          {/* CARD 2: GMV */}
          <div className="relative min-w-0 overflow-hidden rounded-2xl border border-[var(--su-border)] bg-gradient-to-br from-white via-white to-blue-50/40 p-5 shadow-sm transition hover:shadow-md">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0 flex-1">
                <p className="text-xs font-bold uppercase tracking-wider text-[var(--su-text-muted)]">
                  Platform GMV ({timeframe === 'all' ? 'All-Time' : `${timeframe} Hari`})
                </p>
                <div className="mt-2 truncate text-2xl font-black text-slate-900 lg:text-3xl">
                  {formatCompactIDR(data?.summary?.currentPeriodGmv || 0)}
                </div>
              </div>
              <div className="flex size-11 shrink-0 items-center justify-center rounded-xl bg-blue-500/10 text-xl text-blue-600">
                🚀
              </div>
            </div>

            <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--su-border)]/60 pt-3 text-xs text-[var(--su-text-muted)]">
              <div className={`flex items-center gap-1 font-semibold ${(data?.summary?.gmvGrowthPct ?? 0) >= 0 ? 'text-emerald-600' : 'text-rose-600'}`}>
                <span>{(data?.summary?.gmvGrowthPct ?? 0) >= 0 ? '▲' : '▼'}</span>
                <span>{(data?.summary?.gmvGrowthPct ?? 0) >= 0 ? '+' : ''}{data?.summary?.gmvGrowthPct ?? 0}% vs periode lalu</span>
              </div>
              <div className="text-[11px] text-[var(--su-text-muted)]">
                AOV: <span className="font-bold text-slate-900">{formatCompactIDR(data?.summary?.aov || 0)}</span>
              </div>
            </div>
            <div className="mt-1 text-[10px] text-[var(--su-text-muted)]">
              Total Seluruh Waktu: <span className="font-semibold">{formatCompactIDR(data?.summary?.totalGmv || 0)}</span> ({formatNumber(data?.summary?.totalOrders || 0)} pesanan)
            </div>
          </div>

          {/* CARD 3: MAU */}
          <div className="relative min-w-0 overflow-hidden rounded-2xl border border-[var(--su-border)] bg-gradient-to-br from-white via-white to-indigo-50/40 p-5 shadow-sm transition hover:shadow-md">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0 flex-1">
                <p className="text-xs font-bold uppercase tracking-wider text-[var(--su-text-muted)]">
                  Monthly Active Users (MAU)
                </p>
                <div className="mt-2 truncate text-2xl font-black text-slate-900 lg:text-3xl">
                  {formatNumber(data?.summary?.mau ?? 0)}{' '}
                  <span className="text-sm font-semibold text-[var(--su-text-muted)]">pengguna</span>
                </div>
              </div>
              <div className="flex size-11 shrink-0 items-center justify-center rounded-xl bg-indigo-500/10 text-xl text-indigo-600">
                👥
              </div>
            </div>

            <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--su-border)]/60 pt-3 text-xs text-[var(--su-text-muted)]">
              <div>
                DAU Est.: <span className="font-bold text-slate-900">{formatNumber(data?.summary?.dau ?? 0)}</span>
              </div>
              <div className="rounded-md bg-indigo-100/70 px-2 py-0.5 font-bold text-indigo-700">
                Stickiness: {data?.summary?.stickinessRatio ?? 0}%
              </div>
            </div>
            <div className="mt-1 text-[10px] text-[var(--su-text-muted)]">
              Total Terdaftar: <span className="font-semibold">{formatNumber(data?.summary?.totalUsers ?? 0)} Profil</span>
            </div>
          </div>

          {/* CARD 4: ACTIVE TENANTS */}
          <div className="relative min-w-0 overflow-hidden rounded-2xl border border-[var(--su-border)] bg-gradient-to-br from-white via-white to-emerald-50/40 p-5 shadow-sm transition hover:shadow-md">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0 flex-1">
                <p className="text-xs font-bold uppercase tracking-wider text-[var(--su-text-muted)]">
                  Unit Bisnis (Tenants)
                </p>
                <div className="mt-2 truncate text-2xl font-black text-slate-900 lg:text-3xl">
                  {formatNumber(data?.summary?.activeBusinesses30d ?? 0)}{' '}
                  <span className="text-sm font-semibold text-[var(--su-text-muted)]">
                    / {formatNumber(data?.summary?.totalBusinesses ?? 0)} Toko
                  </span>
                </div>
              </div>
              <div className="flex size-11 shrink-0 items-center justify-center rounded-xl bg-emerald-500/10 text-xl text-emerald-600">
                🏢
              </div>
            </div>

            <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--su-border)]/60 pt-3 text-xs text-[var(--su-text-muted)]">
              <div className="flex items-center gap-1.5 font-semibold text-emerald-600">
                <span className="size-2 rounded-full bg-emerald-500" />
                <span>
                  {data?.summary?.totalBusinesses
                    ? Math.round(((data.summary.activeBusinesses30d || 0) / data.summary.totalBusinesses) * 100)
                    : 0}
                  % Aktif Transaksi (30h)
                </span>
              </div>
            </div>
            <div className="mt-1 text-[10px] text-[var(--su-text-muted)]">
              Volume Periode: <span className="font-semibold">{formatNumber(data?.summary?.currentPeriodOrdersCount ?? 0)} pesanan diproses</span>
            </div>
          </div>
        </div>

        {/* ── 2. VISUAL CHARTS: GMV RUN-RATE & SUBSCRIPTION TIERS ────────── */}
        <div className="grid grid-cols-1 gap-5 lg:grid-cols-3 min-w-0">
          {/* Left Chart: Daily GMV Progression (2 cols) */}
          <div className="min-w-0 overflow-hidden rounded-2xl border border-[var(--su-border)] bg-[var(--su-card)] p-5 shadow-sm lg:col-span-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <h3 className="text-base font-extrabold text-[var(--su-text)]">
                  Tren Laju Penjualan GMV Harian
                </h3>
                <p className="text-xs text-[var(--su-text-muted)]">
                  Volume transaksi harian dari seluruh toko di ShapeUp CRM dalam 30 hari terakhir.
                </p>
              </div>
              <div className="inline-flex shrink-0 items-center gap-3 text-xs">
                <span className="flex items-center gap-1.5 font-semibold text-[var(--su-primary)]">
                  <span className="size-2.5 rounded-full bg-[var(--su-primary)]" />
                  GMV
                </span>
              </div>
            </div>

            {/* SVG Area Chart */}
            <div className="mt-6 h-56 sm:h-64 w-full min-w-0">
              {data?.dailyTrend && data.dailyTrend.length > 0 ? (
                <div className="relative size-full min-w-0">
                  <svg className="size-full overflow-hidden" viewBox="0 0 800 200" preserveAspectRatio="none">
                    <defs>
                      <linearGradient id="gmvGradient" x1="0" y1="0" x2="0" y2="1">
                        <stop offset="0%" stopColor="#2563EB" stopOpacity="0.35" />
                        <stop offset="100%" stopColor="#2563EB" stopOpacity="0.0" />
                      </linearGradient>
                    </defs>

                    {/* Horizontal Grid lines */}
                    <line x1="0" y1="50" x2="800" y2="50" stroke="#E2E2DC" strokeDasharray="4 4" strokeWidth="1" />
                    <line x1="0" y1="100" x2="800" y2="100" stroke="#E2E2DC" strokeDasharray="4 4" strokeWidth="1" />
                    <line x1="0" y1="150" x2="800" y2="150" stroke="#E2E2DC" strokeDasharray="4 4" strokeWidth="1" />

                    {/* Area polygon */}
                    {(() => {
                      const points = data.dailyTrend.map((d, idx) => {
                        const x = (idx / (data.dailyTrend.length - 1 || 1)) * 800
                        const y = 200 - ((Number(d.gmv) || 0) / maxDailyGmv) * 180 - 10
                        return `${x},${y}`
                      })
                      const areaPoints = `0,200 ${points.join(' ')} 800,200`
                      return (
                        <>
                          <polygon points={areaPoints} fill="url(#gmvGradient)" />
                          <polyline
                            points={points.join(' ')}
                            fill="none"
                            stroke="#2563EB"
                            strokeWidth="3"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                          />
                        </>
                      )
                    })()}
                  </svg>

                  {/* X Axis Date Labels */}
                  <div className="mt-2 flex justify-between text-[10px] font-semibold text-[var(--su-text-faint)]">
                    <span>{data.dailyTrend[0]?.date}</span>
                    <span>{data.dailyTrend[Math.floor(data.dailyTrend.length / 2)]?.date}</span>
                    <span>{data.dailyTrend[data.dailyTrend.length - 1]?.date}</span>
                  </div>
                </div>
              ) : (
                <div className="flex h-full items-center justify-center text-xs text-[var(--su-text-muted)]">
                  Belum ada data transaksi pada rentang waktu ini.
                </div>
              )}
            </div>
          </div>

          {/* Right Chart: SaaS Subscription Tiers Decomposition (1 col) */}
          <div className="flex min-w-0 flex-col justify-between overflow-hidden rounded-2xl border border-[var(--su-border)] bg-[var(--su-card)] p-5 shadow-sm">
            <div>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-base font-extrabold text-[var(--su-text)]">
                  Struktur Paket & MRR
                </h3>
                <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-black uppercase tracking-wider text-amber-700">
                  SaaS Model
                </span>
              </div>
              <p className="mt-1 text-xs text-[var(--su-text-muted)]">
                Estimasi kontribusi pendapatan bulanan berulang berdasarkan skala bisnis tenant.
              </p>

              <div className="mt-5 space-y-3.5">
                {data?.tiers?.map(t => {
                  const sharePct =
                    data.summary.projectedMrr > 0
                      ? Math.round((t.mrr / data.summary.projectedMrr) * 100)
                      : 0

                  return (
                    <div key={t.name} className="rounded-xl border border-[var(--su-border)] bg-[var(--su-bg)] p-3.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2 min-w-0">
                          <span className="size-3 shrink-0 rounded-full" style={{ backgroundColor: t.color }} />
                          <span className="text-xs font-bold text-slate-800">{t.name}</span>
                          <span className="text-[10px] text-[var(--su-text-muted)]">
                            ({formatCompactIDR(t.price)}/bln)
                          </span>
                        </div>
                        <span className="text-xs font-black text-slate-900 shrink-0">{formatCompactIDR(t.mrr)}</span>
                      </div>

                      <div className="mt-2 flex items-center justify-between text-[11px] text-[var(--su-text-muted)]">
                        <span>{formatNumber(t.count)} unit bisnis</span>
                        <span className="font-semibold text-slate-700">{sharePct}% dari MRR</span>
                      </div>

                      <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-slate-200">
                        <div
                          className="h-full rounded-full transition-all duration-500"
                          style={{ width: `${sharePct}%`, backgroundColor: t.color }}
                        />
                      </div>
                    </div>
                  )
                })}
              </div>
            </div>

            <div className="mt-5 rounded-xl border border-amber-300 bg-amber-50/60 p-3 text-center">
              <div className="text-[11px] font-semibold text-amber-900">
                Target Realtime Billing Integrations:
              </div>
              <div className="mt-1 text-xs font-black text-amber-950">
                Midtrans / Xendit Recurring Subscriptions
              </div>
            </div>
          </div>
        </div>

        {/* ── 3. FOUNDER SANDBOX: INTERACTIVE TARGET MRR SIMULATOR ────────── */}
        <div className="min-w-0 overflow-hidden rounded-2xl border-2 border-dashed border-amber-400/60 bg-gradient-to-r from-amber-500/5 via-white to-amber-500/10 p-5 shadow-sm">
          <div className="flex flex-col gap-4 lg:flex-row lg:items-center lg:justify-between">
            <div className="min-w-0">
              <div className="inline-flex items-center gap-2 text-xs font-black uppercase tracking-wider text-amber-700">
                <span>⚡ Founder Sandbox</span>
                <span className="rounded bg-amber-200/80 px-1.5 py-0.5 text-[10px]">Interaktif</span>
              </div>
              <h3 className="mt-1 text-base font-black text-slate-900 sm:text-lg">
                Simulasi Target Pertumbuhan MRR & Valuasi SaaS
              </h3>
              <p className="text-xs text-[var(--su-text-muted)]">
                Gerakkan slider untuk memproyeksikan target omset SaaS jika jumlah toko aktif atau harga rata-rata langganan dinaikkan.
              </p>
            </div>

            <div className="grid w-full grid-cols-1 gap-3 sm:grid-cols-3 lg:w-auto lg:shrink-0">
              <div className="rounded-xl border border-amber-300/80 bg-white p-3 sm:text-right shadow-sm">
                <div className="text-[10px] font-bold uppercase tracking-wider text-[var(--su-text-muted)]">
                  Proyeksi Target MRR
                </div>
                <div className="mt-0.5 text-xl font-black text-amber-600 lg:text-2xl">
                  {formatCompactIDR(simMrr)}
                  <span className="text-xs font-bold text-slate-600">/bln</span>
                </div>
              </div>

              <div className="rounded-xl border border-slate-300 bg-white p-3 sm:text-right shadow-sm">
                <div className="text-[10px] font-bold uppercase tracking-wider text-[var(--su-text-muted)]">
                  Proyeksi Target ARR
                </div>
                <div className="mt-0.5 text-xl font-black text-blue-600 lg:text-2xl">
                  {formatCompactIDR(simArr)}
                  <span className="text-xs font-bold text-slate-600">/thn</span>
                </div>
              </div>

              <div className="rounded-xl border border-emerald-300 bg-white p-3 sm:text-right shadow-sm">
                <div className="text-[10px] font-bold uppercase tracking-wider text-[var(--su-text-muted)]">
                  Valuasi SaaS (5x ARR)
                </div>
                <div className="mt-0.5 text-xl font-black text-emerald-600 lg:text-2xl">
                  {formatCompactIDR(simValuation)}
                </div>
              </div>
            </div>
          </div>

          <div className="mt-5 grid grid-cols-1 gap-6 border-t border-amber-200/70 pt-5 md:grid-cols-2">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-bold text-slate-800">
                <span>Target Jumlah Toko Berlangganan (Tenants)</span>
                <span className="rounded bg-slate-900 px-2 py-0.5 text-white">{formatNumber(simTargetTenants)} Toko</span>
              </div>
              <input
                type="range"
                min="10"
                max="2000"
                step="10"
                value={simTargetTenants}
                onChange={e => setSimTargetTenants(Number(e.target.value))}
                className="mt-3 w-full cursor-pointer accent-amber-500"
              />
              <div className="flex justify-between text-[10px] text-[var(--su-text-muted)]">
                <span>10 Toko</span>
                <span>500 Toko</span>
                <span>1.000 Toko</span>
                <span>2.000 Toko</span>
              </div>
            </div>

            <div className="min-w-0">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-bold text-slate-800">
                <span>Rata-rata Harga Paket (ARPU Bulanan)</span>
                <span className="rounded bg-amber-600 px-2 py-0.5 text-white">{formatIDR(simAvgPrice)}</span>
              </div>
              <input
                type="range"
                min="99000"
                max="999000"
                step="50000"
                value={simAvgPrice}
                onChange={e => setSimAvgPrice(Number(e.target.value))}
                className="mt-3 w-full cursor-pointer accent-amber-500"
              />
              <div className="flex justify-between text-[10px] text-[var(--su-text-muted)]">
                <span>Rp 99rb (Starter)</span>
                <span>Rp 399rb (Pro)</span>
                <span>Rp 999rb (Enterprise)</span>
              </div>
            </div>
          </div>
        </div>

        {/* ── 4. TOP POWER TENANTS LEADERBOARD TABLE ─────────────────────── */}
        <div className="min-w-0 overflow-hidden rounded-2xl border border-[var(--su-border)] bg-[var(--su-card)] p-5 shadow-sm">
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0">
              <h3 className="text-base font-extrabold text-[var(--su-text)]">
                Leaderboard Toko Kontributor GMV Terbesar (Power Tenants)
              </h3>
              <p className="text-xs text-[var(--su-text-muted)]">
                Daftar unit bisnis dengan volume penjualan tertinggi di platform ShapeUp CRM.
              </p>
            </div>

            <div className="w-full sm:w-64 sm:shrink-0">
              <input
                type="text"
                placeholder="Cari nama toko / tenant..."
                value={searchTenant}
                onChange={e => setSearchTenant(e.target.value)}
                className="w-full rounded-xl border border-[var(--su-border)] bg-[var(--su-bg)] px-3.5 py-2 text-xs font-medium text-[var(--su-text)] outline-none transition focus:border-[var(--su-accent)] focus:bg-white"
              />
            </div>
          </div>

          <div className="mt-4 overflow-x-auto">
            <table className="w-full min-w-[640px] text-left text-xs">
              <thead>
                <tr className="border-b border-[var(--su-border)] text-[10px] font-extrabold uppercase tracking-wider text-[var(--su-text-faint)]">
                  <th className="py-3 pl-2">#</th>
                  <th className="py-3">Nama Toko (Tenant)</th>
                  <th className="py-3">Paket SaaS</th>
                  <th className="py-3 text-right">Kontribusi GMV</th>
                  <th className="py-3 text-center">Total Pesanan</th>
                  <th className="py-3 text-center">Status Aktivitas</th>
                  <th className="py-3 text-right pr-2">Aktivitas Terakhir</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--su-border)]/60">
                {filteredTenants.length > 0 ? (
                  filteredTenants.map((tenant, idx) => (
                    <tr key={tenant.id} className="transition-colors hover:bg-[var(--su-bg)]/80">
                      <td className="py-3.5 pl-2 font-bold text-slate-400">
                        {idx === 0 ? '🥇' : idx === 1 ? '🥈' : idx === 2 ? '🥉' : idx + 1}
                      </td>
                      <td className="py-3.5 font-bold text-slate-900">
                        {tenant.name}
                      </td>
                      <td className="py-3.5">
                        <span
                          className={`inline-block rounded-full px-2.5 py-0.5 text-[10px] font-extrabold uppercase ${
                            tenant.tier === 'Enterprise'
                              ? 'bg-amber-100 text-amber-800 border border-amber-300'
                              : tenant.tier === 'Pro'
                              ? 'bg-purple-100 text-purple-800 border border-purple-300'
                              : 'bg-blue-100 text-blue-800 border border-blue-300'
                          }`}
                        >
                          {tenant.tier}
                        </span>
                      </td>
                      <td className="py-3.5 text-right font-black text-slate-900">
                        {formatIDR(tenant.gmv)}
                      </td>
                      <td className="py-3.5 text-center font-bold text-[var(--su-text)]">
                        {formatNumber(tenant.ordersCount)}
                      </td>
                      <td className="py-3.5 text-center">
                        {tenant.isActive30d ? (
                          <span className="inline-flex items-center gap-1 text-[11px] font-bold text-emerald-600">
                            <span className="size-2 rounded-full bg-emerald-500 animate-pulse" />
                            Aktif
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-slate-400">
                            <span className="size-2 rounded-full bg-slate-300" />
                            Dorman
                          </span>
                        )}
                      </td>
                      <td className="py-3.5 text-right pr-2 text-[11px] text-[var(--su-text-muted)]">
                        {tenant.lastOrderDate
                          ? new Date(tenant.lastOrderDate).toLocaleDateString('id-ID', {
                              day: '2-digit',
                              month: 'short',
                              year: 'numeric',
                            })
                          : 'Belum ada transaksi'}
                      </td>
                    </tr>
                  ))
                ) : (
                  <tr>
                    <td colSpan={7} className="py-8 text-center text-xs text-[var(--su-text-muted)]">
                      {searchTenant ? 'Tidak ditemukan toko dengan kata kunci tersebut.' : 'Belum ada data toko.'}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>

        {/* ── 5. PLATFORM ROADMAP BANNER ─────────────────────────────────── */}
        <div className="min-w-0 overflow-hidden rounded-2xl border border-slate-800 bg-[#1C1C1A] p-5 text-white shadow-lg">
          <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0">
              <div className="inline-flex items-center gap-1.5 rounded-full bg-amber-400/20 px-3 py-1 text-[10px] font-black uppercase tracking-wider text-amber-400">
                <span>🚀 Langkah Lanjutan: Fase 2 & 3</span>
              </div>
              <h4 className="mt-2 text-base font-extrabold tracking-tight text-white">
                Siap Melangkah ke Otomasi Billing Langganan SaaS?
              </h4>
              <p className="mt-1 text-xs text-slate-300 max-w-2xl">
                Tahap antarmuka telah siap. Langkah berikutnya adalah migrasi skema tabel <code className="text-amber-400">platform_subscriptions</code> dan webhook payment gateway untuk menagih biaya sewa CRM secara otomatis ke tiap merchant.
              </p>
            </div>

            <div className="flex shrink-0 items-center gap-3">
              <Link
                href="/settings/business"
                className="w-full sm:w-auto text-center rounded-xl border border-white/20 bg-white/10 px-4 py-2.5 text-xs font-bold text-white transition hover:bg-white/20"
              >
                Kelola Unit Bisnis
              </Link>
            </div>
          </div>
        </div>
          </div>
        )}

        {/* ── TAB 2: PAKET & LANGGANAN USER ────────────────────────────────── */}
        {activeTab === 'subscriptions' && (
          <SubscriptionManagementTab refreshSignal={subRefreshSignal} />
        )}

        {/* ── TAB 3: PARTNER & AFFILIATE + WALLET LEDGER ───────────────────── */}
        {activeTab === 'partners' && (
          <PartnerManagementTab refreshSignal={partnerRefreshSignal} />
        )}

        {/* Universal Export Modal (Desktop + Android APK WebView + Mobile PWA) */}
        <UniversalExportModal
          isOpen={isExportModalOpen}
          onClose={() => setIsExportModalOpen(false)}
          title="Export Daftar Register Customer"
          subtitle="Unduh daftar akun pendaftar beserta status aktivasi toko dan aktivitas terakhir (.xlsx / .csv)."
          defaultFileName={`Register_Customer_ShapeUp_${new Date().toISOString().split('T')[0]}`}
          defaultScope="filtered"
          scopeOptions={[
            {
              key: 'filtered',
              label: 'Semua Data Sesuai Filter',
              description: `Ekspor seluruh ${formatNumber(regData?.pagination?.total || 0)} akun yang cocok dengan filter & periode aktif.`,
              badge: 'Rekomendasi',
            },
            {
              key: 'page',
              label: 'Halaman Aktif Saja',
              description: `Ekspor ${formatNumber(regData?.items?.length || 0)} akun yang tampil di halaman ${regData?.pagination?.page || 1}.`,
            },
          ]}
          onBuildExportData={handleBuildRegistrationExport}
          footnote="Mendukung unduhan langsung di Desktop Browser, PWA Mobile, maupun Android APK WebView."
        />
      </div>
    </PageLayout>
  )
}
