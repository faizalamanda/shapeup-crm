"use client"

import { useState, useEffect, useCallback, useRef } from 'react'
import { useModalBackHandler } from '@/hooks/useModalBackHandler'
import type { EvaluatedSubscription, RawSubscriptionStatus } from '@/lib/subscriptionHelper'

interface PlanItem {
  id: string
  code: string
  name: string
  description: string | null
  price_monthly: number
  default_trial_days: number
  grace_period_days: number
  badge_color: string
  sort_order: number
  is_active: boolean
  is_default_for_new_user: boolean
  subscriberCounts?: {
    total: number
    active: number
    trial: number
    grace: number
  }
}

interface UserSubItem {
  userId: string
  name: string
  email: string
  businessCount: number
  businessNames: string[]
  isSuperadmin: boolean
  subscription: EvaluatedSubscription
}

interface PaymentItem {
  id: string
  user_id: string
  userName: string
  userEmail: string
  plan_id: string | null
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

const formatIDR = (val: number) =>
  new Intl.NumberFormat('id-ID', {
    style: 'currency',
    currency: 'IDR',
    maximumFractionDigits: 0,
  }).format(Math.round(val || 0))

const formatDateShort = (iso?: string | null) => {
  if (!iso) return '—'
  const d = new Date(iso)
  if (!Number.isFinite(d.getTime())) return '—'
  return d.toLocaleDateString('id-ID', { day: '2-digit', month: 'short', year: 'numeric' })
}

const toDateInputValue = (iso?: string | null) => {
  if (!iso) return ''
  const d = new Date(iso)
  if (!Number.isFinite(d.getTime())) return ''
  return d.toLocaleDateString('en-CA', { timeZone: 'Asia/Jakarta' })
}

const STATUS_BADGE: Record<string, { label: string; cls: string }> = {
  trial: { label: 'Trial', cls: 'bg-blue-50 text-blue-700 border-blue-200' },
  active: { label: 'Aktif', cls: 'bg-emerald-50 text-emerald-700 border-emerald-200' },
  grace_period: { label: 'Grace Period', cls: 'bg-amber-50 text-amber-800 border-amber-300' },
  expired: { label: 'Expired', cls: 'bg-red-50 text-red-700 border-red-200' },
  free: { label: 'Free', cls: 'bg-slate-100 text-slate-700 border-slate-300' },
  suspended: { label: 'Suspended', cls: 'bg-rose-100 text-rose-800 border-rose-300' },
}

const COLOR_PRESETS = ['#2563EB', '#7C3AED', '#059669', '#D97706', '#DC2626', '#0F172A']

export function SubscriptionManagementTab({ refreshSignal }: { refreshSignal: number }) {
  const [subTab, setSubTab] = useState<'users' | 'plans' | 'payments'>('users')
  const [migrationPending, setMigrationPending] = useState(false)

  // Plans state
  const [plans, setPlans] = useState<PlanItem[]>([])
  const [plansLoading, setPlansLoading] = useState(false)

  // Users subscription state
  const [userItems, setUserItems] = useState<UserSubItem[]>([])
  const [userSummary, setUserSummary] = useState({
    totalOwners: 0,
    trial: 0,
    active: 0,
    gracePeriod: 0,
    expired: 0,
    free: 0,
    suspended: 0,
  })
  const [userSearch, setUserSearch] = useState('')
  const [userStatusFilter, setUserStatusFilter] = useState('all')
  const [userPlanFilter, setUserPlanFilter] = useState('all')
  const [userPage, setUserPage] = useState(1)
  const [userTotalPages, setUserTotalPages] = useState(1)
  const [userTotal, setUserTotal] = useState(0)
  const [usersLoading, setUsersLoading] = useState(false)

  // Payments state
  const [payments, setPayments] = useState<PaymentItem[]>([])
  const [paymentSummary, setPaymentSummary] = useState({ totalRevenue: 0, monthRevenue: 0, paidCount: 0 })
  const [paymentsLoading, setPaymentsLoading] = useState(false)

  const [toast, setToast] = useState<{ type: 'ok' | 'err'; msg: string } | null>(null)

  // Modals state
  const [planModalOpen, setPlanModalOpen] = useState(false)
  const [editingPlan, setEditingPlan] = useState<PlanItem | null>(null)

  const [subModalOpen, setSubModalOpen] = useState(false)
  const [editingUserSub, setEditingUserSub] = useState<UserSubItem | null>(null)

  const [payModalOpen, setPayModalOpen] = useState(false)
  const [payingUserSub, setPayingUserSub] = useState<UserSubItem | null>(null)

  const showToast = useCallback((type: 'ok' | 'err', msg: string) => {
    setToast({ type, msg })
    setTimeout(() => {
      setToast((curr) => (curr?.msg === msg ? null : curr))
    }, 4500)
  }, [])

  const fetchPlans = useCallback(async () => {
    setPlansLoading(true)
    try {
      const res = await fetch('/api/platform/plans')
      const json = await res.json().catch(() => ({}))
      if (json.migrationPending) {
        setMigrationPending(true)
        setPlans([])
        return
      }
      if (!res.ok) throw new Error(json.error || 'Gagal memuat paket')
      setMigrationPending(false)
      setPlans(Array.isArray(json.plans) ? json.plans : [])
    } catch (e: unknown) {
      showToast('err', e instanceof Error ? e.message : 'Gagal memuat daftar paket')
    } finally {
      setPlansLoading(false)
    }
  }, [showToast])

  const fetchUsers = useCallback(async () => {
    setUsersLoading(true)
    try {
      const params = new URLSearchParams({
        page: String(userPage),
        limit: '25',
        status: userStatusFilter,
        plan_id: userPlanFilter,
      })
      if (userSearch.trim()) params.set('search', userSearch.trim())

      const res = await fetch(`/api/platform/subscriptions?${params.toString()}`)
      const json = await res.json().catch(() => ({}))
      if (json.migrationPending) {
        setMigrationPending(true)
        setUserItems([])
        return
      }
      if (!res.ok) throw new Error(json.error || 'Gagal memuat langganan user')
      setMigrationPending(false)
      setUserItems(Array.isArray(json.items) ? json.items : [])
      if (json.summary) setUserSummary(json.summary)
      if (json.pagination) {
        setUserTotalPages(json.pagination.totalPages || 1)
        setUserTotal(json.pagination.total || 0)
      }
    } catch (e: unknown) {
      showToast('err', e instanceof Error ? e.message : 'Gagal memuat daftar langganan user')
    } finally {
      setUsersLoading(false)
    }
  }, [userPage, userStatusFilter, userPlanFilter, userSearch, showToast])

  const fetchPayments = useCallback(async () => {
    setPaymentsLoading(true)
    try {
      const res = await fetch('/api/platform/subscription-payments')
      const json = await res.json().catch(() => ({}))
      if (json.migrationPending) {
        setMigrationPending(true)
        setPayments([])
        return
      }
      if (!res.ok) throw new Error(json.error || 'Gagal memuat pembayaran')
      setMigrationPending(false)
      setPayments(Array.isArray(json.payments) ? json.payments : [])
      if (json.summary) setPaymentSummary(json.summary)
    } catch (e: unknown) {
      showToast('err', e instanceof Error ? e.message : 'Gagal memuat riwayat pembayaran')
    } finally {
      setPaymentsLoading(false)
    }
  }, [showToast])

  useEffect(() => {
    fetchPlans()
  }, [fetchPlans, refreshSignal])

  useEffect(() => {
    if (subTab === 'users') fetchUsers()
    else if (subTab === 'payments') fetchPayments()
  }, [subTab, fetchUsers, fetchPayments, refreshSignal])

  const handleTogglePlanActive = async (plan: PlanItem) => {
    const nextActive = !plan.is_active
    const confirmMsg = nextActive
      ? `Aktifkan kembali paket "${plan.name}" agar muncul untuk pendaftaran/upgrade baru?`
      : `Nonaktifkan paket "${plan.name}"?\n\nPelanggan yang sudah berlangganan paket ini TETAP AKTIF (status Legacy). Paket hanya ditutup untuk pendaftaran baru.`
    if (!window.confirm(confirmMsg)) return

    try {
      const res = await fetch('/api/platform/plans', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: plan.id, is_active: nextActive }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json.error || 'Gagal mengubah status paket')
      showToast('ok', nextActive ? `Paket "${plan.name}" diaktifkan kembali.` : `Paket "${plan.name}" dinonaktifkan (pelanggan lama tetap aktif).`)
      fetchPlans()
      fetchUsers()
    } catch (e: unknown) {
      showToast('err', e instanceof Error ? e.message : 'Gagal memperbarui paket')
    }
  }

  const handleSetDefaultPlan = async (plan: PlanItem) => {
    try {
      const res = await fetch('/api/platform/plans', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: plan.id, is_default_for_new_user: true }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json.error || 'Gagal mengatur paket default')
      showToast('ok', `"${plan.name}" ditetapkan sebagai paket trial default user baru.`)
      fetchPlans()
    } catch (e: unknown) {
      showToast('err', e instanceof Error ? e.message : 'Gagal mengatur paket default')
    }
  }

  const handleVoidPayment = async (payment: PaymentItem) => {
    const reason = window.prompt(`Void pembayaran ${formatIDR(payment.amount)} (${payment.userName})? Masukkan alasan void:`)
    if (reason === null) return
    try {
      const res = await fetch('/api/platform/subscription-payments', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: payment.id, status: 'voided', notes: reason || 'Dibatalkan admin' }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json.error || 'Gagal membatalkan pembayaran')
      showToast('ok', 'Pembayaran ditandai voided (riwayat tetap tersimpan).')
      fetchPayments()
    } catch (e: unknown) {
      showToast('err', e instanceof Error ? e.message : 'Gagal void pembayaran')
    }
  }

  return (
    <div className="w-full max-w-full min-w-0 space-y-5">
      {toast && (
        <div
          className={`rounded-xl border px-4 py-3 text-xs font-bold flex items-center justify-between gap-3 ${
            toast.type === 'ok'
              ? 'border-emerald-300 bg-emerald-50 text-emerald-900'
              : 'border-red-300 bg-red-50 text-red-900'
          }`}
        >
          <span>{toast.type === 'ok' ? '✅' : '⚠️'} {toast.msg}</span>
          <button type="button" onClick={() => setToast(null)} className="text-xs opacity-70 hover:opacity-100 cursor-pointer">
            ✕
          </button>
        </div>
      )}

      {migrationPending && (
        <div className="rounded-xl border border-amber-300 bg-amber-50 p-4 text-xs text-amber-900 space-y-1.5">
          <div className="font-extrabold">⚠️ Migrasi Database Langganan Belum Dijalankan</div>
          <p className="leading-relaxed">
            Jalankan file migrasi <code className="rounded bg-amber-100 px-1.5 py-0.5 font-mono text-[11px]">supabase/migrations/20261228100000_create_user_subscriptions.sql</code> di Supabase untuk mengaktifkan tabel paket custom, langganan user (trial 30 hari + grace period 7 hari), dan riwayat pembayaran.
          </p>
        </div>
      )}

      {/* Sub-tabs */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="inline-flex flex-wrap items-center gap-1.5 rounded-xl border border-slate-200 bg-white p-1 shadow-2xs">
          <button
            type="button"
            onClick={() => setSubTab('users')}
            className={`rounded-lg px-3 py-1.5 text-xs font-bold transition cursor-pointer ${
              subTab === 'users' ? 'bg-blue-600 text-white shadow-xs' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            👤 Langganan User ({userSummary.totalOwners})
          </button>
          <button
            type="button"
            onClick={() => setSubTab('plans')}
            className={`rounded-lg px-3 py-1.5 text-xs font-bold transition cursor-pointer ${
              subTab === 'plans' ? 'bg-blue-600 text-white shadow-xs' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            🏷️ Paket Custom ({plans.length})
          </button>
          <button
            type="button"
            onClick={() => setSubTab('payments')}
            className={`rounded-lg px-3 py-1.5 text-xs font-bold transition cursor-pointer ${
              subTab === 'payments' ? 'bg-blue-600 text-white shadow-xs' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            💸 Riwayat Pembayaran
          </button>
        </div>

        {subTab === 'plans' && (
          <button
            type="button"
            onClick={() => {
              setEditingPlan(null)
              setPlanModalOpen(true)
            }}
            className="inline-flex items-center gap-1.5 rounded-xl bg-slate-900 px-3.5 py-2 text-xs font-bold text-white shadow-xs hover:bg-slate-800 transition cursor-pointer"
          >
            <span>+ Buat Paket Custom</span>
          </button>
        )}
      </div>

      {/* ── SUB-TAB 1: USER SUBSCRIPTIONS ──────────────────────────────── */}
      {subTab === 'users' && (
        <div className="space-y-4 min-w-0">
          {/* KPI Summary Cards */}
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-6 min-w-0">
            {[
              { key: 'all', label: 'Total Owner', val: userSummary.totalOwners, cls: 'border-slate-200 bg-white text-slate-900' },
              { key: 'trial', label: 'Trial (30h)', val: userSummary.trial, cls: 'border-blue-200 bg-blue-50/50 text-blue-900' },
              { key: 'active', label: 'Aktif Berbayar', val: userSummary.active, cls: 'border-emerald-200 bg-emerald-50/50 text-emerald-900' },
              { key: 'grace_period', label: 'Grace Period (7h)', val: userSummary.gracePeriod, cls: 'border-amber-300 bg-amber-50/70 text-amber-900' },
              { key: 'expired', label: 'Expired', val: userSummary.expired, cls: 'border-red-200 bg-red-50/60 text-red-900' },
              { key: 'free', label: 'Free', val: userSummary.free, cls: 'border-slate-200 bg-slate-50 text-slate-800' },
            ].map((card) => (
              <button
                key={card.key}
                type="button"
                onClick={() => {
                  setUserStatusFilter(card.key)
                  setUserPage(1)
                }}
                className={`min-w-0 overflow-hidden rounded-xl border p-3.5 text-left transition cursor-pointer ${card.cls} ${
                  userStatusFilter === card.key ? 'ring-2 ring-slate-900' : 'hover:border-slate-400'
                }`}
              >
                <div className="text-[11px] font-bold uppercase tracking-wider opacity-75 truncate">{card.label}</div>
                <div className="mt-1 text-xl 2xl:text-2xl font-black tabular-nums truncate">{card.val}</div>
              </button>
            ))}
          </div>

          {/* Filters */}
          <div className="bg-white border border-slate-200/90 rounded-xl p-4 flex flex-wrap items-center justify-between gap-3">
            <input
              type="text"
              value={userSearch}
              onChange={(e) => {
                setUserSearch(e.target.value)
                setUserPage(1)
              }}
              placeholder="Cari nama user, email, nama toko, atau paket..."
              className="flex-1 min-w-[220px] rounded-lg border border-slate-200 bg-slate-50 px-3.5 py-2 text-xs font-medium text-slate-900 outline-none focus:border-blue-500 focus:bg-white"
            />

            <div className="flex flex-wrap items-center gap-2">
              <select
                value={userPlanFilter}
                onChange={(e) => {
                  setUserPlanFilter(e.target.value)
                  setUserPage(1)
                }}
                className="rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-bold text-slate-700 outline-none focus:border-blue-500"
              >
                <option value="all">Semua Paket</option>
                {plans.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name} {!p.is_active ? '(Legacy)' : ''}
                  </option>
                ))}
              </select>

              <button
                type="button"
                onClick={() => fetchUsers()}
                disabled={usersLoading}
                className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-bold text-slate-700 hover:bg-slate-100 cursor-pointer disabled:opacity-50"
              >
                {usersLoading ? 'Memuat...' : 'Muat Ulang'}
              </button>
            </div>
          </div>

          {/* Users Table */}
          <div className="bg-white border border-slate-200/90 rounded-xl shadow-2xs overflow-hidden min-w-0">
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50/80 text-[11px] font-extrabold uppercase tracking-wider text-slate-500">
                    <th className="py-3.5 px-5">User / Pemilik</th>
                    <th className="py-3.5 px-4">Unit Bisnis</th>
                    <th className="py-3.5 px-4">Paket</th>
                    <th className="py-3.5 px-4">Status</th>
                    <th className="py-3.5 px-4">Masa Aktif & Tenggang</th>
                    <th className="py-3.5 px-5 text-right">Aksi</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 text-xs">
                  {usersLoading && userItems.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="py-10 text-center text-slate-400 font-semibold">
                        Memuat data langganan user...
                      </td>
                    </tr>
                  ) : userItems.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="py-10 text-center text-slate-400 font-semibold">
                        Tidak ada user yang cocok dengan filter.
                      </td>
                    </tr>
                  ) : (
                    userItems.map((item) => {
                      const sub = item.subscription
                      const badge = STATUS_BADGE[sub.effectiveStatus] || STATUS_BADGE.trial
                      return (
                        <tr key={item.userId} className="hover:bg-slate-50/70 transition-colors">
                          <td className="py-3.5 px-5">
                            <div className="font-bold text-slate-900 flex items-center gap-1.5">
                              <span>{item.name}</span>
                              {item.isSuperadmin && (
                                <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-extrabold text-amber-800">
                                  SUPERADMIN
                                </span>
                              )}
                            </div>
                            <div className="text-[11px] text-slate-500 mt-0.5">{item.email}</div>
                          </td>
                          <td className="py-3.5 px-4">
                            {item.businessCount > 0 ? (
                              <div>
                                <span className="font-bold text-slate-800">{item.businessCount} bisnis</span>
                                <div className="text-[11px] text-slate-500 mt-0.5 max-w-[200px] truncate" title={item.businessNames.join(', ')}>
                                  {item.businessNames.join(', ')}
                                </div>
                              </div>
                            ) : (
                              <span className="text-slate-400 italic">Belum buat bisnis</span>
                            )}
                          </td>
                          <td className="py-3.5 px-4">
                            <div className="inline-flex items-center gap-1.5">
                              <span
                                className="inline-block size-2.5 rounded-full shrink-0"
                                style={{ backgroundColor: sub.badgeColor || '#2563EB' }}
                              />
                              <span className="font-bold text-slate-900">{sub.planName}</span>
                              {sub.isLegacyPlan && (
                                <span className="rounded bg-slate-200 px-1.5 py-0.5 text-[10px] font-extrabold text-slate-700">
                                  Legacy
                                </span>
                              )}
                            </div>
                            {sub.priceMonthly > 0 && (
                              <div className="text-[11px] text-slate-500 mt-0.5 tabular-nums">
                                {formatIDR(sub.priceMonthly)}/bln
                              </div>
                            )}
                          </td>
                          <td className="py-3.5 px-4">
                            <span className={`inline-flex items-center rounded-full border px-2.5 py-0.5 text-[11px] font-extrabold ${badge.cls}`}>
                              {badge.label}
                            </span>
                          </td>
                          <td className="py-3.5 px-4">
                            {sub.effectiveStatus === 'free' ? (
                              <span className="font-semibold text-slate-600">Selamanya (Free)</span>
                            ) : (
                              <div>
                                <div className="font-semibold text-slate-800 tabular-nums">
                                  s.d. {formatDateShort(sub.endsAt)}
                                </div>
                                {sub.isInGracePeriod ? (
                                  <div className="text-[11px] font-bold text-amber-700 mt-0.5">
                                    Masa tenggang sisa {sub.graceDaysRemaining} hari (s.d. {formatDateShort(sub.graceEndsAt)})
                                  </div>
                                ) : sub.effectiveStatus === 'expired' ? (
                                  <div className="text-[11px] font-bold text-red-600 mt-0.5">
                                    Lewat masa tenggang ({formatDateShort(sub.graceEndsAt)})
                                  </div>
                                ) : sub.daysRemaining !== null ? (
                                  <div className="text-[11px] text-slate-500 mt-0.5">
                                    Sisa {sub.daysRemaining} hari (+{sub.gracePeriodDays}h tenggang)
                                  </div>
                                ) : null}
                              </div>
                            )}
                          </td>
                          <td className="py-3.5 px-5 text-right whitespace-nowrap">
                            <div className="inline-flex items-center gap-1.5">
                              <button
                                type="button"
                                onClick={() => {
                                  setPayingUserSub(item)
                                  setPayModalOpen(true)
                                }}
                                className="rounded-lg bg-emerald-600 px-2.5 py-1.5 text-[11px] font-bold text-white hover:bg-emerald-700 transition cursor-pointer"
                              >
                                + Catat Bayar
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  setEditingUserSub(item)
                                  setSubModalOpen(true)
                                }}
                                className="rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-[11px] font-bold text-slate-700 hover:bg-slate-50 transition cursor-pointer"
                              >
                                Atur Paket
                              </button>
                            </div>
                          </td>
                        </tr>
                      )
                    })
                  )}
                </tbody>
              </table>
            </div>

            {userTotalPages > 1 && (
              <div className="border-t border-slate-100 px-5 py-3 flex items-center justify-between text-xs text-slate-600">
                <span>
                  Halaman <b>{userPage}</b> dari <b>{userTotalPages}</b> ({userTotal} user)
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={userPage <= 1}
                    onClick={() => setUserPage((p) => Math.max(1, p - 1))}
                    className="rounded-lg border border-slate-200 px-3 py-1 font-bold disabled:opacity-40 cursor-pointer"
                  >
                    Sebelumnya
                  </button>
                  <button
                    type="button"
                    disabled={userPage >= userTotalPages}
                    onClick={() => setUserPage((p) => Math.min(userTotalPages, p + 1))}
                    className="rounded-lg border border-slate-200 px-3 py-1 font-bold disabled:opacity-40 cursor-pointer"
                  >
                    Berikutnya
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* ── SUB-TAB 2: CUSTOM PLANS ────────────────────────────────────── */}
      {subTab === 'plans' && (
        <div className="space-y-4 min-w-0">
          <div className="rounded-xl border border-blue-200 bg-blue-50/70 px-4 py-3 text-xs text-blue-900">
            <b>ℹ️ Prinsip Grandfathering:</b> Anda bebas mengubah nama paket, harga, atau menonaktifkan paket kapan saja. Paket yang dinonaktifkan otomatis berubah menjadi status <b>Legacy</b> (tertutup untuk pendaftaran baru), sedangkan <b>user yang sudah berlangganan paket tersebut tetap aktif</b> sampai masa berlakunya habis.
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4 min-w-0">
            {plansLoading && plans.length === 0 ? (
              <div className="col-span-full py-10 text-center text-xs text-slate-400 font-semibold">
                Memuat daftar paket...
              </div>
            ) : plans.length === 0 ? (
              <div className="col-span-full py-10 text-center text-xs text-slate-400 font-semibold">
                Belum ada paket. Klik &quot;+ Buat Paket Custom&quot; untuk menambahkan.
              </div>
            ) : (
              plans.map((plan) => (
                <div
                  key={plan.id}
                  className={`rounded-xl border bg-white p-5 flex flex-col justify-between gap-4 min-w-0 shadow-2xs ${
                    plan.is_active ? 'border-slate-200' : 'border-slate-200 bg-slate-50/70 opacity-90'
                  }`}
                >
                  <div className="space-y-3">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 flex-wrap">
                          <span
                            className="inline-block size-3 rounded-full shrink-0"
                            style={{ backgroundColor: plan.badge_color || '#2563EB' }}
                          />
                          <h3 className="text-base font-black text-slate-900 truncate">{plan.name}</h3>
                          {plan.is_default_for_new_user && (
                            <span className="rounded-full bg-blue-100 px-2 py-0.5 text-[10px] font-extrabold text-blue-800">
                              DEFAULT USER BARU
                            </span>
                          )}
                          {!plan.is_active && (
                            <span className="rounded-full bg-slate-200 px-2 py-0.5 text-[10px] font-extrabold text-slate-700">
                              NONAKTIF (LEGACY)
                            </span>
                          )}
                        </div>
                        <div className="text-[11px] font-mono text-slate-400 mt-0.5">kode: {plan.code}</div>
                      </div>
                    </div>

                    <div className="text-2xl font-black text-slate-900 tabular-nums">
                      {formatIDR(plan.price_monthly)}
                      <span className="text-xs font-semibold text-slate-500"> / bulan</span>
                    </div>

                    {plan.description && (
                      <p className="text-xs text-slate-600 leading-relaxed">{plan.description}</p>
                    )}

                    <div className="grid grid-cols-2 gap-2 pt-1 text-[11px]">
                      <div className="rounded-lg bg-slate-50 border border-slate-100 p-2.5">
                        <div className="text-slate-500 font-semibold">Default Trial</div>
                        <div className="font-extrabold text-slate-900 mt-0.5">{plan.default_trial_days} hari</div>
                      </div>
                      <div className="rounded-lg bg-slate-50 border border-slate-100 p-2.5">
                        <div className="text-slate-500 font-semibold">Masa Tenggang</div>
                        <div className="font-extrabold text-slate-900 mt-0.5">{plan.grace_period_days} hari</div>
                      </div>
                    </div>

                    <div className="rounded-lg border border-slate-100 bg-slate-50/70 px-3 py-2 text-[11px] flex items-center justify-between">
                      <span className="text-slate-600 font-semibold">Pengguna di paket ini</span>
                      <span className="font-extrabold text-slate-900 tabular-nums">
                        {plan.subscriberCounts?.total || 0} user ({plan.subscriberCounts?.active || 0} aktif, {plan.subscriberCounts?.trial || 0} trial)
                      </span>
                    </div>
                  </div>

                  <div className="pt-2 border-t border-slate-100 flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setEditingPlan(plan)
                        setPlanModalOpen(true)
                      }}
                      className="flex-1 rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-bold text-slate-800 hover:bg-slate-50 cursor-pointer"
                    >
                      Edit
                    </button>
                    {plan.is_active && !plan.is_default_for_new_user && (
                      <button
                        type="button"
                        onClick={() => handleSetDefaultPlan(plan)}
                        className="rounded-lg border border-blue-200 bg-blue-50 px-3 py-1.5 text-xs font-bold text-blue-700 hover:bg-blue-100 cursor-pointer"
                      >
                        Jadikan Default
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => handleTogglePlanActive(plan)}
                      className={`rounded-lg px-3 py-1.5 text-xs font-bold cursor-pointer ${
                        plan.is_active
                          ? 'border border-amber-200 bg-amber-50 text-amber-800 hover:bg-amber-100'
                          : 'border border-emerald-200 bg-emerald-50 text-emerald-800 hover:bg-emerald-100'
                      }`}
                    >
                      {plan.is_active ? 'Nonaktifkan' : 'Aktifkan'}
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {/* ── SUB-TAB 3: PAYMENT HISTORY ─────────────────────────────────── */}
      {subTab === 'payments' && (
        <div className="space-y-4 min-w-0">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 min-w-0">
            <div className="rounded-xl border border-emerald-200 bg-emerald-50/60 p-4 min-w-0 overflow-hidden">
              <div className="text-[11px] font-bold uppercase tracking-wider text-emerald-800">Total Pendapatan Riil</div>
              <div className="mt-1 text-xl 2xl:text-2xl font-black text-emerald-950 tabular-nums truncate" title={formatIDR(paymentSummary.totalRevenue)}>
                {formatIDR(paymentSummary.totalRevenue)}
              </div>
            </div>
            <div className="rounded-xl border border-blue-200 bg-blue-50/60 p-4 min-w-0 overflow-hidden">
              <div className="text-[11px] font-bold uppercase tracking-wider text-blue-800">Pendapatan Bulan Ini</div>
              <div className="mt-1 text-xl 2xl:text-2xl font-black text-blue-950 tabular-nums truncate" title={formatIDR(paymentSummary.monthRevenue)}>
                {formatIDR(paymentSummary.monthRevenue)}
              </div>
            </div>
            <div className="rounded-xl border border-slate-200 bg-white p-4 min-w-0 overflow-hidden">
              <div className="text-[11px] font-bold uppercase tracking-wider text-slate-500">Pembayaran Lunas</div>
              <div className="mt-1 text-xl 2xl:text-2xl font-black text-slate-900 tabular-nums">
                {paymentSummary.paidCount} transaksi
              </div>
            </div>
          </div>

          <div className="bg-white border border-slate-200/90 rounded-xl shadow-2xs overflow-hidden min-w-0">
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50/80 text-[11px] font-extrabold uppercase tracking-wider text-slate-500">
                    <th className="py-3.5 px-5">Tanggal</th>
                    <th className="py-3.5 px-4">User</th>
                    <th className="py-3.5 px-4">Paket (Snapshot)</th>
                    <th className="py-3.5 px-4">Periode</th>
                    <th className="py-3.5 px-4 text-right">Nominal</th>
                    <th className="py-3.5 px-4">Status</th>
                    <th className="py-3.5 px-5 text-right">Aksi</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 text-xs">
                  {paymentsLoading && payments.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="py-10 text-center text-slate-400 font-semibold">
                        Memuat riwayat pembayaran...
                      </td>
                    </tr>
                  ) : payments.length === 0 ? (
                    <tr>
                      <td colSpan={7} className="py-10 text-center text-slate-400 font-semibold">
                        Belum ada pembayaran langganan yang dicatat.
                      </td>
                    </tr>
                  ) : (
                    payments.map((pay) => (
                      <tr key={pay.id} className="hover:bg-slate-50/70">
                        <td className="py-3.5 px-5 whitespace-nowrap font-medium text-slate-700">
                          {formatDateShort(pay.paid_at)}
                        </td>
                        <td className="py-3.5 px-4">
                          <div className="font-bold text-slate-900">{pay.userName}</div>
                          <div className="text-[11px] text-slate-500">{pay.userEmail}</div>
                        </td>
                        <td className="py-3.5 px-4">
                          <div className="font-bold text-slate-800">{pay.plan_name_snapshot}</div>
                          <div className="text-[11px] text-slate-500">
                            {pay.payment_method || pay.payment_source} • {pay.duration_days} hari
                          </div>
                        </td>
                        <td className="py-3.5 px-4 whitespace-nowrap text-slate-600">
                          {formatDateShort(pay.period_start)} – {formatDateShort(pay.period_end)}
                        </td>
                        <td className="py-3.5 px-4 text-right font-extrabold text-slate-900 tabular-nums whitespace-nowrap">
                          {formatIDR(pay.amount)}
                        </td>
                        <td className="py-3.5 px-4">
                          <span
                            className={`inline-flex rounded-full border px-2.5 py-0.5 text-[11px] font-extrabold ${
                              pay.status === 'paid'
                                ? 'border-emerald-200 bg-emerald-50 text-emerald-700'
                                : 'border-red-200 bg-red-50 text-red-700'
                            }`}
                          >
                            {pay.status === 'paid' ? 'Lunas' : pay.status === 'refunded' ? 'Refund' : 'Void'}
                          </span>
                          {pay.notes && (
                            <div className="text-[10px] text-slate-400 mt-0.5 max-w-[160px] truncate" title={pay.notes}>
                              {pay.notes}
                            </div>
                          )}
                        </td>
                        <td className="py-3.5 px-5 text-right">
                          {pay.status === 'paid' && (
                            <button
                              type="button"
                              onClick={() => handleVoidPayment(pay)}
                              className="rounded-lg border border-red-200 bg-red-50 px-2.5 py-1 text-[11px] font-bold text-red-700 hover:bg-red-100 cursor-pointer"
                            >
                              Void
                            </button>
                          )}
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

      {/* ── MODALS ─────────────────────────────────────────────────────── */}
      <PlanFormModal
        isOpen={planModalOpen}
        plan={editingPlan}
        onClose={() => setPlanModalOpen(false)}
        onSaved={(msg) => {
          setPlanModalOpen(false)
          showToast('ok', msg)
          fetchPlans()
          fetchUsers()
        }}
      />

      <EditUserSubModal
        isOpen={subModalOpen}
        item={editingUserSub}
        plans={plans}
        onClose={() => setSubModalOpen(false)}
        onSaved={(msg) => {
          setSubModalOpen(false)
          showToast('ok', msg)
          fetchUsers()
          fetchPlans()
        }}
      />

      <RecordPaymentModal
        isOpen={payModalOpen}
        item={payingUserSub}
        plans={plans}
        onClose={() => setPayModalOpen(false)}
        onSaved={(msg) => {
          setPayModalOpen(false)
          showToast('ok', msg)
          fetchUsers()
          fetchPayments()
          fetchPlans()
        }}
      />
    </div>
  )
}

/* ── MODAL 1: CREATE / EDIT CUSTOM PLAN ────────────────────────────────── */
function PlanFormModal({
  isOpen,
  plan,
  onClose,
  onSaved,
}: {
  isOpen: boolean
  plan: PlanItem | null
  onClose: () => void
  onSaved: (msg: string) => void
}) {
  useModalBackHandler(isOpen, onClose)
  const prevIsOpenRef = useRef(false)

  const [name, setName] = useState('')
  const [code, setCode] = useState('')
  const [priceMonthly, setPriceMonthly] = useState('149000')
  const [trialDays, setTrialDays] = useState('30')
  const [graceDays, setGraceDays] = useState('7')
  const [badgeColor, setBadgeColor] = useState('#2563EB')
  const [description, setDescription] = useState('')
  const [isDefault, setIsDefault] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (isOpen && !prevIsOpenRef.current) {
      setError('')
      setSaving(false)
      if (plan) {
        setName(plan.name)
        setCode(plan.code)
        setPriceMonthly(String(plan.price_monthly))
        setTrialDays(String(plan.default_trial_days))
        setGraceDays(String(plan.grace_period_days))
        setBadgeColor(plan.badge_color || '#2563EB')
        setDescription(plan.description || '')
        setIsDefault(Boolean(plan.is_default_for_new_user))
      } else {
        setName('')
        setCode('')
        setPriceMonthly('149000')
        setTrialDays('30')
        setGraceDays('7')
        setBadgeColor('#2563EB')
        setDescription('')
        setIsDefault(false)
      }
    }
    prevIsOpenRef.current = isOpen
  }, [isOpen, plan])

  if (!isOpen) return null

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!name.trim()) {
      setError('Nama paket wajib diisi.')
      return
    }
    setSaving(true)
    setError('')
    try {
      const parsedTrial = trialDays.trim() !== '' && Number.isFinite(Number(trialDays)) ? Math.max(0, Math.floor(Number(trialDays))) : 30
      const parsedGrace = graceDays.trim() !== '' && Number.isFinite(Number(graceDays)) ? Math.max(0, Math.floor(Number(graceDays))) : 7
      const payload: Record<string, unknown> = {
        name: name.trim(),
        price_monthly: Math.max(0, Math.round(Number(priceMonthly) || 0)),
        default_trial_days: parsedTrial,
        grace_period_days: parsedGrace,
        badge_color: badgeColor,
        description: description.trim(),
        is_default_for_new_user: isDefault,
      }
      if (plan) {
        payload.id = plan.id
      } else if (code.trim()) {
        payload.code = code.trim()
      }

      const res = await fetch('/api/platform/plans', {
        method: plan ? 'PATCH' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json.error || 'Gagal menyimpan paket')
      onSaved(plan ? `Paket "${name.trim()}" diperbarui.` : `Paket custom "${name.trim()}" berhasil dibuat.`)
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Terjadi kesalahan saat menyimpan paket.')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4 backdrop-blur-xs">
      <div className="w-full max-w-md rounded-2xl bg-white border border-slate-200 shadow-2xl overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between">
          <h3 className="text-sm font-black text-slate-900">
            {plan ? `Edit Paket: ${plan.name}` : 'Buat Paket Langganan Custom'}
          </h3>
          <button type="button" onClick={onClose} className="text-slate-400 hover:text-slate-700 cursor-pointer">
            ✕
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-5 space-y-4 text-xs">
          {error && (
            <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 font-semibold text-red-700">
              {error}
            </div>
          )}

          <div>
            <label className="block font-bold text-slate-700 mb-1">Nama Paket (Bebas Custom) *</label>
            <input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Contoh: UMKM, Bisnis Pro, Paket Early Bird"
              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-xs font-medium outline-none focus:border-blue-500"
              required
            />
          </div>

          {!plan && (
            <div>
              <label className="block font-bold text-slate-700 mb-1">Kode Unik (Opsional)</label>
              <input
                type="text"
                value={code}
                onChange={(e) => setCode(e.target.value)}
                placeholder="Otomatis dari nama paket jika dikosongkan"
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-xs font-mono outline-none focus:border-blue-500"
              />
            </div>
          )}

          <div>
            <label className="block font-bold text-slate-700 mb-1">Harga per Bulan (IDR)</label>
            <input
              type="number"
              min={0}
              step={1000}
              value={priceMonthly}
              onChange={(e) => setPriceMonthly(e.target.value)}
              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-xs font-bold tabular-nums outline-none focus:border-blue-500"
            />
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block font-bold text-slate-700 mb-1">Durasi Trial (Hari)</label>
              <input
                type="number"
                min={0}
                value={trialDays}
                onChange={(e) => setTrialDays(e.target.value)}
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-xs font-bold tabular-nums outline-none focus:border-blue-500"
              />
            </div>
            <div>
              <label className="block font-bold text-slate-700 mb-1">Masa Tenggang (Hari)</label>
              <input
                type="number"
                min={0}
                value={graceDays}
                onChange={(e) => setGraceDays(e.target.value)}
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-xs font-bold tabular-nums outline-none focus:border-blue-500"
              />
            </div>
          </div>

          <div>
            <label className="block font-bold text-slate-700 mb-1">Deskripsi Singkat</label>
            <input
              type="text"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="Ringkasan singkat paket ini..."
              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-xs outline-none focus:border-blue-500"
            />
          </div>

          <div>
            <label className="block font-bold text-slate-700 mb-1.5">Warna Badge</label>
            <div className="flex items-center gap-2">
              {COLOR_PRESETS.map((c) => (
                <button
                  key={c}
                  type="button"
                  onClick={() => setBadgeColor(c)}
                  className={`size-6 rounded-full border-2 cursor-pointer transition ${
                    badgeColor === c ? 'border-slate-900 scale-110' : 'border-transparent'
                  }`}
                  style={{ backgroundColor: c }}
                />
              ))}
            </div>
          </div>

          <label className="flex items-center gap-2 cursor-pointer pt-1">
            <input
              type="checkbox"
              checked={isDefault}
              onChange={(e) => setIsDefault(e.target.checked)}
              className="rounded border-slate-300"
            />
            <span className="font-semibold text-slate-700">Jadikan paket trial default untuk user baru</span>
          </label>

          <div className="pt-3 border-t border-slate-100 flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-slate-300 px-4 py-2 font-bold text-slate-700 hover:bg-slate-50 cursor-pointer"
            >
              Batal
            </button>
            <button
              type="submit"
              disabled={saving}
              className="rounded-lg bg-slate-900 px-4 py-2 font-bold text-white hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
            >
              {saving ? 'Menyimpan...' : 'Simpan Paket'}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}

/* ── MODAL 2: EDIT USER SUBSCRIPTION ───────────────────────────────────── */
function EditUserSubModal({
  isOpen,
  item,
  plans,
  onClose,
  onSaved,
}: {
  isOpen: boolean
  item: UserSubItem | null
  plans: PlanItem[]
  onClose: () => void
  onSaved: (msg: string) => void
}) {
  useModalBackHandler(isOpen, onClose)
  const prevIsOpenRef = useRef(false)

  const [planId, setPlanId] = useState('')
  const [status, setStatus] = useState<RawSubscriptionStatus>('trial')
  const [endsAt, setEndsAt] = useState('')
  const [graceDays, setGraceDays] = useState('7')
  const [notes, setNotes] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (isOpen && !prevIsOpenRef.current && item) {
      setError('')
      setSaving(false)
      setPlanId(item.subscription.planId || plans.find((p) => p.is_active)?.id || '')
      setStatus(item.subscription.rawStatus || 'trial')
      setEndsAt(toDateInputValue(item.subscription.endsAt))
      setGraceDays(String(item.subscription.gracePeriodDays ?? 7))
      setNotes(item.subscription.notes || '')
    }
    prevIsOpenRef.current = isOpen
  }, [isOpen, item, plans])

  if (!isOpen || !item) return null

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    setSaving(true)
    setError('')
    try {
      const res = await fetch('/api/platform/subscriptions', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          user_id: item.userId,
          plan_id: planId || null,
          status,
          ends_at: status === 'free' ? null : (endsAt ? new Date(`${endsAt}T23:59:59+07:00`).toISOString() : null),
          grace_period_days:
            graceDays.trim() !== '' && Number.isFinite(Number(graceDays))
              ? Math.max(0, Math.floor(Number(graceDays)))
              : 7,
          notes: notes.trim(),
        }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json.error || 'Gagal memperbarui langganan')
      onSaved(`Langganan ${item.name} berhasil diperbarui.`)
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Gagal memperbarui langganan.')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4 backdrop-blur-xs">
      <div className="w-full max-w-md rounded-2xl bg-white border border-slate-200 shadow-2xl overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between">
          <div>
            <h3 className="text-sm font-black text-slate-900">Atur Paket & Status User</h3>
            <p className="text-[11px] text-slate-500 mt-0.5">{item.name} ({item.email})</p>
          </div>
          <button type="button" onClick={onClose} className="text-slate-400 hover:text-slate-700 cursor-pointer">
            ✕
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-5 space-y-4 text-xs">
          {error && (
            <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 font-semibold text-red-700">
              {error}
            </div>
          )}

          <div>
            <label className="block font-bold text-slate-700 mb-1">Paket Langganan</label>
            <select
              value={planId}
              onChange={(e) => setPlanId(e.target.value)}
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-bold outline-none focus:border-blue-500"
            >
              <option value="">— Tanpa Paket —</option>
              {plans.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} ({formatIDR(p.price_monthly)}/bln){!p.is_active ? ' [Legacy/Nonaktif]' : ''}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="block font-bold text-slate-700 mb-1">Status</label>
            <select
              value={status}
              onChange={(e) => setStatus(e.target.value as RawSubscriptionStatus)}
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-bold outline-none focus:border-blue-500"
            >
              <option value="trial">Trial (Masa Coba)</option>
              <option value="active">Aktif (Berbayar)</option>
              <option value="free">Free (Gratis Selamanya)</option>
              <option value="expired">Expired (Langsung Redirect Payment)</option>
              <option value="suspended">Suspended (Ditangguhkan)</option>
            </select>
          </div>

          {status !== 'free' && (
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block font-bold text-slate-700 mb-1">Berlaku Sampai</label>
                <input
                  type="date"
                  value={endsAt}
                  onChange={(e) => setEndsAt(e.target.value)}
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-xs font-bold outline-none focus:border-blue-500"
                />
              </div>
              <div>
                <label className="block font-bold text-slate-700 mb-1">Grace Period (Hari)</label>
                <input
                  type="number"
                  min={0}
                  value={graceDays}
                  onChange={(e) => setGraceDays(e.target.value)}
                  className="w-full rounded-lg border border-slate-300 px-3 py-2 text-xs font-bold tabular-nums outline-none focus:border-blue-500"
                />
              </div>
            </div>
          )}

          <div>
            <label className="block font-bold text-slate-700 mb-1">Catatan Internal</label>
            <input
              type="text"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="Contoh: Promo Early Adopter"
              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-xs outline-none focus:border-blue-500"
            />
          </div>

          <div className="pt-3 border-t border-slate-100 flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-slate-300 px-4 py-2 font-bold text-slate-700 hover:bg-slate-50 cursor-pointer"
            >
              Batal
            </button>
            <button
              type="submit"
              disabled={saving}
              className="rounded-lg bg-slate-900 px-4 py-2 font-bold text-white hover:bg-slate-800 disabled:opacity-50 cursor-pointer"
            >
              {saving ? 'Menyimpan...' : 'Simpan Perubahan'}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}

/* ── MODAL 3: RECORD SUBSCRIPTION PAYMENT (1-CLICK ACTIVATE) ───────────── */
function RecordPaymentModal({
  isOpen,
  item,
  plans,
  onClose,
  onSaved,
}: {
  isOpen: boolean
  item: UserSubItem | null
  plans: PlanItem[]
  onClose: () => void
  onSaved: (msg: string) => void
}) {
  useModalBackHandler(isOpen, onClose)
  const prevIsOpenRef = useRef(false)

  const [planId, setPlanId] = useState('')
  const [amount, setAmount] = useState('')
  const [durationDays, setDurationDays] = useState('30')
  const [paymentMethod, setPaymentMethod] = useState('Transfer Bank')
  const [notes, setNotes] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (isOpen && !prevIsOpenRef.current && item) {
      setError('')
      setSaving(false)
      const currentPlan =
        plans.find((p) => p.id === item.subscription.planId) ||
        plans.find((p) => p.is_active) ||
        plans[0]
      setPlanId(currentPlan?.id || '')
      setAmount(currentPlan ? String(currentPlan.price_monthly) : '0')
      setDurationDays('30')
      setPaymentMethod('Transfer Bank')
      setNotes('')
    }
    prevIsOpenRef.current = isOpen
  }, [isOpen, item, plans])

  if (!isOpen || !item) return null

  const handlePlanChange = (newId: string) => {
    setPlanId(newId)
    const found = plans.find((p) => p.id === newId)
    if (found) setAmount(String(found.price_monthly))
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!planId) {
      setError('Pilih paket langganan terlebih dahulu.')
      return
    }
    setSaving(true)
    setError('')
    try {
      const res = await fetch('/api/platform/subscription-payments', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          user_id: item.userId,
          plan_id: planId,
          amount: Math.max(0, Math.round(Number(amount) || 0)),
          duration_days: Math.max(1, Math.floor(Number(durationDays) || 30)),
          payment_method: paymentMethod.trim() || 'Transfer Bank',
          notes: notes.trim(),
        }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json.error || 'Gagal mencatat pembayaran')
      onSaved(`Pembayaran ${item.name} tercatat & langganan otomatis diperpanjang!`)
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Gagal mencatat pembayaran.')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/60 p-4 backdrop-blur-xs">
      <div className="w-full max-w-md rounded-2xl bg-white border border-slate-200 shadow-2xl overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between">
          <div>
            <h3 className="text-sm font-black text-slate-900">Catat Pembayaran Langganan</h3>
            <p className="text-[11px] text-slate-500 mt-0.5">{item.name} ({item.email})</p>
          </div>
          <button type="button" onClick={onClose} className="text-slate-400 hover:text-slate-700 cursor-pointer">
            ✕
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-5 space-y-4 text-xs">
          {error && (
            <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 font-semibold text-red-700">
              {error}
            </div>
          )}

          <div>
            <label className="block font-bold text-slate-700 mb-1">Paket Langganan *</label>
            <select
              value={planId}
              onChange={(e) => handlePlanChange(e.target.value)}
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-bold outline-none focus:border-blue-500"
              required
            >
              <option value="">— Pilih Paket —</option>
              {plans.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} ({formatIDR(p.price_monthly)}/bln){!p.is_active ? ' [Legacy]' : ''}
                </option>
              ))}
            </select>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="block font-bold text-slate-700 mb-1">Nominal Bayar (IDR)</label>
              <input
                type="number"
                min={0}
                step={1000}
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-xs font-bold tabular-nums outline-none focus:border-blue-500"
                required
              />
            </div>
            <div>
              <label className="block font-bold text-slate-700 mb-1">Durasi Aktif (Hari)</label>
              <input
                type="number"
                min={1}
                value={durationDays}
                onChange={(e) => setDurationDays(e.target.value)}
                className="w-full rounded-lg border border-slate-300 px-3 py-2 text-xs font-bold tabular-nums outline-none focus:border-blue-500"
                required
              />
            </div>
          </div>

          <div>
            <label className="block font-bold text-slate-700 mb-1">Metode Pembayaran</label>
            <input
              type="text"
              value={paymentMethod}
              onChange={(e) => setPaymentMethod(e.target.value)}
              placeholder="Transfer BCA / QRIS / Manual"
              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-xs outline-none focus:border-blue-500"
            />
          </div>

          <div>
            <label className="block font-bold text-slate-700 mb-1">Catatan (Opsional)</label>
            <input
              type="text"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="No. referensi transfer / keterangan"
              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-xs outline-none focus:border-blue-500"
            />
          </div>

          <div className="rounded-lg bg-emerald-50 border border-emerald-200 px-3 py-2 text-[11px] text-emerald-900">
            Status user otomatis berubah menjadi <b>Aktif</b>, masa berlaku diperpanjang <b>{durationDays || 30} hari</b> (+7 hari masa tenggang).
          </div>

          <div className="pt-3 border-t border-slate-100 flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-slate-300 px-4 py-2 font-bold text-slate-700 hover:bg-slate-50 cursor-pointer"
            >
              Batal
            </button>
            <button
              type="submit"
              disabled={saving}
              className="rounded-lg bg-emerald-600 px-4 py-2 font-bold text-white hover:bg-emerald-700 disabled:opacity-50 cursor-pointer"
            >
              {saving ? 'Menyimpan...' : 'Simpan & Aktifkan'}
            </button>
          </div>
        </form>
      </div>
    </div>
  )
}
