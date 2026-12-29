"use client"

import { useState, useEffect, useCallback, useMemo, useRef } from 'react'
import Link from 'next/link'
import { useUserContext } from '@/components/UserContext'
import type { EvaluatedSubscription } from '@/lib/subscriptionHelper'

interface ActivePlan {
  id: string
  code: string
  name: string
  description: string | null
  price_monthly: number
  default_trial_days: number
  grace_period_days: number
  badge_color: string
  is_active: boolean
}

interface BillingPayment {
  id: string
  plan_name_snapshot: string
  amount: number
  duration_days: number
  payment_source: string
  payment_method: string | null
  status: 'paid' | 'voided' | 'refunded'
  period_start: string | null
  period_end: string | null
  notes: string | null
  paid_at: string
}

interface BillingStatusResponse {
  evaluated: EvaluatedSubscription
  isAccountOwner: boolean
  isViewingOwnSubscription: boolean
  isSuperadmin: boolean
  activeBusinessName: string | null
  ownedBusinessCount?: number
  activePlans: ActivePlan[]
  payments: BillingPayment[]
  migrationPending?: boolean
}

const formatIDR = (val: number) =>
  new Intl.NumberFormat('id-ID', {
    style: 'currency',
    currency: 'IDR',
    maximumFractionDigits: 0,
  }).format(Math.round(val || 0))

const formatDateLong = (iso?: string | null) => {
  if (!iso) return '—'
  const d = new Date(iso)
  if (!Number.isFinite(d.getTime())) return '—'
  return d.toLocaleDateString('id-ID', { day: '2-digit', month: 'long', year: 'numeric' })
}

const STATUS_META: Record<string, { label: string; pill: string }> = {
  trial: { label: 'Masa Trial (30 Hari)', pill: 'bg-blue-100 text-blue-800 border-blue-200' },
  active: { label: 'Aktif Berbayar', pill: 'bg-emerald-100 text-emerald-800 border-emerald-200' },
  grace_period: { label: 'Masa Tenggang (7 Hari)', pill: 'bg-amber-100 text-amber-900 border-amber-300' },
  expired: { label: 'Masa Langganan Berakhir', pill: 'bg-red-100 text-red-800 border-red-200' },
  free: { label: 'Free (Aktif)', pill: 'bg-slate-200 text-slate-800 border-slate-300' },
  suspended: { label: 'Akun Ditangguhkan', pill: 'bg-rose-100 text-rose-800 border-rose-300' },
}

export default function BillingPaymentPage() {
  const {
    userProfile,
    activeBusiness,
    businesses,
    handleLogout,
    handleSwitchBusiness,
    refreshSubscription,
  } = useUserContext()

  const [data, setData] = useState<BillingStatusResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [refreshing, setRefreshing] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const [selectedPlanId, setSelectedPlanId] = useState<string>('')
  const [months, setMonths] = useState<number>(1)

  const userIdRef = useRef<string | null>(userProfile?.id || null)
  userIdRef.current = userProfile?.id || null

  const fetchBilling = useCallback(async (isManualRefresh = false) => {
    if (isManualRefresh) setRefreshing(true)
    else setLoading(true)
    setError(null)
    try {
      const qs = activeBusiness?.id
        ? `?details=1&business_id=${encodeURIComponent(activeBusiness.id)}`
        : '?details=1'
      const res = await fetch(`/api/billing/status${qs}`)
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json.error || 'Gagal memuat informasi langganan.')
      setData(json)

      const plans: ActivePlan[] = Array.isArray(json.activePlans) ? json.activePlans : []
      setSelectedPlanId((prev) => {
        if (prev && plans.some((p) => p.id === prev)) return prev
        if (json.evaluated?.planId && plans.some((p) => p.id === json.evaluated.planId)) {
          return json.evaluated.planId
        }
        return plans[0]?.id || ''
      })

      if (json.evaluated && typeof window !== 'undefined' && window.localStorage) {
        try {
          localStorage.setItem(
            'su_cached_subscription',
            JSON.stringify({
              userId: json.resolvedUserId || userIdRef.current || null,
              businessId: json.resolvedBusinessId || activeBusiness?.id || null,
              evaluated: json.evaluated,
            })
          )
        } catch {}
      }

      if (isManualRefresh || json.evaluated?.shouldRedirectToPayment === false) {
        void refreshSubscription()
      }
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : 'Gagal memuat informasi langganan.')
    } finally {
      setLoading(false)
      setRefreshing(false)
    }
  }, [activeBusiness?.id, refreshSubscription])

  useEffect(() => {
    fetchBilling(false)
  }, [fetchBilling])

  const evaluated = data?.evaluated
  const isLocked = Boolean(evaluated?.hasRecord && evaluated.shouldRedirectToPayment && !data?.isSuperadmin)
  const isGrace = Boolean(evaluated?.hasRecord && evaluated.isInGracePeriod)
  const isOwnerView = Boolean(data?.isViewingOwnSubscription)

  const selectedPlan = useMemo(() => {
    if (!data?.activePlans) return null
    return data.activePlans.find((p) => p.id === selectedPlanId) || data.activePlans[0] || null
  }, [data?.activePlans, selectedPlanId])

  const totalAmount = useMemo(() => {
    if (!selectedPlan) return 0
    return Math.round((Number(selectedPlan.price_monthly) || 0) * months)
  }, [selectedPlan, months])

  const [copiedEmail, setCopiedEmail] = useState(false)

  const billingEmail = (process.env.NEXT_PUBLIC_BILLING_EMAIL || 'alamandatoko@gmail.com').trim()

  const billingMailtoUrl = useMemo(() => {
    const planLabel = selectedPlan ? selectedPlan.name : (evaluated?.planName || 'Langganan')
    const subject = `Konfirmasi Pembayaran Langganan ShapeUp CRM - ${planLabel}`
    const body = [
      `Halo Tim Billing ShapeUp CRM,`,
      ``,
      `Saya ingin melakukan konfirmasi pembayaran / perpanjangan langganan:`,
      `- Akun: ${userProfile?.full_name || '-'} (${userProfile?.email || '-'})`,
      `- Paket dipilih: ${planLabel}`,
      `- Durasi: ${months} bulan (${months * 30} hari)`,
      `- Total: ${formatIDR(totalAmount)}`,
      activeBusiness?.name ? `- Bisnis: ${activeBusiness.name}` : null,
      ``,
      `Mohon informasi rekening / invoice untuk proses aktivasi. Terima kasih.`,
    ]
      .filter((line): line is string => line !== null)
      .join('\n')
    return `mailto:${billingEmail}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`
  }, [billingEmail, selectedPlan, evaluated?.planName, userProfile, months, totalAmount, activeBusiness?.name])

  const handleCopyEmail = () => {
    if (typeof navigator !== 'undefined' && navigator.clipboard) {
      navigator.clipboard.writeText(billingEmail).then(() => {
        setCopiedEmail(true)
        setTimeout(() => setCopiedEmail(false), 2500)
      }).catch(() => {})
    }
  }

  const statusMeta = STATUS_META[evaluated?.effectiveStatus || 'trial'] || STATUS_META.trial

  return (
    <div className="min-h-screen bg-[#F8FAFC] text-slate-900">
      {/* Top Bar */}
      <header className="sticky top-0 z-30 border-b border-slate-200 bg-white/95 backdrop-blur-sm">
        <div className="mx-auto flex max-w-5xl items-center justify-between gap-3 px-4 py-3.5 sm:px-6">
          <div className="flex items-center gap-3 min-w-0">
            <div className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-blue-600 to-amber-500 text-sm font-black text-white shadow-sm">
              S
            </div>
            <div className="min-w-0">
              <div className="text-sm font-black tracking-tight text-slate-900 leading-tight">
                ShapeUp CRM — Paket & Pembayaran
              </div>
              <div className="text-[11px] font-medium text-slate-500 truncate">
                {userProfile?.email || 'Memuat akun...'}
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {!isLocked && (
              <Link
                href="/onboarding"
                className="rounded-xl border border-slate-300 bg-white px-3.5 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50 transition"
              >
                ← Kembali ke CRM
              </Link>
            )}
            <button
              type="button"
              onClick={() => handleLogout()}
              className="rounded-xl border border-red-200 bg-red-50 px-3.5 py-2 text-xs font-bold text-red-700 hover:bg-red-100 transition cursor-pointer"
            >
              Keluar
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-5xl px-4 py-6 sm:px-6 sm:py-8 space-y-6">
        {error && (
          <div className="rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-xs font-bold text-red-800">
            ⚠️ {error}
          </div>
        )}

        {/* Expired Lockout Alert */}
        {!loading && isLocked && (
          <div className="rounded-2xl border-2 border-red-300 bg-red-50 p-5 sm:p-6 space-y-2 shadow-xs">
            <div className="inline-flex items-center gap-2 rounded-full bg-red-600 px-3 py-1 text-[11px] font-extrabold uppercase tracking-wider text-white">
              ⛔ Akses Terkunci — Menunggu Pembayaran
            </div>
            <h1 className="text-xl sm:text-2xl font-black text-red-950 tracking-tight">
              Masa Langganan & Masa Tenggang 7 Hari Telah Berakhir
            </h1>
            <p className="text-sm text-red-900/90 leading-relaxed">
              {isOwnerView
                ? 'Seluruh data bisnis, transaksi, pelanggan, dan laporan Anda tetap aman tersimpan. Silakan pilih paket dan selesaikan pembayaran di bawah untuk mengaktifkan kembali akses akun Anda.'
                : `Akses ke bisnis "${data?.activeBusinessName || activeBusiness?.name || 'ini'}" sedang ditangguhkan karena masa langganan akun Pemilik Bisnis telah berakhir. Silakan hubungi Pemilik Bisnis untuk memperpanjang langganan.`}
            </p>
          </div>
        )}

        {/* Grace Period Alert */}
        {!loading && isGrace && (
          <div className="rounded-2xl border-2 border-amber-300 bg-amber-50 p-5 sm:p-6 space-y-2 shadow-xs">
            <div className="inline-flex items-center gap-2 rounded-full bg-amber-500 px-3 py-1 text-[11px] font-extrabold uppercase tracking-wider text-slate-950">
              ⏳ Masa Tenggang ({evaluated?.gracePeriodDays ?? 7} Hari)
            </div>
            <h1 className="text-xl sm:text-2xl font-black text-amber-950 tracking-tight">
              Tersisa {evaluated?.graceDaysRemaining ?? 0} Hari Sebelum Akses Dialihkan ke Pembayaran
            </h1>
            <p className="text-sm text-amber-900 leading-relaxed">
              Masa {evaluated?.rawStatus === 'trial' ? 'trial' : 'langganan'} paket <b>{evaluated?.planName}</b> berakhir pada{' '}
              <b>{formatDateLong(evaluated?.endsAt)}</b>. Lakukan pembayaran sebelum{' '}
              <b>{formatDateLong(evaluated?.graceEndsAt)}</b> agar operasional tim Anda tidak terganggu.
            </p>
          </div>
        )}

        {/* Current Subscription Summary Card */}
        <section className="rounded-2xl border border-slate-200 bg-white p-5 sm:p-6 shadow-xs">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div className="space-y-1.5 min-w-0">
              <div className="text-[11px] font-extrabold uppercase tracking-wider text-slate-400">
                Status Paket Akun {isOwnerView ? 'Anda' : 'Bisnis Aktif'}
              </div>
              {loading ? (
                <div className="h-8 w-48 animate-pulse rounded-lg bg-slate-100" />
              ) : (
                <div className="flex flex-wrap items-center gap-2.5">
                  <span
                    className="inline-block size-3.5 rounded-full shrink-0"
                    style={{ backgroundColor: evaluated?.badgeColor || '#2563EB' }}
                  />
                  <h2 className="text-2xl font-black text-slate-900 tracking-tight">
                    {evaluated?.planName || 'Trial'}
                  </h2>
                  {evaluated?.isLegacyPlan && (
                    <span className="rounded-full bg-slate-200 px-2.5 py-0.5 text-[10px] font-extrabold uppercase text-slate-700">
                      Paket Legacy (Tetap Aktif)
                    </span>
                  )}
                  <span className={`rounded-full border px-3 py-0.5 text-xs font-extrabold ${statusMeta.pill}`}>
                    {statusMeta.label}
                  </span>
                </div>
              )}
              {!loading && evaluated && (
                <p className="text-xs text-slate-600 pt-1">
                  {evaluated.effectiveStatus === 'free' ? (
                    <>Akun ini berstatus <b>Free</b> tanpa tanggal kedaluwarsa.</>
                  ) : (
                    <>
                      Berlaku sampai: <b>{formatDateLong(evaluated.endsAt)}</b>
                      {evaluated.daysRemaining !== null && evaluated.daysRemaining > 0 && (
                        <> (sisa <b>{evaluated.daysRemaining} hari</b>)</>
                      )}
                      {evaluated.graceEndsAt && (
                        <> • Batas masa tenggang ({evaluated.gracePeriodDays}h): <b>{formatDateLong(evaluated.graceEndsAt)}</b></>
                      )}
                    </>
                  )}
                </p>
              )}
            </div>

            <button
              type="button"
              onClick={() => fetchBilling(true)}
              disabled={refreshing || loading}
              className="rounded-xl border border-slate-300 bg-slate-50 px-3.5 py-2 text-xs font-bold text-slate-800 hover:bg-slate-100 transition disabled:opacity-50 cursor-pointer"
            >
              {refreshing ? 'Memeriksa...' : '🔄 Cek Status Terbaru'}
            </button>
          </div>
        </section>

        {/* Staff View vs Owner Payment View */}
        {!loading && !isOwnerView ? (
          <section className="rounded-2xl border border-slate-200 bg-white p-6 space-y-4">
            <h3 className="text-base font-black text-slate-900">Langganan Dikelola oleh Pemilik Bisnis</h3>
            <p className="text-sm text-slate-600 leading-relaxed">
              Akun Anda terdaftar sebagai anggota tim / staf pada unit bisnis{' '}
              <b>{data?.activeBusinessName || activeBusiness?.name || 'ini'}</b>. Hanya Pemilik Bisnis (Owner) yang dapat melakukan upgrade atau pembayaran langganan.
            </p>
            {!isLocked && (
              <div className="pt-1">
                <Link
                  href="/onboarding"
                  className="inline-flex items-center gap-2 rounded-xl bg-slate-900 px-4 py-2.5 text-xs font-bold text-white hover:bg-slate-800 transition"
                >
                  ← Kembali ke Dashboard Bisnis
                </Link>
              </div>
            )}
            {businesses.length > 1 && (
              <div className="pt-2 space-y-2">
                <div className="text-xs font-bold text-slate-700">Atau pindah ke unit bisnis lain yang Anda ikuti:</div>
                <div className="flex flex-wrap gap-2">
                  {businesses
                    .filter((b) => b.id !== activeBusiness?.id)
                    .map((b) => (
                      <button
                        key={b.id}
                        type="button"
                        onClick={() => handleSwitchBusiness(b.id)}
                        className="rounded-xl border border-blue-200 bg-blue-50 px-4 py-2 text-xs font-bold text-blue-800 hover:bg-blue-100 cursor-pointer"
                      >
                        Buka {b.name} →
                      </button>
                    ))}
                </div>
              </div>
            )}
          </section>
        ) : (
          <>
            {/* Active Custom Plans Catalog */}
            <section className="space-y-3">
              <div>
                <h3 className="text-base font-black text-slate-900">Pilih Paket Langganan</h3>
                <p className="text-xs text-slate-500 mt-0.5">
                  Langganan terikat pada akun Owner Anda dan mencakup unit bisnis yang Anda miliki.
                </p>
              </div>

              {loading ? (
                <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                  {[1, 2, 3].map((n) => (
                    <div key={n} className="h-40 animate-pulse rounded-2xl bg-white border border-slate-200" />
                  ))}
                </div>
              ) : (data?.activePlans || []).length === 0 ? (
                <div className="rounded-2xl border border-slate-200 bg-white p-6 text-xs text-slate-500">
                  Belum ada paket aktif yang tersedia saat ini. Silakan hubungi tim ShapeUp CRM.
                </div>
              ) : (
                <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                  {(data?.activePlans || []).map((plan) => {
                    const isSelected = selectedPlan?.id === plan.id
                    const isCurrent = evaluated?.planId === plan.id
                    return (
                      <button
                        key={plan.id}
                        type="button"
                        onClick={() => setSelectedPlanId(plan.id)}
                        className={`rounded-2xl border-2 p-5 text-left transition flex flex-col justify-between gap-4 cursor-pointer bg-white ${
                          isSelected
                            ? 'border-blue-600 ring-4 ring-blue-600/10 shadow-sm'
                            : 'border-slate-200 hover:border-slate-300'
                        }`}
                      >
                        <div className="space-y-2">
                          <div className="flex items-center justify-between gap-2">
                            <span className="inline-flex items-center gap-2 font-black text-base text-slate-900">
                              <span
                                className="inline-block size-3 rounded-full shrink-0"
                                style={{ backgroundColor: plan.badge_color || '#2563EB' }}
                              />
                              <span>{plan.name}</span>
                            </span>
                            {isCurrent && (
                              <span className="rounded-full bg-blue-100 px-2 py-0.5 text-[10px] font-extrabold text-blue-800">
                                SAAT INI
                              </span>
                            )}
                          </div>
                          <div className="text-2xl font-black text-slate-900 tabular-nums">
                            {formatIDR(plan.price_monthly)}
                            <span className="text-xs font-semibold text-slate-500"> / bulan</span>
                          </div>
                          {plan.description && (
                            <p className="text-xs text-slate-600 leading-relaxed">{plan.description}</p>
                          )}
                        </div>

                        <div className="text-xs font-bold text-blue-700">
                          {isSelected ? '✓ Paket Dipilih' : 'Pilih Paket Ini'}
                        </div>
                      </button>
                    )
                  })}
                </div>
              )}
            </section>

            {/* Payment Checkout Box */}
            {selectedPlan && (
              <section className="rounded-2xl border border-slate-200 bg-white p-5 sm:p-6 shadow-xs space-y-5">
                <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 pb-4">
                  <div>
                    <h3 className="text-base font-black text-slate-900">Ringkasan Pembayaran</h3>
                    <p className="text-xs text-slate-500 mt-0.5">
                      Pilih durasi langganan lalu konfirmasi pembayaran agar paket langsung diaktifkan.
                    </p>
                  </div>

                  <div className="inline-flex items-center gap-1 rounded-xl border border-slate-200 bg-slate-50 p-1">
                    {[1, 3, 6, 12].map((m) => (
                      <button
                        key={m}
                        type="button"
                        onClick={() => setMonths(m)}
                        className={`rounded-lg px-3 py-1.5 text-xs font-bold transition cursor-pointer ${
                          months === m
                            ? 'bg-slate-900 text-white shadow-xs'
                            : 'text-slate-600 hover:text-slate-900'
                        }`}
                      >
                        {m} Bln
                      </button>
                    ))}
                  </div>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-2 gap-5 items-center">
                  <div className="space-y-2 text-xs">
                    <div className="flex items-center justify-between py-1 border-b border-slate-100">
                      <span className="text-slate-500 font-semibold">Paket</span>
                      <span className="font-extrabold text-slate-900">{selectedPlan.name}</span>
                    </div>
                    <div className="flex items-center justify-between py-1 border-b border-slate-100">
                      <span className="text-slate-500 font-semibold">Durasi Aktif</span>
                      <span className="font-extrabold text-slate-900">{months} Bulan ({months * 30} hari)</span>
                    </div>
                    <div className="flex items-center justify-between py-2">
                      <span className="text-slate-700 font-extrabold text-sm">Total Pembayaran</span>
                      <span className="text-xl font-black text-blue-700 tabular-nums">
                        {formatIDR(totalAmount)}
                      </span>
                    </div>
                  </div>

                  <div className="rounded-xl border border-blue-100 bg-blue-50/70 p-4 space-y-3">
                    <div className="text-xs font-bold text-blue-950">
                      Konfirmasi Pembayaran via Email
                    </div>
                    <p className="text-[11px] text-blue-900/90 leading-relaxed">
                      Kirim konfirmasi paket atau bukti pembayaran ke email billing kami di{' '}
                      <b className="font-extrabold text-blue-950">{billingEmail}</b>. Setelah dikonfirmasi tim kami, tekan{' '}
                      <b>&quot;Cek Status Terbaru&quot;</b> di atas.
                    </p>
                    <div className="flex flex-col sm:flex-row gap-2">
                      <a
                        href={billingMailtoUrl}
                        className="flex flex-1 items-center justify-center gap-2 rounded-xl bg-blue-600 px-4 py-3 text-xs font-extrabold text-white shadow-sm hover:bg-blue-700 transition"
                      >
                        <span>✉️ Kirim Email Konfirmasi ({selectedPlan.name})</span>
                      </a>
                      <button
                        type="button"
                        onClick={handleCopyEmail}
                        className="rounded-xl border border-blue-200 bg-white px-3.5 py-2.5 text-xs font-bold text-blue-800 hover:bg-blue-50 transition cursor-pointer shrink-0"
                      >
                        {copiedEmail ? '✓ Tersalin' : 'Salin Email'}
                      </button>
                    </div>
                  </div>
                </div>
              </section>
            )}

            {/* Payment History */}
            <section className="rounded-2xl border border-slate-200 bg-white overflow-hidden shadow-xs">
              <div className="px-5 py-4 border-b border-slate-100">
                <h3 className="text-sm font-black text-slate-900">Riwayat Pembayaran Langganan</h3>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-slate-100 bg-slate-50/80 text-[11px] font-extrabold uppercase tracking-wider text-slate-500">
                      <th className="py-3 px-5">Tanggal</th>
                      <th className="py-3 px-4">Paket</th>
                      <th className="py-3 px-4">Periode Aktif</th>
                      <th className="py-3 px-4 text-right">Nominal</th>
                      <th className="py-3 px-5">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {(data?.payments || []).length === 0 ? (
                      <tr>
                        <td colSpan={5} className="py-8 text-center text-slate-400 font-semibold">
                          Belum ada riwayat pembayaran.
                        </td>
                      </tr>
                    ) : (
                      (data?.payments || []).map((pay) => (
                        <tr key={pay.id}>
                          <td className="py-3 px-5 font-medium text-slate-700 whitespace-nowrap">
                            {formatDateLong(pay.paid_at)}
                          </td>
                          <td className="py-3 px-4 font-bold text-slate-900">
                            {pay.plan_name_snapshot}
                            {pay.payment_method && (
                              <span className="block text-[11px] font-normal text-slate-500">
                                {pay.payment_method} • {pay.duration_days} hari
                              </span>
                            )}
                          </td>
                          <td className="py-3 px-4 text-slate-600 whitespace-nowrap">
                            {formatDateLong(pay.period_start)} – {formatDateLong(pay.period_end)}
                          </td>
                          <td className="py-3 px-4 text-right font-extrabold text-slate-900 tabular-nums whitespace-nowrap">
                            {formatIDR(pay.amount)}
                          </td>
                          <td className="py-3 px-5">
                            <span
                              className={`inline-flex rounded-full border px-2.5 py-0.5 text-[11px] font-extrabold ${
                                pay.status === 'paid'
                                  ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
                                  : 'border-red-200 bg-red-50 text-red-700'
                              }`}
                            >
                              {pay.status === 'paid' ? 'Lunas' : pay.status === 'refunded' ? 'Refund' : 'Void'}
                            </span>
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </section>
          </>
        )}
      </main>
    </div>
  )
}
