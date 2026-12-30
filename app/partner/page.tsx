"use client"

import { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import Link from 'next/link'
import { useUserContext } from '@/components/UserContext'
import { canAccessPath } from '@/lib/permissions'
import { FullScreenModal } from '@/components/ui/FullScreenModal'
import { useModalBackHandler } from '@/hooks/useModalBackHandler'
import type { CommissionTier, PartnerCommissionScheme, PartnerRow, PartnerSettings } from '@/lib/partnerHelper'

type PortalSection = 'overview' | 'referrals' | 'commissions' | 'wallet' | 'payouts' | 'settings'

interface MaskedReferral {
  id: string
  referredName: string
  referredEmailMasked: string
  registeredAt: string
  firstPaidAt: string | null
  subscriptionStatus: string
  planName: string
  totalCommissionEarned: number
}

interface CommissionItem {
  id: string
  referredName: string
  referredEmailMasked: string
  paymentAmount: number
  commissionAmount: number
  schemeName: string
  rateType: string
  rateValue: number
  holdingDays: number
  availableAt: string
  status: 'pending' | 'credited' | 'voided'
  creditedAt: string | null
  voidedAt: string | null
  voidReason: string | null
  createdAt: string
}

interface PayoutItem {
  id: string
  amount: number
  status: 'requested' | 'paid' | 'rejected'
  bank_name_snapshot: string
  bank_account_number_snapshot: string
  bank_account_holder_snapshot: string
  partner_notes: string | null
  admin_notes: string | null
  transfer_reference: string | null
  requested_at: string
  processed_at: string | null
}

interface WalletEntryItem {
  id: string
  entry_type: string
  amount: number
  balance_after: number
  reference_type: string
  reference_id: string | null
  description: string
  created_at: string
}

interface PartnerSummary {
  walletBalance: number
  pendingHoldingBalance: number
  requestedPayoutBalance: number
  totalPaidOut: number
  totalEarnedNet: number
  totalReferrals: number
  activePaidReferrals: number
  effectiveMinPayout: number
}

interface PartnerMeResponse {
  migrationPending?: boolean
  activated?: boolean
  canActivate?: boolean
  isOwner?: boolean
  hasStaffAssignment?: boolean
  partner?: PartnerRow
  scheme?: PartnerCommissionScheme | null
  defaultScheme?: PartnerCommissionScheme | null
  settings?: PartnerSettings
  summary?: PartnerSummary
  referrals?: MaskedReferral[]
  commissions?: CommissionItem[]
  payouts?: PayoutItem[]
  walletLedger?: WalletEntryItem[]
  error?: string
  code?: string
}

const formatIDR = (val: number) =>
  new Intl.NumberFormat('id-ID', {
    style: 'currency',
    currency: 'IDR',
    maximumFractionDigits: 0,
  }).format(Math.round(val || 0))

const formatSignedIDR = (val: number) => {
  const n = Math.round(val || 0)
  const abs = formatIDR(Math.abs(n))
  return n >= 0 ? `+${abs}` : `-${abs}`
}

const formatDateID = (iso: string | null | undefined, withTime = false) => {
  if (!iso) return '-'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return '-'
  return d.toLocaleString('id-ID', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    ...(withTime ? { hour: '2-digit', minute: '2-digit' } : {}),
  })
}

const SUB_STATUS_BADGE: Record<string, { label: string; cls: string }> = {
  active: { label: 'Berlangganan Aktif', cls: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
  trial: { label: 'Trial 30 Hari', cls: 'bg-blue-50 text-blue-700 border-blue-200' },
  grace_period: { label: 'Masa Tenggang', cls: 'bg-amber-50 text-amber-800 border-amber-200' },
  expired: { label: 'Expired', cls: 'bg-rose-50 text-rose-700 border-rose-200' },
  suspended: { label: 'Ditangguhkan', cls: 'bg-rose-50 text-rose-700 border-rose-200' },
  free: { label: 'Gratis', cls: 'bg-slate-100 text-slate-700 border-slate-200' },
  no_business: { label: 'Baru Daftar', cls: 'bg-slate-100 text-slate-600 border-slate-200' },
}

const WALLET_TYPE_META: Record<string, { label: string; cls: string }> = {
  commission_earned: { label: 'Komisi Masuk', cls: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
  payout_hold: { label: 'Penarikan Saldo', cls: 'bg-blue-50 text-blue-700 border-blue-200' },
  payout_release: { label: 'Saldo Dikembalikan', cls: 'bg-indigo-50 text-indigo-700 border-indigo-200' },
  clawback: { label: 'Clawback / Refund', cls: 'bg-rose-50 text-rose-700 border-rose-200' },
  bonus: { label: 'Bonus Partner', cls: 'bg-amber-50 text-amber-800 border-amber-200' },
  adjustment: { label: 'Penyesuaian', cls: 'bg-slate-100 text-slate-700 border-slate-200' },
}

const NAV_ITEMS: { id: PortalSection; label: string; icon: string }[] = [
  { id: 'overview', label: 'Ringkasan', icon: '📊' },
  { id: 'referrals', label: 'Klien Referral', icon: '👥' },
  { id: 'commissions', label: 'Riwayat Komisi', icon: '💎' },
  { id: 'wallet', label: 'Mutasi Dompet', icon: '📒' },
  { id: 'payouts', label: 'Penarikan Saldo', icon: '🏦' },
  { id: 'settings', label: 'Pengaturan & Rekening', icon: '⚙️' },
]

export default function ZohoPartnerPortalPage() {
  const {
    userProfile,
    businesses,
    currentUserRole,
    currentUserPermissions,
    isOwner,
    hasStaffAssignment,
    hasPartnerProfile,
    bizLoading,
    handleLogout,
    refreshProfile,
  } = useUserContext()

  const [section, setSection] = useState<PortalSection>('overview')
  const [mobileNavOpen, setMobileNavOpen] = useState(false)
  const [data, setData] = useState<PartnerMeResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [forbiddenMsg, setForbiddenMsg] = useState<string | null>(null)

  const [activating, setActivating] = useState(false)
  const [copiedTarget, setCopiedTarget] = useState<string | null>(null)
  const [referralSearch, setReferralSearch] = useState('')
  const [walletTypeFilter, setWalletTypeFilter] = useState<string>('all')

  // Settings form state
  const [customCode, setCustomCode] = useState('')
  const [bankName, setBankName] = useState('')
  const [bankNumber, setBankNumber] = useState('')
  const [bankHolder, setBankHolder] = useState('')
  const [phone, setPhone] = useState('')
  const [savingSettings, setSavingSettings] = useState(false)
  const [settingsFeedback, setSettingsFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null)
  const hydratedSettingsPartnerIdRef = useRef<string | null>(null)

  // Withdraw Modal state (with prevIsOpenRef one-time transition guard!)
  const [isWithdrawOpen, setIsWithdrawOpen] = useState(false)
  const [withdrawAmount, setWithdrawAmount] = useState('')
  const [withdrawNotes, setWithdrawNotes] = useState('')
  const [withdrawSubmitting, setWithdrawSubmitting] = useState(false)
  const [withdrawError, setWithdrawError] = useState<string | null>(null)
  const prevWithdrawOpenRef = useRef(false)

  useModalBackHandler(mobileNavOpen, () => setMobileNavOpen(false))

  const clientCanAccess = useMemo(() => {
    if (bizLoading && !userProfile) return true
    return canAccessPath('/partner', {
      role: currentUserRole,
      permissions: currentUserPermissions,
      isOwner,
      hasStaffAssignment,
      hasExistingPartnerProfile: hasPartnerProfile || Boolean(data?.activated),
      email: userProfile?.email,
    })
  }, [
    bizLoading,
    userProfile,
    currentUserRole,
    currentUserPermissions,
    isOwner,
    hasStaffAssignment,
    hasPartnerProfile,
    data?.activated,
  ])

  const loadPartnerData = useCallback(async () => {
    setLoading(true)
    setErrorMsg(null)
    setForbiddenMsg(null)
    try {
      const res = await fetch('/api/partner/me', { cache: 'no-store' })
      const json = (await res.json().catch(() => null)) as PartnerMeResponse | null
      if (res.status === 403) {
        setForbiddenMsg(
          json?.error || 'Akun staf tidak dapat mengakses Program Partner/Affiliate.'
        )
        setData(null)
        return
      }
      if (!res.ok || !json) {
        throw new Error(json?.error || `Gagal memuat Portal Partner (${res.status})`)
      }
      setData(json)
      if (json.partner && hydratedSettingsPartnerIdRef.current !== json.partner.id) {
        hydratedSettingsPartnerIdRef.current = json.partner.id
        setCustomCode(json.partner.referral_code || '')
        setBankName(json.partner.bank_name || '')
        setBankNumber(json.partner.bank_account_number || '')
        setBankHolder(json.partner.bank_account_holder || '')
        setPhone(json.partner.phone || '')
      }
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Gagal memuat data Portal Partner.')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadPartnerData()
  }, [loadPartnerData])

  // One-time transition guard for Withdraw modal input stability
  useEffect(() => {
    const isTransitionToOpen = isWithdrawOpen && !prevWithdrawOpenRef.current
    prevWithdrawOpenRef.current = isWithdrawOpen
    if (!isTransitionToOpen) return
    const maxBal = Math.max(0, data?.summary?.walletBalance || 0)
    setWithdrawAmount(maxBal > 0 ? String(maxBal) : '')
    setWithdrawNotes('')
    setWithdrawError(null)
  }, [isWithdrawOpen, data?.summary?.walletBalance])

  const siteOrigin = useMemo(() => {
    if (typeof window !== 'undefined' && window.location.origin) {
      return window.location.origin
    }
    return process.env.NEXT_PUBLIC_SITE_URL || 'https://app.shapeupcrm.biz.id'
  }, [])

  const referralCode = data?.partner?.referral_code || ''
  const registerRefUrl = referralCode ? `${siteOrigin}/register?ref=${encodeURIComponent(referralCode)}` : ''
  const landingRefUrl = referralCode ? `${siteOrigin}/?ref=${encodeURIComponent(referralCode)}` : ''

  const handleCopy = async (key: string, text: string) => {
    if (!text) return
    try {
      await navigator.clipboard.writeText(text)
      setCopiedTarget(key)
      setTimeout(() => setCopiedTarget((cur) => (cur === key ? null : cur)), 2000)
    } catch {
      alert('Salin manual: ' + text)
    }
  }

  const handleActivate = async () => {
    if (activating) return
    setActivating(true)
    setErrorMsg(null)
    try {
      const res = await fetch('/api/partner/me', { method: 'POST' })
      const json = await res.json().catch(() => null)
      if (!res.ok) {
        throw new Error(json?.error || 'Gagal mengaktifkan akun partner.')
      }
      await loadPartnerData()
      void refreshProfile(true)
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Gagal mengaktifkan akun partner.')
    } finally {
      setActivating(false)
    }
  }

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault()
    if (savingSettings) return
    setSavingSettings(true)
    setSettingsFeedback(null)
    try {
      const res = await fetch('/api/partner/me', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          referral_code: customCode.trim().toUpperCase(),
          bank_name: bankName.trim(),
          bank_account_number: bankNumber.trim(),
          bank_account_holder: bankHolder.trim(),
          phone: phone.trim(),
        }),
      })
      const json = await res.json().catch(() => null)
      if (!res.ok) {
        throw new Error(json?.error || 'Gagal menyimpan pengaturan.')
      }
      setSettingsFeedback({ type: 'ok', text: 'Pengaturan kode referral & rekening berhasil disimpan.' })
      hydratedSettingsPartnerIdRef.current = null
      await loadPartnerData()
    } catch (err: unknown) {
      setSettingsFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'Gagal menyimpan pengaturan.',
      })
    } finally {
      setSavingSettings(false)
    }
  }

  const handleWithdrawSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (withdrawSubmitting) return
    setWithdrawError(null)
    const numAmount = Math.round(Number(withdrawAmount))
    if (!Number.isFinite(numAmount) || numAmount <= 0) {
      setWithdrawError('Masukkan nominal penarikan yang valid.')
      return
    }
    const minPayout = data?.summary?.effectiveMinPayout || 100000
    const maxBal = data?.summary?.walletBalance || 0
    if (numAmount < minPayout) {
      setWithdrawError(`Minimal penarikan adalah ${formatIDR(minPayout)}.`)
      return
    }
    if (numAmount > maxBal) {
      setWithdrawError(`Saldo siap tarik Anda saat ini adalah ${formatIDR(maxBal)}.`)
      return
    }

    setWithdrawSubmitting(true)
    try {
      const res = await fetch('/api/partner/payouts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          amount: numAmount,
          notes: withdrawNotes.trim() || null,
        }),
      })
      const json = await res.json().catch(() => null)
      if (!res.ok) {
        throw new Error(json?.error || 'Gagal mengajukan penarikan.')
      }
      setIsWithdrawOpen(false)
      setSection('payouts')
      await loadPartnerData()
    } catch (err: unknown) {
      setWithdrawError(err instanceof Error ? err.message : 'Gagal mengajukan penarikan saldo.')
    } finally {
      setWithdrawSubmitting(false)
    }
  }

  const filteredReferrals = useMemo(() => {
    const list = data?.referrals || []
    const q = referralSearch.trim().toLowerCase()
    if (!q) return list
    return list.filter(
      (r) =>
        (r.referredName || '').toLowerCase().includes(q) ||
        (r.referredEmailMasked || '').toLowerCase().includes(q) ||
        (r.planName || '').toLowerCase().includes(q)
    )
  }, [data?.referrals, referralSearch])

  const filteredLedger = useMemo(() => {
    const list = data?.walletLedger || []
    if (walletTypeFilter === 'all') return list
    return list.filter((w) => w.entry_type === walletTypeFilter)
  }, [data?.walletLedger, walletTypeFilter])

  const activeSchemeSummary = useMemo(() => {
    const partner = data?.partner
    const scheme = data?.scheme
    if (partner?.custom_commission_type && partner.custom_commission_value !== null) {
      return {
        badge: 'Override Khusus',
        headline:
          partner.custom_commission_type === 'fixed'
            ? `${formatIDR(Number(partner.custom_commission_value))} / pembayaran`
            : `${Number(partner.custom_commission_value)}% berulang`,
        duration: scheme?.recurring_duration_months ? `${scheme.recurring_duration_months} bulan` : 'Selamanya (Lifetime)',
      }
    }
    if (!scheme) {
      return { badge: 'Standar', headline: '10% Selamanya', duration: 'Selamanya (Lifetime)' }
    }
    const headline =
      scheme.commission_type === 'fixed'
        ? `${formatIDR(Number(scheme.commission_value))} / pembayaran`
        : scheme.commission_type === 'tiered'
          ? `Bertingkat (mulai ${Number(scheme.commission_value)}%)`
          : `${Number(scheme.commission_value)}% berulang`
    return {
      badge: scheme.is_active ? scheme.name : `${scheme.name} (Legacy)`,
      headline,
      duration: scheme.recurring_duration_months ? `${scheme.recurring_duration_months} bulan` : 'Selamanya (Lifetime)',
    }
  }, [data?.partner, data?.scheme])

  const hasBankDetails = Boolean(
    data?.partner?.bank_name &&
    data?.partner?.bank_account_number &&
    data?.partner?.bank_account_holder
  )

  // ── Layer 2 & 3 Staff Block Screen ──────────────────────────────────────────
  if (forbiddenMsg || (!loading && !clientCanAccess)) {
    return (
      <div className="min-h-screen bg-[#F6F7FB] flex items-center justify-center p-6">
        <div className="w-full max-w-md bg-white border border-slate-200 rounded-2xl shadow-sm p-8 text-center space-y-5">
          <div className="w-14 h-14 mx-auto rounded-2xl bg-rose-50 border border-rose-200 flex items-center justify-center text-2xl">
            🚫
          </div>
          <div className="space-y-2">
            <h1 className="text-xl font-black text-slate-900">Akses Portal Partner Ditolak</h1>
            <p className="text-sm text-slate-600 leading-relaxed">
              {forbiddenMsg ||
                'Program Partner / Affiliate khusus untuk akun Pemilik Bisnis (Owner) atau Partner Mandiri, dan tidak tersedia untuk akun Staf.'}
            </p>
          </div>
          <div className="flex flex-col gap-2.5 pt-2">
            <Link
              href="/onboarding"
              className="w-full py-2.5 px-4 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-bold text-sm"
            >
              ← Kembali ke ShapeUp CRM
            </Link>
            <button
              type="button"
              onClick={() => void handleLogout()}
              className="w-full py-2.5 px-4 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-semibold text-xs"
            >
              Keluar (Logout)
            </button>
          </div>
        </div>
      </div>
    )
  }

  // ── Loading Screen ──────────────────────────────────────────────────────────
  if (loading && !data) {
    return (
      <div className="min-h-screen bg-[#F6F7FB] flex items-center justify-center p-6">
        <div className="text-center space-y-3">
          <div className="w-12 h-12 mx-auto rounded-xl bg-blue-600 text-white font-black text-xl flex items-center justify-center animate-pulse">
            S
          </div>
          <p className="text-sm font-semibold text-slate-500">Memuat ShapeUp Partner Portal...</p>
        </div>
      </div>
    )
  }

  // ── Migration Pending Notice ────────────────────────────────────────────────
  if (data?.migrationPending) {
    return (
      <div className="min-h-screen bg-[#F6F7FB] flex items-center justify-center p-6">
        <div className="w-full max-w-lg bg-white border border-amber-200 rounded-2xl shadow-sm p-8 text-center space-y-4">
          <div className="text-3xl">🛠️</div>
          <h1 className="text-lg font-black text-slate-900">Modul Partner Sedang Disiapkan</h1>
          <p className="text-sm text-slate-600 leading-relaxed">
            Migrasi database Program Partner (`20261229100000_create_partner_affiliate_system.sql`) belum dijalankan di Supabase.
          </p>
          <Link
            href="/onboarding"
            className="inline-block py-2.5 px-5 rounded-xl bg-slate-900 text-white font-bold text-sm"
          >
            ← Kembali ke CRM
          </Link>
        </div>
      </div>
    )
  }

  // ── 1-Click Auto-Approve Activation Screen (For CRM Owners / Eligible Users) ──
  if (data && !data.activated) {
    const defScheme = data.defaultScheme
    return (
      <div className="min-h-screen bg-[#F6F7FB] flex flex-col">
        <header className="h-16 bg-white border-b border-slate-200 px-5 sm:px-8 flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="w-9 h-9 rounded-lg bg-blue-600 text-white font-black flex items-center justify-center">
              S
            </div>
            <div>
              <div className="font-extrabold text-sm text-slate-900 leading-none">ShapeUp Partner</div>
              <div className="text-[10px] font-bold uppercase tracking-widest text-slate-500 mt-0.5">
                Partner Portal
              </div>
            </div>
          </div>
          {businesses.length > 0 ? (
            <Link
              href="/onboarding"
              className="px-3.5 py-2 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-xs font-bold text-slate-700"
            >
              ← Kembali ke CRM
            </Link>
          ) : (
            <button
              type="button"
              onClick={() => void handleLogout()}
              className="px-3.5 py-2 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-xs font-bold text-slate-700"
            >
              Keluar
            </button>
          )}
        </header>

        <main className="flex-1 flex items-center justify-center p-5 sm:p-10">
          <div className="w-full max-w-2xl bg-white border border-slate-200/90 rounded-2xl shadow-sm overflow-hidden">
            <div className="bg-gradient-to-r from-[#0F172A] via-[#1E3A8A] to-[#1D4ED8] p-7 sm:p-9 text-white">
              <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full bg-white/10 border border-white/20 text-xs font-bold mb-4">
                ⚡ Aktivasi Instan • Tanpa Menunggu Persetujuan
              </span>
              <h1 className="text-2xl sm:text-3xl font-black tracking-tight">
                Aktifkan Akun ShapeUp Partner Anda
              </h1>
              <p className="text-sm text-blue-100 mt-2 leading-relaxed max-w-xl">
                Gunakan akun ShapeUp yang sama untuk merekomendasikan ShapeUp CRM dan dapatkan komisi berulang otomatis yang masuk ke Wallet Ledger Anda.
              </p>
            </div>

            <div className="p-7 sm:p-9 space-y-6">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                <div className="p-4 rounded-xl bg-slate-50 border border-slate-200/80">
                  <div className="text-xs font-bold text-slate-500 uppercase tracking-wider">Skema Awal</div>
                  <div className="text-lg font-black text-blue-700 mt-1">
                    {defScheme
                      ? defScheme.commission_type === 'fixed'
                        ? formatIDR(Number(defScheme.commission_value))
                        : `${Number(defScheme.commission_value)}%`
                      : '10%'}{' '}
                    Selamanya
                  </div>
                  <div className="text-xs text-slate-500 mt-0.5">Komisi berulang setiap bayar</div>
                </div>
                <div className="p-4 rounded-xl bg-slate-50 border border-slate-200/80">
                  <div className="text-xs font-bold text-slate-500 uppercase tracking-wider">Cookie Atribusi</div>
                  <div className="text-lg font-black text-slate-900 mt-1">
                    {data.settings?.cookie_window_days || 90} Hari
                  </div>
                  <div className="text-xs text-slate-500 mt-0.5">Terkunci permanen saat daftar</div>
                </div>
                <div className="p-4 rounded-xl bg-slate-50 border border-slate-200/80">
                  <div className="text-xs font-bold text-slate-500 uppercase tracking-wider">Min. Penarikan</div>
                  <div className="text-lg font-black text-slate-900 mt-1">
                    {formatIDR(defScheme?.min_payout_amount || data.settings?.default_min_payout_amount || 100000)}
                  </div>
                  <div className="text-xs text-slate-500 mt-0.5">Tarik penuh atau sebagian</div>
                </div>
              </div>

              {errorMsg && (
                <div className="p-3.5 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs font-semibold">
                  ⚠️ {errorMsg}
                </div>
              )}

              <div className="flex flex-col sm:flex-row items-center gap-3 pt-2">
                <button
                  type="button"
                  disabled={activating}
                  onClick={() => void handleActivate()}
                  className="w-full sm:w-auto flex-1 py-3.5 px-6 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-bold text-sm shadow-sm shadow-blue-600/25 transition disabled:opacity-60"
                >
                  {activating ? 'Mengaktifkan Portal Partner...' : '🤝 Aktifkan Akun Partner Sekarang (Gratis)'}
                </button>
                {businesses.length > 0 && (
                  <Link
                    href="/onboarding"
                    className="w-full sm:w-auto text-center py-3.5 px-5 rounded-xl border border-slate-200 hover:bg-slate-50 text-slate-700 font-bold text-sm"
                  >
                    Nanti Saja
                  </Link>
                )}
              </div>
            </div>
          </div>
        </main>
      </div>
    )
  }

  // ── Active Zoho Partner Portal ──────────────────────────────────────────────
  const summary = data?.summary || {
    walletBalance: 0,
    pendingHoldingBalance: 0,
    requestedPayoutBalance: 0,
    totalPaidOut: 0,
    totalEarnedNet: 0,
    totalReferrals: 0,
    activePaidReferrals: 0,
    effectiveMinPayout: 100000,
  }
  const partner = data?.partner
  const scheme = data?.scheme
  const tiers = (Array.isArray(scheme?.tiers_json) ? scheme.tiers_json : []) as CommissionTier[]

  const sectionTitle = NAV_ITEMS.find((n) => n.id === section)?.label || 'Ringkasan'

  return (
    <div className="min-h-screen flex bg-[#F6F7FB] text-slate-900">
      {/* ── ZOHO-STYLE LEFT PARTNER SIDEBAR ─────────────────────────────── */}
      <aside
        className={`fixed inset-y-0 left-0 z-50 w-64 bg-[#0F172A] text-white flex flex-col transition-transform duration-200 lg:translate-x-0 ${
          mobileNavOpen ? 'translate-x-0' : '-translate-x-full'
        }`}
      >
        {/* Partner Brand */}
        <div className="h-16 px-5 border-b border-white/10 flex items-center justify-between">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-gradient-to-br from-blue-500 to-indigo-600 flex items-center justify-center font-black text-sm shadow-md">
              S
            </div>
            <div>
              <div className="font-extrabold text-sm tracking-tight leading-none">ShapeUp</div>
              <div className="text-[10px] font-bold uppercase tracking-[0.18em] text-blue-400 mt-0.5">
                Partner Portal
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setMobileNavOpen(false)}
            className="lg:hidden p-1.5 rounded-lg text-slate-400 hover:text-white"
            aria-label="Tutup menu"
          >
            ✕
          </button>
        </div>

        {/* Partner Identity & Code Card */}
        <div className="p-4 border-b border-white/10">
          <div className="rounded-xl bg-white/[0.06] border border-white/10 p-3 space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
                Kode Referral
              </span>
              <span
                className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${
                  partner?.status === 'active'
                    ? 'bg-emerald-500/20 text-emerald-300'
                    : 'bg-rose-500/20 text-rose-300'
                }`}
              >
                {partner?.status === 'active' ? 'Aktif' : 'Ditangguhkan'}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2">
              <span className="font-mono font-extrabold text-sm text-white tracking-wider truncate">
                {referralCode || '-'}
              </span>
              <button
                type="button"
                onClick={() => void handleCopy('code', referralCode)}
                className="shrink-0 px-2 py-1 rounded-md bg-blue-600 hover:bg-blue-500 text-[10px] font-bold text-white transition"
              >
                {copiedTarget === 'code' ? '✓ Disalin' : 'Salin'}
              </button>
            </div>
          </div>
        </div>

        {/* Navigation Links */}
        <nav className="flex-1 overflow-y-auto p-3 space-y-1">
          {NAV_ITEMS.map((item) => {
            const active = section === item.id
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => {
                  setSection(item.id)
                  setMobileNavOpen(false)
                }}
                className={`w-full flex items-center gap-3 px-3.5 py-2.5 rounded-lg text-left text-xs font-bold transition ${
                  active
                    ? 'bg-blue-600 text-white shadow-sm shadow-blue-600/30'
                    : 'text-slate-300 hover:bg-white/[0.07] hover:text-white'
                }`}
              >
                <span className="text-sm">{item.icon}</span>
                <span>{item.label}</span>
              </button>
            )
          })}
        </nav>

        {/* Bottom Switch / Logout Rail */}
        <div className="p-3 border-t border-white/10 space-y-1.5">
          {businesses.length > 0 ? (
            <Link
              href="/onboarding"
              className="w-full flex items-center gap-2.5 px-3.5 py-2.5 rounded-lg bg-white/[0.07] hover:bg-white/[0.12] text-xs font-bold text-blue-200 transition"
            >
              <span>←</span>
              <span>Kembali ke CRM</span>
            </Link>
          ) : (
            <Link
              href="/onboarding?create_business=1"
              className="w-full flex items-center gap-2.5 px-3.5 py-2.5 rounded-lg bg-white/[0.05] hover:bg-white/[0.1] text-[11px] font-semibold text-slate-300 transition"
            >
              <span>🏢</span>
              <span>Pakai ShapeUp untuk Bisnis</span>
            </Link>
          )}
          <button
            type="button"
            onClick={() => void handleLogout()}
            className="w-full flex items-center gap-2.5 px-3.5 py-2 rounded-lg text-xs font-semibold text-rose-300/80 hover:bg-rose-500/10 hover:text-rose-300 transition"
          >
            <span>⏻</span>
            <span>Keluar (Logout)</span>
          </button>
        </div>
      </aside>

      {/* Mobile Drawer Backdrop */}
      {mobileNavOpen && (
        <div
          onClick={() => setMobileNavOpen(false)}
          className="fixed inset-0 z-40 bg-slate-950/50 backdrop-blur-[1px] lg:hidden"
        />
      )}

      {/* ── MAIN WORKSPACE ──────────────────────────────────────────────── */}
      <div className="flex-1 flex flex-col min-w-0 lg:ml-64">
        {/* Sticky Zoho Topbar */}
        <header className="sticky top-0 z-30 h-16 bg-white border-b border-slate-200/90 px-4 sm:px-7 flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setMobileNavOpen(true)}
              className="lg:hidden p-2 rounded-lg border border-slate-200 text-slate-600 hover:bg-slate-50"
              aria-label="Buka menu navigasi"
            >
              ☰
            </button>
            <div className="min-w-0">
              <h1 className="text-base sm:text-lg font-extrabold text-slate-900 truncate">
                {sectionTitle}
              </h1>
              <p className="hidden sm:block text-[11px] font-medium text-slate-500 truncate">
                ShapeUp Partner Console • {activeSchemeSummary.badge}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2.5 shrink-0">
            <div className="hidden md:flex flex-col items-end pr-2 border-r border-slate-200">
              <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400">
                Saldo Dompet
              </span>
              <span
                className={`text-sm font-black tabular-nums ${
                  summary.walletBalance < 0 ? 'text-rose-600' : 'text-emerald-700'
                }`}
              >
                {formatIDR(summary.walletBalance)}
              </span>
            </div>

            <button
              type="button"
              disabled={partner?.status !== 'active' || summary.walletBalance < summary.effectiveMinPayout}
              onClick={() => setIsWithdrawOpen(true)}
              className="px-3.5 py-2 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold shadow-2xs transition disabled:opacity-45 disabled:cursor-not-allowed"
            >
              Tarik Saldo
            </button>

            <button
              type="button"
              onClick={() => void loadPartnerData()}
              title="Segarkan data"
              className="p-2 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-slate-600 text-xs font-bold"
            >
              🔄
            </button>
          </div>
        </header>

        {/* Page Body */}
        <main className="flex-1 w-full max-w-[1440px] mx-auto p-4 sm:p-6 lg:p-7 space-y-5 min-w-0">
          {errorMsg && (
            <div className="p-4 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs font-semibold">
              ⚠️ {errorMsg}
            </div>
          )}

          {partner?.status === 'suspended' && (
            <div className="p-4 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs font-semibold">
              ⚠️ Akun Partner Anda sedang ditangguhkan oleh admin. Hubungi tim support ShapeUp untuk informasi lebih lanjut.
            </div>
          )}

          {summary.walletBalance < 0 && (
            <div className="p-4 rounded-xl bg-amber-50 border border-amber-300 text-amber-900 text-xs font-semibold leading-relaxed">
              ℹ️ Saldo dompet Anda sedang negatif ({formatIDR(summary.walletBalance)}) karena adanya clawback dari pembayaran klien yang dibatalkan/refund. Saldo akan otomatis kembali positif saat komisi berikutnya masuk.
            </div>
          )}

          {/* ── SECTION: OVERVIEW ───────────────────────────────────────── */}
          {section === 'overview' && (
            <div className="space-y-5">
              {/* Zoho-style Referral Link Strip */}
              <div className="bg-white border border-slate-200/90 rounded-xl shadow-2xs overflow-hidden">
                <div className="px-5 py-4 border-b border-slate-100 flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h2 className="text-sm font-extrabold text-slate-900">Tautan Referral Anda</h2>
                    <p className="text-xs text-slate-500 mt-0.5">
                      Bagikan tautan ini. Cookie pelacakan aktif {data?.settings?.cookie_window_days || 90} hari dan langsung terkunci saat klien mendaftar.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setSection('settings')}
                    className="text-xs font-bold text-blue-600 hover:underline"
                  >
                    Ubah Kode Custom →
                  </button>
                </div>
                <div className="p-5 grid grid-cols-1 lg:grid-cols-2 gap-4">
                  <div className="space-y-1.5 min-w-0">
                    <label className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
                      Link Langsung Daftar (Konversi Tertinggi)
                    </label>
                    <div className="flex items-center gap-2">
                      <input
                        readOnly
                        value={registerRefUrl}
                        className="flex-1 min-w-0 px-3.5 py-2.5 rounded-lg bg-slate-50 border border-slate-200 text-xs font-mono text-slate-700"
                      />
                      <button
                        type="button"
                        onClick={() => void handleCopy('reg_url', registerRefUrl)}
                        className="shrink-0 px-3.5 py-2.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold"
                      >
                        {copiedTarget === 'reg_url' ? '✓ Disalin' : 'Salin'}
                      </button>
                      <a
                        href={`https://wa.me/?text=${encodeURIComponent(
                          `Coba ShapeUp CRM untuk kelola pelanggan, POS, & repeat order bisnis Anda (gratis trial 30 hari): ${registerRefUrl}`
                        )}`}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="shrink-0 px-3 py-2.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold"
                      >
                        WA
                      </a>
                    </div>
                  </div>
                  <div className="space-y-1.5 min-w-0">
                    <label className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
                      Link Halaman Utama (Landing Page)
                    </label>
                    <div className="flex items-center gap-2">
                      <input
                        readOnly
                        value={landingRefUrl}
                        className="flex-1 min-w-0 px-3.5 py-2.5 rounded-lg bg-slate-50 border border-slate-200 text-xs font-mono text-slate-700"
                      />
                      <button
                        type="button"
                        onClick={() => void handleCopy('land_url', landingRefUrl)}
                        className="shrink-0 px-3.5 py-2.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 text-xs font-bold"
                      >
                        {copiedTarget === 'land_url' ? '✓ Disalin' : 'Salin'}
                      </button>
                    </div>
                  </div>
                </div>
              </div>

              {/* 4 KPI Cards (page-layout-ux compliant: xl:grid-cols-4 + min-w-0 overflow-hidden tabular-nums truncate) */}
              <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
                <div className="bg-white border border-slate-200/90 rounded-xl p-5 shadow-2xs min-w-0 overflow-hidden">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
                      Saldo Dompet (Siap Tarik)
                    </span>
                    <span className="text-base">💳</span>
                  </div>
                  <div
                    title={formatIDR(summary.walletBalance)}
                    className={`mt-2 text-xl 2xl:text-2xl font-black tabular-nums truncate ${
                      summary.walletBalance < 0 ? 'text-rose-600' : 'text-emerald-700'
                    }`}
                  >
                    {formatIDR(summary.walletBalance)}
                  </div>
                  <div className="mt-1.5 text-[11px] text-slate-500 truncate">
                    Min. penarikan {formatIDR(summary.effectiveMinPayout)}
                  </div>
                </div>

                <div className="bg-white border border-slate-200/90 rounded-xl p-5 shadow-2xs min-w-0 overflow-hidden">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
                      Saldo Tertahan (Holding)
                    </span>
                    <span className="text-base">⏳</span>
                  </div>
                  <div
                    title={formatIDR(summary.pendingHoldingBalance)}
                    className="mt-2 text-xl 2xl:text-2xl font-black tabular-nums truncate text-amber-700"
                  >
                    {formatIDR(summary.pendingHoldingBalance)}
                  </div>
                  <div className="mt-1.5 text-[11px] text-slate-500 truncate">
                    Otomatis masuk dompet saat matang
                  </div>
                </div>

                <div className="bg-white border border-slate-200/90 rounded-xl p-5 shadow-2xs min-w-0 overflow-hidden">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
                      Total Dicairkan
                    </span>
                    <span className="text-base">🏦</span>
                  </div>
                  <div
                    title={formatIDR(summary.totalPaidOut)}
                    className="mt-2 text-xl 2xl:text-2xl font-black tabular-nums truncate text-slate-900"
                  >
                    {formatIDR(summary.totalPaidOut)}
                  </div>
                  <div className="mt-1.5 text-[11px] text-slate-500 truncate">
                    Sedang diproses: {formatIDR(summary.requestedPayoutBalance)}
                  </div>
                </div>

                <div className="bg-white border border-slate-200/90 rounded-xl p-5 shadow-2xs min-w-0 overflow-hidden">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
                      Klien Referral
                    </span>
                    <span className="text-base">👥</span>
                  </div>
                  <div className="mt-2 text-xl 2xl:text-2xl font-black tabular-nums truncate text-blue-700">
                    {summary.activePaidReferrals}{' '}
                    <span className="text-sm font-bold text-slate-400">/ {summary.totalReferrals}</span>
                  </div>
                  <div className="mt-1.5 text-[11px] text-slate-500 truncate">
                    Berbayar aktif dari total pendaftar
                  </div>
                </div>
              </div>

              {/* Active Commission Scheme Card (Zoho Tier Card) */}
              <div className="bg-white border border-slate-200/90 rounded-xl shadow-2xs overflow-hidden">
                <div className="px-5 py-4 border-b border-slate-100 flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h2 className="text-sm font-extrabold text-slate-900">Skema Komisi Aktif Anda</h2>
                    <p className="text-xs text-slate-500 mt-0.5">
                      {scheme?.description || 'Komisi dihitung otomatis setiap kali klien referral melakukan pembayaran langganan.'}
                    </p>
                  </div>
                  <span className="px-3 py-1 rounded-full bg-blue-50 border border-blue-200 text-blue-700 text-xs font-extrabold">
                    {activeSchemeSummary.badge}
                  </span>
                </div>
                <div className="p-5 grid grid-cols-1 md:grid-cols-3 gap-4">
                  <div className="p-4 rounded-xl bg-blue-50/60 border border-blue-100">
                    <div className="text-[11px] font-bold uppercase tracking-wider text-blue-600">Tarif Komisi</div>
                    <div className="text-lg font-black text-slate-900 mt-1">{activeSchemeSummary.headline}</div>
                    {scheme?.first_payment_value !== null && scheme?.first_payment_value !== undefined && (
                      <div className="text-xs font-semibold text-blue-700 mt-1">
                        Pembayaran ke-1:{' '}
                        {scheme.first_payment_type === 'fixed'
                          ? formatIDR(Number(scheme.first_payment_value))
                          : `${Number(scheme.first_payment_value)}%`}
                      </div>
                    )}
                  </div>
                  <div className="p-4 rounded-xl bg-slate-50 border border-slate-200/70">
                    <div className="text-[11px] font-bold uppercase tracking-wider text-slate-500">Durasi Komisi</div>
                    <div className="text-lg font-black text-slate-900 mt-1">{activeSchemeSummary.duration}</div>
                    <div className="text-xs text-slate-500 mt-1">
                      Masa holding: {scheme?.holding_days ?? 0} hari
                    </div>
                  </div>
                  <div className="p-4 rounded-xl bg-slate-50 border border-slate-200/70">
                    <div className="text-[11px] font-bold uppercase tracking-wider text-slate-500">Rekening Pencairan</div>
                    <div className="text-sm font-extrabold text-slate-900 mt-1 truncate">
                      {hasBankDetails
                        ? `${partner?.bank_name} • ${partner?.bank_account_number}`
                        : 'Belum dilengkapi'}
                    </div>
                    <button
                      type="button"
                      onClick={() => setSection('settings')}
                      className="text-xs font-bold text-blue-600 hover:underline mt-1"
                    >
                      {hasBankDetails ? 'Ubah rekening →' : 'Lengkapi rekening sekarang →'}
                    </button>
                  </div>
                </div>

                {scheme?.commission_type === 'tiered' && tiers.length > 0 && (
                  <div className="px-5 pb-5">
                    <div className="text-[11px] font-bold uppercase tracking-wider text-slate-500 mb-2">
                      Tingkatan Tier (Klien Berbayar Aktif Anda: {summary.activePaidReferrals})
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                      {tiers.map((tier, idx) => {
                        const reached = summary.activePaidReferrals >= Number(tier.min_active_referrals)
                        return (
                          <div
                            key={idx}
                            className={`p-3 rounded-lg border text-xs ${
                              reached
                                ? 'bg-emerald-50/70 border-emerald-300 text-emerald-900'
                                : 'bg-slate-50 border-slate-200 text-slate-600'
                            }`}
                          >
                            <div className="flex items-center justify-between font-extrabold">
                              <span>{tier.label || `Tier ${idx + 1}`}</span>
                              <span>{tier.rate}%</span>
                            </div>
                            <div className="mt-1 text-[11px] opacity-80">
                              Mulai {tier.min_active_referrals} klien berbayar {reached ? '• ✓ Tercapai' : ''}
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  </div>
                )}
              </div>

              {/* 2-Column Recent Activity: Wallet Ledger & Referrals */}
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
                <div className="lg:col-span-7 min-w-0 bg-white border border-slate-200/90 rounded-xl shadow-2xs overflow-hidden">
                  <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between gap-2">
                    <h3 className="text-sm font-extrabold text-slate-900">Mutasi Dompet Terbaru</h3>
                    <button
                      type="button"
                      onClick={() => setSection('wallet')}
                      className="text-xs font-bold text-blue-600 hover:underline"
                    >
                      Lihat Semua →
                    </button>
                  </div>
                  {(data?.walletLedger || []).length === 0 ? (
                    <div className="p-8 text-center text-xs text-slate-500">
                      Belum ada mutasi dompet. Bagikan tautan referral Anda untuk mulai mendapatkan komisi.
                    </div>
                  ) : (
                    <div className="divide-y divide-slate-100">
                      {(data?.walletLedger || []).slice(0, 6).map((w) => {
                        const meta = WALLET_TYPE_META[w.entry_type] || {
                          label: w.entry_type,
                          cls: 'bg-slate-100 text-slate-700 border-slate-200',
                        }
                        return (
                          <div key={w.id} className="px-5 py-3.5 flex items-center justify-between gap-3">
                            <div className="min-w-0 flex-1">
                              <div className="flex items-center gap-2">
                                <span className={`px-2 py-0.5 rounded-md border text-[10px] font-bold ${meta.cls}`}>
                                  {meta.label}
                                </span>
                                <span className="text-[11px] text-slate-400">
                                  {formatDateID(w.created_at, true)}
                                </span>
                              </div>
                              <p className="text-xs font-semibold text-slate-800 mt-1 truncate">
                                {w.description}
                              </p>
                            </div>
                            <div className="text-right shrink-0">
                              <div
                                className={`text-xs font-black tabular-nums ${
                                  w.amount >= 0 ? 'text-emerald-700' : 'text-rose-600'
                                }`}
                              >
                                {formatSignedIDR(w.amount)}
                              </div>
                              <div className="text-[10px] text-slate-400 tabular-nums mt-0.5">
                                Saldo: {formatIDR(w.balance_after)}
                              </div>
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  )}
                </div>

                <div className="lg:col-span-5 min-w-0 bg-white border border-slate-200/90 rounded-xl shadow-2xs overflow-hidden">
                  <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between gap-2">
                    <h3 className="text-sm font-extrabold text-slate-900">Klien Referral Terbaru</h3>
                    <button
                      type="button"
                      onClick={() => setSection('referrals')}
                      className="text-xs font-bold text-blue-600 hover:underline"
                    >
                      Lihat Semua →
                    </button>
                  </div>
                  {(data?.referrals || []).length === 0 ? (
                    <div className="p-8 text-center text-xs text-slate-500">
                      Belum ada klien yang mendaftar melalui tautan referral Anda.
                    </div>
                  ) : (
                    <div className="divide-y divide-slate-100">
                      {(data?.referrals || []).slice(0, 6).map((r) => {
                        const badge = SUB_STATUS_BADGE[r.subscriptionStatus] || SUB_STATUS_BADGE.no_business
                        return (
                          <div key={r.id} className="px-5 py-3.5 flex items-center justify-between gap-3">
                            <div className="min-w-0 flex-1">
                              <div className="text-xs font-bold text-slate-900 truncate">{r.referredName}</div>
                              <div className="text-[11px] text-slate-500 truncate">{r.referredEmailMasked}</div>
                            </div>
                            <div className="text-right shrink-0 space-y-1">
                              <span className={`inline-block px-2 py-0.5 rounded-md border text-[10px] font-bold ${badge.cls}`}>
                                {badge.label}
                              </span>
                              <div className="text-[11px] font-bold text-emerald-700 tabular-nums">
                                {formatIDR(r.totalCommissionEarned)}
                              </div>
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* ── SECTION: REFERRALS ──────────────────────────────────────── */}
          {section === 'referrals' && (
            <div className="bg-white border border-slate-200/90 rounded-xl shadow-2xs overflow-hidden">
              <div className="px-5 py-4 border-b border-slate-100 flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="text-sm font-extrabold text-slate-900">
                    Daftar Klien Referral ({filteredReferrals.length})
                  </h2>
                  <p className="text-xs text-slate-500 mt-0.5">
                    Demi privasi tenant, email klien disamarkan dan hanya status langganan yang ditampilkan.
                  </p>
                </div>
                <input
                  type="search"
                  value={referralSearch}
                  onChange={(e) => setReferralSearch(e.target.value)}
                  placeholder="Cari nama atau paket..."
                  className="px-3.5 py-2 rounded-lg border border-slate-200 bg-slate-50 text-xs w-full sm:w-64 outline-none focus:bg-white focus:border-blue-600"
                />
              </div>
              <div className="overflow-x-auto">
                <table className="w-full min-w-[680px] text-left">
                  <thead>
                    <tr className="bg-slate-50 border-b border-slate-200 text-[11px] font-bold uppercase tracking-wider text-slate-500">
                      <th className="py-3.5 px-5">Klien</th>
                      <th className="py-3.5 px-4">Tanggal Daftar</th>
                      <th className="py-3.5 px-4">Paket & Status</th>
                      <th className="py-3.5 px-4">Konversi Pertama</th>
                      <th className="py-3.5 px-5 text-right">Total Komisi Anda</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 text-xs">
                    {filteredReferrals.length === 0 ? (
                      <tr>
                        <td colSpan={5} className="py-10 text-center text-slate-500">
                          Belum ada data klien referral.
                        </td>
                      </tr>
                    ) : (
                      filteredReferrals.map((r) => {
                        const badge = SUB_STATUS_BADGE[r.subscriptionStatus] || SUB_STATUS_BADGE.no_business
                        return (
                          <tr key={r.id} className="hover:bg-slate-50/70">
                            <td className="py-3.5 px-5">
                              <div className="font-bold text-slate-900">{r.referredName}</div>
                              <div className="text-[11px] text-slate-500 mt-0.5">{r.referredEmailMasked}</div>
                            </td>
                            <td className="py-3.5 px-4 text-slate-600">{formatDateID(r.registeredAt)}</td>
                            <td className="py-3.5 px-4">
                              <div className="font-semibold text-slate-800">{r.planName}</div>
                              <span className={`inline-block mt-1 px-2 py-0.5 rounded-md border text-[10px] font-bold ${badge.cls}`}>
                                {badge.label}
                              </span>
                            </td>
                            <td className="py-3.5 px-4 text-slate-600">
                              {r.firstPaidAt ? formatDateID(r.firstPaidAt) : 'Belum bayar'}
                            </td>
                            <td className="py-3.5 px-5 text-right font-extrabold text-emerald-700 tabular-nums">
                              {formatIDR(r.totalCommissionEarned)}
                            </td>
                          </tr>
                        )
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* ── SECTION: COMMISSIONS ────────────────────────────────────── */}
          {section === 'commissions' && (
            <div className="bg-white border border-slate-200/90 rounded-xl shadow-2xs overflow-hidden">
              <div className="px-5 py-4 border-b border-slate-100">
                <h2 className="text-sm font-extrabold text-slate-900">
                  Riwayat Komisi per Pembayaran ({(data?.commissions || []).length})
                </h2>
                <p className="text-xs text-slate-500 mt-0.5">
                  Setiap pembayaran langganan lunas dari klien referral otomatis dihitung dengan snapshot tarif permanen.
                </p>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full min-w-[760px] text-left">
                  <thead>
                    <tr className="bg-slate-50 border-b border-slate-200 text-[11px] font-bold uppercase tracking-wider text-slate-500">
                      <th className="py-3.5 px-5">Tanggal</th>
                      <th className="py-3.5 px-4">Klien</th>
                      <th className="py-3.5 px-4">Skema & Tarif</th>
                      <th className="py-3.5 px-4 text-right">Pembayaran</th>
                      <th className="py-3.5 px-4 text-right">Komisi</th>
                      <th className="py-3.5 px-5">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 text-xs">
                    {(data?.commissions || []).length === 0 ? (
                      <tr>
                        <td colSpan={6} className="py-10 text-center text-slate-500">
                          Belum ada komisi yang tercatat.
                        </td>
                      </tr>
                    ) : (
                      (data?.commissions || []).map((c) => (
                        <tr key={c.id} className="hover:bg-slate-50/70">
                          <td className="py-3.5 px-5 text-slate-600 whitespace-nowrap">
                            {formatDateID(c.createdAt, true)}
                          </td>
                          <td className="py-3.5 px-4">
                            <div className="font-bold text-slate-900">{c.referredName}</div>
                            <div className="text-[11px] text-slate-500">{c.referredEmailMasked}</div>
                          </td>
                          <td className="py-3.5 px-4">
                            <div className="font-semibold text-slate-800">{c.schemeName}</div>
                            <div className="text-[11px] text-slate-500 mt-0.5">
                              {c.rateType === 'fixed' ? formatIDR(c.rateValue) : `${c.rateValue}%`}
                            </div>
                          </td>
                          <td className="py-3.5 px-4 text-right tabular-nums text-slate-700">
                            {formatIDR(c.paymentAmount)}
                          </td>
                          <td className="py-3.5 px-4 text-right font-extrabold tabular-nums text-emerald-700">
                            {formatIDR(c.commissionAmount)}
                          </td>
                          <td className="py-3.5 px-5">
                            {c.status === 'credited' ? (
                              <span className="px-2.5 py-0.5 rounded-md bg-emerald-50 border border-emerald-200 text-emerald-700 text-[10px] font-bold">
                                ✓ Masuk Dompet
                              </span>
                            ) : c.status === 'pending' ? (
                              <div>
                                <span className="px-2.5 py-0.5 rounded-md bg-amber-50 border border-amber-200 text-amber-800 text-[10px] font-bold">
                                  ⏳ Holding
                                </span>
                                <div className="text-[10px] text-slate-400 mt-1">
                                  Cair: {formatDateID(c.availableAt)}
                                </div>
                              </div>
                            ) : (
                              <div>
                                <span className="px-2.5 py-0.5 rounded-md bg-rose-50 border border-rose-200 text-rose-700 text-[10px] font-bold">
                                  ✕ Dibatalkan
                                </span>
                                {c.voidReason && (
                                  <div className="text-[10px] text-slate-400 mt-1 max-w-[180px] truncate" title={c.voidReason}>
                                    {c.voidReason}
                                  </div>
                                )}
                              </div>
                            )}
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* ── SECTION: WALLET LEDGER (APPEND-ONLY) ────────────────────── */}
          {section === 'wallet' && (
            <div className="space-y-4">
              <div className="bg-white border border-slate-200/90 rounded-xl shadow-2xs overflow-hidden">
                <div className="px-5 py-4 border-b border-slate-100 flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <h2 className="text-sm font-extrabold text-slate-900">
                      Buku Mutasi Dompet (Append-Only Wallet Ledger)
                    </h2>
                    <p className="text-xs text-slate-500 mt-0.5">
                      Catatan transaksi abadi dengan saldo berjalan (running balance) untuk transparansi penuh.
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <select
                      value={walletTypeFilter}
                      onChange={(e) => setWalletTypeFilter(e.target.value)}
                      className="px-3 py-2 rounded-lg border border-slate-200 bg-slate-50 text-xs font-semibold text-slate-700 outline-none focus:bg-white focus:border-blue-600"
                    >
                      <option value="all">Semua Tipe Mutasi</option>
                      <option value="commission_earned">Komisi Masuk (+)</option>
                      <option value="payout_hold">Penarikan Saldo (−)</option>
                      <option value="payout_release">Saldo Dikembalikan (+)</option>
                      <option value="clawback">Clawback / Refund (−)</option>
                      <option value="bonus">Bonus Partner (+)</option>
                      <option value="adjustment">Penyesuaian</option>
                    </select>
                  </div>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[740px] text-left">
                    <thead>
                      <tr className="bg-slate-50 border-b border-slate-200 text-[11px] font-bold uppercase tracking-wider text-slate-500">
                        <th className="py-3.5 px-5">Waktu</th>
                        <th className="py-3.5 px-4">Tipe Mutasi</th>
                        <th className="py-3.5 px-4">Keterangan</th>
                        <th className="py-3.5 px-4 text-right">Nominal</th>
                        <th className="py-3.5 px-5 text-right">Saldo Akhir</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 text-xs">
                      {filteredLedger.length === 0 ? (
                        <tr>
                          <td colSpan={5} className="py-10 text-center text-slate-500">
                            Belum ada mutasi pada filter ini.
                          </td>
                        </tr>
                      ) : (
                        filteredLedger.map((w) => {
                          const meta = WALLET_TYPE_META[w.entry_type] || {
                            label: w.entry_type,
                            cls: 'bg-slate-100 text-slate-700 border-slate-200',
                          }
                          return (
                            <tr key={w.id} className="hover:bg-slate-50/70">
                              <td className="py-3.5 px-5 text-slate-600 whitespace-nowrap">
                                {formatDateID(w.created_at, true)}
                              </td>
                              <td className="py-3.5 px-4 whitespace-nowrap">
                                <span className={`px-2.5 py-0.5 rounded-md border text-[10px] font-bold ${meta.cls}`}>
                                  {meta.label}
                                </span>
                              </td>
                              <td className="py-3.5 px-4 text-slate-800 font-medium">{w.description}</td>
                              <td
                                className={`py-3.5 px-4 text-right font-extrabold tabular-nums whitespace-nowrap ${
                                  w.amount >= 0 ? 'text-emerald-700' : 'text-rose-600'
                                }`}
                              >
                                {formatSignedIDR(w.amount)}
                              </td>
                              <td className="py-3.5 px-5 text-right font-bold tabular-nums text-slate-900 whitespace-nowrap">
                                {formatIDR(w.balance_after)}
                              </td>
                            </tr>
                          )
                        })
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}

          {/* ── SECTION: PAYOUTS ────────────────────────────────────────── */}
          {section === 'payouts' && (
            <div className="space-y-5">
              <div className="bg-white border border-slate-200/90 rounded-xl p-5 shadow-2xs flex flex-wrap items-center justify-between gap-4">
                <div>
                  <div className="text-xs font-bold uppercase tracking-wider text-slate-500">
                    Saldo Dompet Siap Tarik
                  </div>
                  <div className="text-2xl font-black text-emerald-700 tabular-nums mt-1">
                    {formatIDR(summary.walletBalance)}
                  </div>
                  <div className="text-xs text-slate-500 mt-1">
                    Minimal penarikan {formatIDR(summary.effectiveMinPayout)} •{' '}
                    {hasBankDetails
                      ? `Rekening tujuan: ${partner?.bank_name} ${partner?.bank_account_number} a.n. ${partner?.bank_account_holder}`
                      : 'Rekening bank belum dilengkapi'}
                  </div>
                </div>
                <div className="flex items-center gap-2.5">
                  {!hasBankDetails && (
                    <button
                      type="button"
                      onClick={() => setSection('settings')}
                      className="px-4 py-2.5 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-xs font-bold text-slate-700"
                    >
                      Lengkapi Rekening
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={partner?.status !== 'active' || summary.walletBalance < summary.effectiveMinPayout}
                    onClick={() => setIsWithdrawOpen(true)}
                    className="px-5 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold shadow-sm disabled:opacity-45 disabled:cursor-not-allowed"
                  >
                    🏦 Ajukan Penarikan Saldo
                  </button>
                </div>
              </div>

              <div className="bg-white border border-slate-200/90 rounded-xl shadow-2xs overflow-hidden">
                <div className="px-5 py-4 border-b border-slate-100">
                  <h2 className="text-sm font-extrabold text-slate-900">
                    Riwayat Permintaan Penarikan ({(data?.payouts || []).length})
                  </h2>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[720px] text-left">
                    <thead>
                      <tr className="bg-slate-50 border-b border-slate-200 text-[11px] font-bold uppercase tracking-wider text-slate-500">
                        <th className="py-3.5 px-5">Tanggal Ajuan</th>
                        <th className="py-3.5 px-4">Rekening Tujuan</th>
                        <th className="py-3.5 px-4 text-right">Nominal</th>
                        <th className="py-3.5 px-4">Status</th>
                        <th className="py-3.5 px-5">Ref Transfer / Catatan</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 text-xs">
                      {(data?.payouts || []).length === 0 ? (
                        <tr>
                          <td colSpan={5} className="py-10 text-center text-slate-500">
                            Belum ada riwayat penarikan saldo.
                          </td>
                        </tr>
                      ) : (
                        (data?.payouts || []).map((p) => (
                          <tr key={p.id} className="hover:bg-slate-50/70">
                            <td className="py-3.5 px-5 text-slate-600 whitespace-nowrap">
                              {formatDateID(p.requested_at, true)}
                            </td>
                            <td className="py-3.5 px-4">
                              <div className="font-bold text-slate-900">
                                {p.bank_name_snapshot} • {p.bank_account_number_snapshot}
                              </div>
                              <div className="text-[11px] text-slate-500 mt-0.5">
                                a.n. {p.bank_account_holder_snapshot}
                              </div>
                            </td>
                            <td className="py-3.5 px-4 text-right font-extrabold tabular-nums text-slate-900">
                              {formatIDR(p.amount)}
                            </td>
                            <td className="py-3.5 px-4">
                              {p.status === 'paid' ? (
                                <span className="px-2.5 py-0.5 rounded-md bg-emerald-50 border border-emerald-200 text-emerald-700 text-[10px] font-bold">
                                  ✓ Sudah Ditransfer
                                </span>
                              ) : p.status === 'requested' ? (
                                <span className="px-2.5 py-0.5 rounded-md bg-amber-50 border border-amber-200 text-amber-800 text-[10px] font-bold">
                                  ⏳ Menunggu Transfer
                                </span>
                              ) : (
                                <span className="px-2.5 py-0.5 rounded-md bg-rose-50 border border-rose-200 text-rose-700 text-[10px] font-bold">
                                  ✕ Ditolak (Saldo Kembali)
                                </span>
                              )}
                            </td>
                            <td className="py-3.5 px-5 text-slate-600">
                              {p.transfer_reference && (
                                <div className="font-mono text-[11px] font-bold text-slate-800">
                                  Ref: {p.transfer_reference}
                                </div>
                              )}
                              {p.admin_notes && <div className="text-[11px] text-slate-500 mt-0.5">{p.admin_notes}</div>}
                              {!p.transfer_reference && !p.admin_notes && (p.partner_notes || '-')}
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}

          {/* ── SECTION: SETTINGS & BANK ────────────────────────────────── */}
          {section === 'settings' && (
            <form onSubmit={handleSaveSettings} className="max-w-2xl space-y-5">
              <div className="bg-white border border-slate-200/90 rounded-xl shadow-2xs overflow-hidden">
                <div className="px-5 py-4 border-b border-slate-100">
                  <h2 className="text-sm font-extrabold text-slate-900">Kode Referral Custom</h2>
                  <p className="text-xs text-slate-500 mt-0.5">
                    Gunakan 4–20 karakter huruf, angka, `-`, atau `_`. Kode lama tidak lagi aktif jika Anda menggantinya.
                  </p>
                </div>
                <div className="p-5 space-y-3">
                  <div>
                    <label className="block text-xs font-bold text-slate-700 mb-1.5">Kode Referral</label>
                    <input
                      type="text"
                      value={customCode}
                      onChange={(e) => setCustomCode(e.target.value.toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 20))}
                      placeholder="CONTOH: RINA2026"
                      className="w-full px-3.5 py-2.5 rounded-xl bg-slate-50 border border-slate-200 text-sm font-mono font-bold text-slate-900 focus:bg-white focus:border-blue-600 outline-none"
                    />
                    {customCode && (
                      <div className="text-[11px] text-slate-500 mt-1.5 font-mono truncate">
                        Preview: {siteOrigin}/register?ref={customCode}
                      </div>
                    )}
                  </div>
                </div>
              </div>

              <div className="bg-white border border-slate-200/90 rounded-xl shadow-2xs overflow-hidden">
                <div className="px-5 py-4 border-b border-slate-100">
                  <h2 className="text-sm font-extrabold text-slate-900">Informasi Rekening Pencairan</h2>
                  <p className="text-xs text-slate-500 mt-0.5">
                    Wajib diisi sebelum mengajukan penarikan saldo dari dompet partner Anda.
                  </p>
                </div>
                <div className="p-5 grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label className="block text-xs font-bold text-slate-700 mb-1.5">Nama Bank / E-Wallet</label>
                    <input
                      type="text"
                      value={bankName}
                      onChange={(e) => setBankName(e.target.value)}
                      placeholder="Contoh: BCA / Mandiri / BRI / GoPay"
                      className="w-full px-3.5 py-2.5 rounded-xl bg-slate-50 border border-slate-200 text-sm font-medium text-slate-900 focus:bg-white focus:border-blue-600 outline-none"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-bold text-slate-700 mb-1.5">Nomor Rekening</label>
                    <input
                      type="text"
                      value={bankNumber}
                      onChange={(e) => setBankNumber(e.target.value)}
                      placeholder="Contoh: 1234567890"
                      className="w-full px-3.5 py-2.5 rounded-xl bg-slate-50 border border-slate-200 text-sm font-mono font-medium text-slate-900 focus:bg-white focus:border-blue-600 outline-none"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-bold text-slate-700 mb-1.5">Nama Pemilik Rekening</label>
                    <input
                      type="text"
                      value={bankHolder}
                      onChange={(e) => setBankHolder(e.target.value)}
                      placeholder="Sesuai buku tabungan"
                      className="w-full px-3.5 py-2.5 rounded-xl bg-slate-50 border border-slate-200 text-sm font-medium text-slate-900 focus:bg-white focus:border-blue-600 outline-none"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-bold text-slate-700 mb-1.5">No. WhatsApp (Opsional)</label>
                    <input
                      type="text"
                      value={phone}
                      onChange={(e) => setPhone(e.target.value)}
                      placeholder="0812xxxxxxxx"
                      className="w-full px-3.5 py-2.5 rounded-xl bg-slate-50 border border-slate-200 text-sm font-medium text-slate-900 focus:bg-white focus:border-blue-600 outline-none"
                    />
                  </div>
                </div>
              </div>

              {settingsFeedback && (
                <div
                  className={`p-3.5 rounded-xl border text-xs font-semibold ${
                    settingsFeedback.type === 'ok'
                      ? 'bg-emerald-50 border-emerald-200 text-emerald-700'
                      : 'bg-rose-50 border-rose-200 text-rose-700'
                  }`}
                >
                  {settingsFeedback.type === 'ok' ? '✓ ' : '⚠️ '}
                  {settingsFeedback.text}
                </div>
              )}

              <button
                type="submit"
                disabled={savingSettings}
                className="px-6 py-3 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-sm font-bold shadow-sm disabled:opacity-50"
              >
                {savingSettings ? 'Menyimpan...' : 'Simpan Pengaturan Partner'}
              </button>
            </form>
          )}
        </main>
      </div>

      {/* ── WITHDRAW MODAL (FULL / PARTIAL WALLET WITHDRAWAL) ────────────── */}
      <FullScreenModal
        isOpen={isWithdrawOpen}
        onClose={() => setIsWithdrawOpen(false)}
        title="Tarik Saldo Dompet Partner"
        description="Anda dapat menarik seluruh saldo atau sebagian sesuai kebutuhan (diproses atomik)."
        desktopSize="sm"
        footer={
          <div className="flex items-center justify-end gap-2.5 w-full">
            <button
              type="button"
              onClick={() => setIsWithdrawOpen(false)}
              className="px-4 py-2.5 rounded-xl border border-slate-200 bg-white text-xs font-bold text-slate-700"
            >
              Batal
            </button>
            <button
              type="submit"
              form="partner-withdraw-form"
              disabled={withdrawSubmitting || !hasBankDetails}
              className="px-5 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold disabled:opacity-50"
            >
              {withdrawSubmitting ? 'Memproses...' : 'Ajukan Penarikan'}
            </button>
          </div>
        }
      >
        <form id="partner-withdraw-form" onSubmit={handleWithdrawSubmit} className="space-y-4">
          <div className="p-4 rounded-xl bg-emerald-50/70 border border-emerald-200 flex items-center justify-between">
            <span className="text-xs font-bold text-emerald-800">Saldo Siap Tarik</span>
            <span className="text-lg font-black text-emerald-700 tabular-nums">
              {formatIDR(summary.walletBalance)}
            </span>
          </div>

          {!hasBankDetails ? (
            <div className="p-4 rounded-xl bg-amber-50 border border-amber-200 text-amber-900 text-xs space-y-2">
              <div className="font-bold">⚠️ Rekening Bank Belum Diisi</div>
              <p>Silakan lengkapi nama bank, nomor rekening, dan atas nama terlebih dahulu.</p>
              <button
                type="button"
                onClick={() => {
                  setIsWithdrawOpen(false)
                  setSection('settings')
                }}
                className="px-3 py-1.5 rounded-lg bg-amber-600 text-white font-bold text-xs"
              >
                Buka Pengaturan Rekening →
              </button>
            </div>
          ) : (
            <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200 text-xs">
              <div className="text-[11px] font-bold text-slate-500 uppercase">Transfer ke Rekening</div>
              <div className="font-extrabold text-slate-900 mt-1">
                {partner?.bank_name} • {partner?.bank_account_number}
              </div>
              <div className="text-slate-600">a.n. {partner?.bank_account_holder}</div>
            </div>
          )}

          <div>
            <label className="block text-xs font-bold text-slate-700 mb-1.5">
              Nominal Penarikan (IDR)
            </label>
            <input
              type="number"
              min={summary.effectiveMinPayout}
              max={Math.max(0, summary.walletBalance)}
              step={1000}
              required
              disabled={!hasBankDetails || withdrawSubmitting}
              value={withdrawAmount}
              onChange={(e) => setWithdrawAmount(e.target.value)}
              placeholder={`Minimal ${summary.effectiveMinPayout}`}
              className="w-full px-3.5 py-2.5 rounded-xl bg-slate-50 border border-slate-200 text-sm font-bold tabular-nums text-slate-900 focus:bg-white focus:border-blue-600 outline-none"
            />
            <div className="flex flex-wrap gap-2 mt-2">
              <button
                type="button"
                onClick={() => setWithdrawAmount(String(summary.effectiveMinPayout))}
                className="px-2.5 py-1 rounded-md bg-slate-100 hover:bg-slate-200 text-[11px] font-bold text-slate-700"
              >
                Minimal ({formatIDR(summary.effectiveMinPayout)})
              </button>
              {Math.floor(summary.walletBalance / 2) >= summary.effectiveMinPayout && (
                <button
                  type="button"
                  onClick={() => setWithdrawAmount(String(Math.floor(summary.walletBalance / 2)))}
                  className="px-2.5 py-1 rounded-md bg-slate-100 hover:bg-slate-200 text-[11px] font-bold text-slate-700"
                >
                  50%
                </button>
              )}
              <button
                type="button"
                onClick={() => setWithdrawAmount(String(Math.max(0, summary.walletBalance)))}
                className="px-2.5 py-1 rounded-md bg-blue-50 hover:bg-blue-100 text-[11px] font-bold text-blue-700"
              >
                Tarik Semua
              </button>
            </div>
          </div>

          <div>
            <label className="block text-xs font-bold text-slate-700 mb-1.5">
              Catatan (Opsional)
            </label>
            <input
              type="text"
              disabled={!hasBankDetails || withdrawSubmitting}
              value={withdrawNotes}
              onChange={(e) => setWithdrawNotes(e.target.value)}
              placeholder="Contoh: Pencairan komisi bulan ini"
              className="w-full px-3.5 py-2.5 rounded-xl bg-slate-50 border border-slate-200 text-xs font-medium text-slate-900 focus:bg-white focus:border-blue-600 outline-none"
            />
          </div>

          {withdrawError && (
            <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs font-semibold">
              ⚠️ {withdrawError}
            </div>
          )}
        </form>
      </FullScreenModal>
    </div>
  )
}
