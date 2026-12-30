"use client"

import { useState, useEffect, useCallback, useRef } from 'react'
import { FullScreenModal } from '@/components/ui/FullScreenModal'
import type { CommissionTier, PartnerSettings } from '@/lib/partnerHelper'

type SubTab = 'members' | 'payouts' | 'schemes' | 'attribution'

interface AdminPartnerItem {
  id: string
  profile_id: string
  partnerName: string
  partnerEmail: string
  referral_code: string
  status: 'active' | 'suspended'
  scheme_id: string | null
  schemeName: string
  schemeIsLegacy: boolean
  custom_commission_type: 'percentage' | 'fixed' | null
  custom_commission_value: number | null
  custom_min_payout_amount: number | null
  wallet_balance: number
  walletDiscrepancy: number
  bank_name: string | null
  bank_account_number: string | null
  bank_account_holder: string | null
  notes: string | null
  totalReferrals: number
  paidReferrals: number
  assistedByAdReferrals: number
  pendingHolding: number
  totalCredited: number
  requestedPayout: number
  totalPaidOut: number
  activated_at: string
}

interface AdminReferralItem {
  id: string
  partnerLabel: string
  referredName: string
  referredEmail: string
  referral_code_used: string
  attribution_model_used: string
  attribution_channel: 'affiliate_direct' | 'affiliate_assisted_by_ad' | 'manual_admin'
  utm_source: string | null
  utm_medium: string | null
  utm_campaign: string | null
  first_paid_at: string | null
  created_at: string
}

interface AdminSchemeItem {
  id: string
  code: string
  name: string
  description: string | null
  commission_type: 'percentage' | 'fixed' | 'tiered'
  commission_value: number
  first_payment_type: 'percentage' | 'fixed' | null
  first_payment_value: number | null
  tiers_json: CommissionTier[]
  recurring_duration_months: number | null
  holding_days: number
  min_payout_amount: number
  is_active: boolean
  is_default: boolean
  partnerCount: number
  activePartnerCount: number
}

interface AdminPayoutItem {
  id: string
  partner_id: string
  partnerName: string
  partnerEmail: string
  referralCode: string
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

interface AdminLedgerItem {
  id: string
  partner_id: string
  partnerName: string
  referralCode: string
  entry_type: string
  amount: number
  balance_after: number
  description: string
  created_at: string
}

interface MembersSummary {
  totalPartners: number
  activePartners: number
  totalReferrals: number
  paidReferrals: number
  totalWalletLiability: number
  totalPendingHolding: number
  totalPaidOut: number
  walletDiscrepancyCount: number
}

const formatIDR = (val: number) =>
  new Intl.NumberFormat('id-ID', {
    style: 'currency',
    currency: 'IDR',
    maximumFractionDigits: 0,
  }).format(Math.round(val || 0))

const formatSignedIDR = (val: number) => {
  const n = Math.round(val || 0)
  return n >= 0 ? `+${formatIDR(n)}` : `-${formatIDR(Math.abs(n))}`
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

export function PartnerManagementTab({ refreshSignal }: { refreshSignal: number }) {
  const [subTab, setSubTab] = useState<SubTab>('members')
  const [loading, setLoading] = useState(true)
  const [migrationPending, setMigrationPending] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)
  const [noticeMsg, setNoticeMsg] = useState<string | null>(null)

  const [summary, setSummary] = useState<MembersSummary>({
    totalPartners: 0,
    activePartners: 0,
    totalReferrals: 0,
    paidReferrals: 0,
    totalWalletLiability: 0,
    totalPendingHolding: 0,
    totalPaidOut: 0,
    walletDiscrepancyCount: 0,
  })
  const [partners, setPartners] = useState<AdminPartnerItem[]>([])
  const [recentReferrals, setRecentReferrals] = useState<AdminReferralItem[]>([])
  const [schemes, setSchemes] = useState<AdminSchemeItem[]>([])
  const [payouts, setPayouts] = useState<AdminPayoutItem[]>([])
  const [recentLedger, setRecentLedger] = useState<AdminLedgerItem[]>([])
  const [settings, setSettings] = useState<PartnerSettings>({
    attribution_model: 'last_touch',
    paid_ads_override: false,
    cookie_window_days: 90,
    default_min_payout_amount: 100000,
  })
  const [searchPartner, setSearchPartner] = useState('')
  const [savingSettings, setSavingSettings] = useState(false)

  // Modal 1: Edit Partner (Scheme / Per-Partner Override / Status)
  const [editPartner, setEditPartner] = useState<AdminPartnerItem | null>(null)
  const [editStatus, setEditStatus] = useState<'active' | 'suspended'>('active')
  const [editSchemeId, setEditSchemeId] = useState('')
  const [editOverrideType, setEditOverrideType] = useState<'' | 'percentage' | 'fixed'>('')
  const [editOverrideValue, setEditOverrideValue] = useState('')
  const [editMinPayout, setEditMinPayout] = useState('')
  const [editCode, setEditCode] = useState('')
  const [editNotes, setEditNotes] = useState('')
  const [savingPartner, setSavingPartner] = useState(false)
  const prevEditPartnerIdRef = useRef<string | null>(null)

  // Modal 2: Wallet Bonus / Manual Adjustment
  const [walletPartner, setWalletPartner] = useState<AdminPartnerItem | null>(null)
  const [walletEntryType, setWalletEntryType] = useState<'bonus' | 'adjustment'>('bonus')
  const [walletAmount, setWalletAmount] = useState('')
  const [walletDesc, setWalletDesc] = useState('')
  const [savingWallet, setSavingWallet] = useState(false)
  const prevWalletPartnerIdRef = useRef<string | null>(null)

  // Modal 3: Scheme Create / Edit
  const [isSchemeModalOpen, setIsSchemeModalOpen] = useState(false)
  const [editingScheme, setEditingScheme] = useState<AdminSchemeItem | null>(null)
  const [schemeName, setSchemeName] = useState('')
  const [schemeDesc, setSchemeDesc] = useState('')
  const [schemeType, setSchemeType] = useState<'percentage' | 'fixed' | 'tiered'>('percentage')
  const [schemeValue, setSchemeValue] = useState('10')
  const [schemeFirstType, setSchemeFirstType] = useState<'percentage' | 'fixed'>('percentage')
  const [schemeFirstValue, setSchemeFirstValue] = useState('')
  const [schemeDuration, setSchemeDuration] = useState('')
  const [schemeHoldingDays, setSchemeHoldingDays] = useState('0')
  const [schemeMinPayout, setSchemeMinPayout] = useState('100000')
  const [schemeIsActive, setSchemeIsActive] = useState(true)
  const [schemeIsDefault, setSchemeIsDefault] = useState(false)
  const [schemeTiersText, setSchemeTiersText] = useState('0:10:Starter\n10:15:Silver\n25:20:Gold')
  const [savingScheme, setSavingScheme] = useState(false)
  const prevSchemeOpenRef = useRef(false)

  // Modal 4: Process Payout (Paid / Rejected)
  const [actionPayout, setActionPayout] = useState<{ item: AdminPayoutItem; mode: 'paid' | 'rejected' } | null>(null)
  const [transferRef, setTransferRef] = useState('')
  const [payoutAdminNotes, setPayoutAdminNotes] = useState('')
  const [processingPayout, setProcessingPayout] = useState(false)
  const prevActionPayoutKeyRef = useRef<string | null>(null)

  const loadAll = useCallback(async () => {
    setLoading(true)
    setErrorMsg(null)
    try {
      const [membersRes, schemesRes, payoutsRes, settingsRes] = await Promise.all([
        fetch('/api/platform/partner/members', { cache: 'no-store' }),
        fetch('/api/platform/partner/schemes', { cache: 'no-store' }),
        fetch('/api/platform/partner/payouts', { cache: 'no-store' }),
        fetch('/api/platform/partner/settings', { cache: 'no-store' }),
      ])

      const [mJson, sJson, pJson, stJson] = await Promise.all([
        membersRes.json().catch(() => null),
        schemesRes.json().catch(() => null),
        payoutsRes.json().catch(() => null),
        settingsRes.json().catch(() => null),
      ])

      if (!membersRes.ok) throw new Error(mJson?.error || 'Gagal memuat data partner.')
      if (mJson?.migrationPending || sJson?.migrationPending) {
        setMigrationPending(true)
        return
      }
      setMigrationPending(false)
      if (mJson?.summary) setSummary(mJson.summary)
      setPartners(mJson?.partners || [])
      setRecentReferrals(mJson?.recentReferrals || [])
      setSchemes(sJson?.schemes || [])
      setPayouts(pJson?.payouts || [])
      setRecentLedger(pJson?.recentLedger || [])
      if (stJson?.settings) {
        setSettings({
          attribution_model: stJson.settings.attribution_model === 'first_touch' ? 'first_touch' : 'last_touch',
          paid_ads_override: Boolean(stJson.settings.paid_ads_override),
          cookie_window_days: Number(stJson.settings.cookie_window_days) || 90,
          default_min_payout_amount: Number(stJson.settings.default_min_payout_amount) || 100000,
        })
      }
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Gagal memuat data Partner & Affiliate.')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void loadAll()
  }, [loadAll, refreshSignal])

  // One-time transition guards for all 4 modals (`mobile-modal-ux` Rule #11)
  useEffect(() => {
    const id = editPartner?.id || null
    if (id && prevEditPartnerIdRef.current !== id) {
      setEditStatus(editPartner!.status)
      setEditSchemeId(editPartner!.scheme_id || '')
      setEditOverrideType(editPartner!.custom_commission_type || '')
      setEditOverrideValue(
        editPartner!.custom_commission_value !== null && editPartner!.custom_commission_value !== undefined
          ? String(editPartner!.custom_commission_value)
          : ''
      )
      setEditMinPayout(
        editPartner!.custom_min_payout_amount !== null && editPartner!.custom_min_payout_amount !== undefined
          ? String(editPartner!.custom_min_payout_amount)
          : ''
      )
      setEditCode(editPartner!.referral_code || '')
      setEditNotes(editPartner!.notes || '')
    }
    prevEditPartnerIdRef.current = id
  }, [editPartner])

  useEffect(() => {
    const id = walletPartner?.id || null
    if (id && prevWalletPartnerIdRef.current !== id) {
      setWalletEntryType('bonus')
      setWalletAmount('')
      setWalletDesc('')
    }
    prevWalletPartnerIdRef.current = id
  }, [walletPartner])

  useEffect(() => {
    const isTransitionToOpen = isSchemeModalOpen && !prevSchemeOpenRef.current
    prevSchemeOpenRef.current = isSchemeModalOpen
    if (!isTransitionToOpen) return

    if (editingScheme) {
      setSchemeName(editingScheme.name)
      setSchemeDesc(editingScheme.description || '')
      setSchemeType(editingScheme.commission_type)
      setSchemeValue(String(editingScheme.commission_value))
      setSchemeFirstType(editingScheme.first_payment_type || 'percentage')
      setSchemeFirstValue(
        editingScheme.first_payment_value !== null && editingScheme.first_payment_value !== undefined
          ? String(editingScheme.first_payment_value)
          : ''
      )
      setSchemeDuration(
        editingScheme.recurring_duration_months !== null && editingScheme.recurring_duration_months !== undefined
          ? String(editingScheme.recurring_duration_months)
          : ''
      )
      setSchemeHoldingDays(String(editingScheme.holding_days ?? 0))
      setSchemeMinPayout(String(editingScheme.min_payout_amount ?? 100000))
      setSchemeIsActive(editingScheme.is_active)
      setSchemeIsDefault(editingScheme.is_default)
      const tiers = Array.isArray(editingScheme.tiers_json) ? editingScheme.tiers_json : []
      setSchemeTiersText(
        tiers.length > 0
          ? tiers.map((t) => `${t.min_active_referrals}:${t.rate}:${t.label || ''}`).join('\n')
          : '0:10:Starter\n10:15:Silver\n25:20:Gold'
      )
    } else {
      setSchemeName('')
      setSchemeDesc('')
      setSchemeType('percentage')
      setSchemeValue('10')
      setSchemeFirstType('percentage')
      setSchemeFirstValue('')
      setSchemeDuration('')
      setSchemeHoldingDays('0')
      setSchemeMinPayout('100000')
      setSchemeIsActive(true)
      setSchemeIsDefault(false)
      setSchemeTiersText('0:10:Starter\n10:15:Silver\n25:20:Gold')
    }
  }, [isSchemeModalOpen, editingScheme])

  useEffect(() => {
    const key = actionPayout ? `${actionPayout.item.id}:${actionPayout.mode}` : null
    if (key && prevActionPayoutKeyRef.current !== key) {
      setTransferRef('')
      setPayoutAdminNotes('')
    }
    prevActionPayoutKeyRef.current = key
  }, [actionPayout])

  const handleSavePartner = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!editPartner || savingPartner) return
    setSavingPartner(true)
    setErrorMsg(null)
    try {
      const res = await fetch('/api/platform/partner/members', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: editPartner.id,
          status: editStatus,
          scheme_id: editSchemeId || null,
          custom_commission_type: editOverrideType || null,
          custom_commission_value: editOverrideType ? Number(editOverrideValue || 0) : null,
          custom_min_payout_amount: editMinPayout === '' ? null : Number(editMinPayout),
          referral_code: editCode.trim().toUpperCase(),
          notes: editNotes.trim() || null,
        }),
      })
      const json = await res.json().catch(() => null)
      if (!res.ok) throw new Error(json?.error || 'Gagal menyimpan perubahan partner.')
      setEditPartner(null)
      setNoticeMsg('Pengaturan partner berhasil diperbarui.')
      await loadAll()
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Gagal memperbarui partner.')
    } finally {
      setSavingPartner(false)
    }
  }

  const handlePostWalletEntry = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!walletPartner || savingWallet) return
    setSavingWallet(true)
    setErrorMsg(null)
    try {
      const res = await fetch('/api/platform/partner/members', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          partner_id: walletPartner.id,
          entry_type: walletEntryType,
          amount: Math.round(Number(walletAmount)),
          description: walletDesc.trim(),
        }),
      })
      const json = await res.json().catch(() => null)
      if (!res.ok) throw new Error(json?.error || 'Gagal memposting mutasi dompet.')
      setWalletPartner(null)
      setNoticeMsg('Mutasi Wallet Ledger berhasil diposting secara atomik.')
      await loadAll()
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Gagal memposting mutasi dompet.')
    } finally {
      setSavingWallet(false)
    }
  }

  const handleSaveScheme = async (e: React.FormEvent) => {
    e.preventDefault()
    if (savingScheme) return
    setSavingScheme(true)
    setErrorMsg(null)
    try {
      const tiersJson: CommissionTier[] =
        schemeType === 'tiered'
          ? schemeTiersText
              .split('\n')
              .map((line) => line.trim())
              .filter(Boolean)
              .map((line) => {
                const [minStr, rateStr, label] = line.split(':')
                return {
                  min_active_referrals: Math.max(0, Math.floor(Number(minStr) || 0)),
                  rate: Math.max(0, Number(rateStr) || 0),
                  label: label?.trim() || undefined,
                }
              })
          : []

      const method = editingScheme ? 'PATCH' : 'POST'
      const res = await fetch('/api/platform/partner/schemes', {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...(editingScheme ? { id: editingScheme.id } : {}),
          name: schemeName.trim(),
          description: schemeDesc.trim() || null,
          commission_type: schemeType,
          commission_value: Number(schemeValue || 0),
          first_payment_type: schemeFirstValue === '' ? null : schemeFirstType,
          first_payment_value: schemeFirstValue === '' ? null : Number(schemeFirstValue),
          tiers_json: tiersJson,
          recurring_duration_months: schemeDuration === '' ? null : Number(schemeDuration),
          holding_days: Number(schemeHoldingDays || 0),
          min_payout_amount: Number(schemeMinPayout || 0),
          is_active: schemeIsActive,
          is_default: schemeIsDefault,
        }),
      })
      const json = await res.json().catch(() => null)
      if (!res.ok) throw new Error(json?.error || 'Gagal menyimpan skema komisi.')
      setIsSchemeModalOpen(false)
      setEditingScheme(null)
      setNoticeMsg(`Skema komisi "${schemeName.trim()}" berhasil disimpan.`)
      await loadAll()
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Gagal menyimpan skema komisi.')
    } finally {
      setSavingScheme(false)
    }
  }

  const handleProcessPayout = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!actionPayout || processingPayout) return
    setProcessingPayout(true)
    setErrorMsg(null)
    try {
      const res = await fetch('/api/platform/partner/payouts', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: actionPayout.item.id,
          action: actionPayout.mode,
          transfer_reference: transferRef.trim() || null,
          admin_notes: payoutAdminNotes.trim() || null,
        }),
      })
      const json = await res.json().catch(() => null)
      if (!res.ok) throw new Error(json?.error || 'Gagal memproses payout.')
      setActionPayout(null)
      setNoticeMsg(
        actionPayout.mode === 'paid'
          ? 'Penarikan berhasil ditandai Sudah Ditransfer.'
          : 'Penarikan ditolak dan saldo otomatis dikembalikan ke Wallet Ledger partner.'
      )
      await loadAll()
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Gagal memproses penarikan.')
    } finally {
      setProcessingPayout(false)
    }
  }

  const handleSaveAttributionSettings = async (e: React.FormEvent) => {
    e.preventDefault()
    if (savingSettings) return
    setSavingSettings(true)
    setErrorMsg(null)
    try {
      const res = await fetch('/api/platform/partner/settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(settings),
      })
      const json = await res.json().catch(() => null)
      if (!res.ok) throw new Error(json?.error || 'Gagal menyimpan kebijakan atribusi.')
      setNoticeMsg('Kebijakan atribusi & pengaturan partner berhasil diperbarui secara live.')
      await loadAll()
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Gagal menyimpan pengaturan.')
    } finally {
      setSavingSettings(false)
    }
  }

  const filteredPartners = partners.filter((p) => {
    const q = searchPartner.trim().toLowerCase()
    if (!q) return true
    return (
      (p.partnerName || '').toLowerCase().includes(q) ||
      (p.partnerEmail || '').toLowerCase().includes(q) ||
      (p.referral_code || '').toLowerCase().includes(q)
    )
  })

  const requestedPayoutsCount = payouts.filter((p) => p.status === 'requested').length

  if (migrationPending) {
    return (
      <div className="rounded-xl border border-amber-300 bg-amber-50 p-6 space-y-2">
        <h3 className="text-sm font-extrabold text-amber-950">🛠️ Migrasi SQL Tahap 2 Belum Dijalankan</h3>
        <p className="text-xs text-amber-900 leading-relaxed">
          Jalankan file migrasi <code className="font-mono font-bold">supabase/migrations/20261229100000_create_partner_affiliate_system.sql</code> di Supabase SQL Editor untuk mengaktifkan Portal Partner & Append-Only Wallet Ledger.
        </p>
      </div>
    )
  }

  return (
    <div className="w-full max-w-full min-w-0 space-y-5">
      {errorMsg && (
        <div className="rounded-xl border border-rose-300 bg-rose-50 px-4 py-3 text-xs font-semibold text-rose-800">
          ⚠️ {errorMsg}
        </div>
      )}
      {noticeMsg && (
        <div className="rounded-xl border border-emerald-300 bg-emerald-50 px-4 py-3 text-xs font-semibold text-emerald-800 flex items-center justify-between gap-2">
          <span>✓ {noticeMsg}</span>
          <button type="button" onClick={() => setNoticeMsg(null)} className="text-emerald-700 font-bold">
            ✕
          </button>
        </div>
      )}

      {/* 4 Summary KPI Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
        <div className="bg-white border border-slate-200/90 rounded-xl p-5 shadow-2xs min-w-0 overflow-hidden">
          <div className="text-[11px] font-bold uppercase tracking-wider text-slate-500">Total Partner Aktif</div>
          <div className="mt-2 text-xl 2xl:text-2xl font-black text-slate-900 tabular-nums truncate">
            {summary.activePartners}{' '}
            <span className="text-xs font-bold text-slate-400">/ {summary.totalPartners}</span>
          </div>
          <div className="text-[11px] text-slate-500 mt-1 truncate">
            Referral: {summary.paidReferrals} bayar / {summary.totalReferrals} daftar
          </div>
        </div>

        <div className="bg-white border border-slate-200/90 rounded-xl p-5 shadow-2xs min-w-0 overflow-hidden">
          <div className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
            Kewajiban Dompet Partner
          </div>
          <div
            title={formatIDR(summary.totalWalletLiability)}
            className="mt-2 text-xl 2xl:text-2xl font-black text-blue-700 tabular-nums truncate"
          >
            {formatIDR(summary.totalWalletLiability)}
          </div>
          <div className="text-[11px] text-slate-500 mt-1 truncate">
            Holding tertahan: {formatIDR(summary.totalPendingHolding)}
          </div>
        </div>

        <div className="bg-white border border-slate-200/90 rounded-xl p-5 shadow-2xs min-w-0 overflow-hidden">
          <div className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
            Total Payout Dicairkan
          </div>
          <div
            title={formatIDR(summary.totalPaidOut)}
            className="mt-2 text-xl 2xl:text-2xl font-black text-emerald-700 tabular-nums truncate"
          >
            {formatIDR(summary.totalPaidOut)}
          </div>
          <div className="text-[11px] text-slate-500 mt-1 truncate">
            Antrean menunggu: {requestedPayoutsCount} ajuan
          </div>
        </div>

        <div className="bg-white border border-slate-200/90 rounded-xl p-5 shadow-2xs min-w-0 overflow-hidden">
          <div className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
            Audit Paritas Wallet Ledger
          </div>
          <div
            className={`mt-2 text-xl 2xl:text-2xl font-black tabular-nums truncate ${
              summary.walletDiscrepancyCount === 0 ? 'text-emerald-700' : 'text-rose-600'
            }`}
          >
            {summary.walletDiscrepancyCount === 0 ? '✓ 0 Selisih' : `⚠️ ${summary.walletDiscrepancyCount} Anomali`}
          </div>
          <div className="text-[11px] text-slate-500 mt-1 truncate">
            Mode: {settings.attribution_model === 'first_touch' ? 'First-Touch' : 'Last-Touch'} • {settings.cookie_window_days}h
          </div>
        </div>
      </div>

      {/* Sub-tab Navigation Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="inline-flex flex-wrap items-center gap-1.5 rounded-xl border border-slate-200 bg-white p-1.5 shadow-2xs">
          {(
            [
              { id: 'members', label: '👥 Partner & Referral' },
              { id: 'payouts', label: `🏦 Penarikan & Ledger${requestedPayoutsCount > 0 ? ` (${requestedPayoutsCount})` : ''}` },
              { id: 'schemes', label: '💎 Skema Komisi Custom' },
              { id: 'attribution', label: '🧭 Kebijakan Atribusi' },
            ] as const
          ).map((t) => (
            <button
              key={t.id}
              type="button"
              onClick={() => setSubTab(t.id)}
              className={`px-3.5 py-2 rounded-lg text-xs font-bold transition ${
                subTab === t.id
                  ? 'bg-blue-600 text-white shadow-2xs'
                  : 'text-slate-600 hover:bg-slate-100 hover:text-slate-900'
              }`}
            >
              {t.label}
            </button>
          ))}
        </div>
        <button
          type="button"
          onClick={() => void loadAll()}
          disabled={loading}
          className="px-3.5 py-2 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-xs font-bold text-slate-700"
        >
          {loading ? 'Memuat...' : '🔄 Muat Ulang'}
        </button>
      </div>

      {/* ── SUB-TAB 1: MEMBERS & REFERRALS ──────────────────────────────── */}
      {subTab === 'members' && (
        <div className="space-y-5">
          <div className="bg-white border border-slate-200/90 rounded-xl shadow-2xs overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-100 flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="text-sm font-extrabold text-slate-900">
                  Daftar Partner ({filteredPartners.length})
                </h3>
                <p className="text-xs text-slate-500 mt-0.5">
                  Atur skema komisi, override tarif per partner, status, atau posting bonus/penyesuaian Wallet Ledger.
                </p>
              </div>
              <input
                type="search"
                value={searchPartner}
                onChange={(e) => setSearchPartner(e.target.value)}
                placeholder="Cari nama, email, atau kode..."
                className="px-3.5 py-2 rounded-lg border border-slate-200 bg-slate-50 text-xs w-full sm:w-64 outline-none focus:bg-white focus:border-blue-600"
              />
            </div>

            <div className="overflow-x-auto">
              <table className="w-full min-w-[900px] text-left">
                <thead>
                  <tr className="bg-slate-50 border-b border-slate-200 text-[11px] font-bold uppercase tracking-wider text-slate-500">
                    <th className="py-3.5 px-5">Partner</th>
                    <th className="py-3.5 px-4">Kode & Status</th>
                    <th className="py-3.5 px-4">Skema / Override</th>
                    <th className="py-3.5 px-4 text-right">Referral</th>
                    <th className="py-3.5 px-4 text-right">Saldo Dompet</th>
                    <th className="py-3.5 px-5 text-right">Aksi</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 text-xs">
                  {filteredPartners.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="py-10 text-center text-slate-500">
                        Belum ada partner terdaftar.
                      </td>
                    </tr>
                  ) : (
                    filteredPartners.map((p) => (
                      <tr key={p.id} className="hover:bg-slate-50/70">
                        <td className="py-3.5 px-5">
                          <div className="font-bold text-slate-900">{p.partnerName}</div>
                          <div className="text-[11px] text-slate-500">{p.partnerEmail}</div>
                        </td>
                        <td className="py-3.5 px-4">
                          <div className="font-mono font-extrabold text-slate-900">{p.referral_code}</div>
                          <span
                            className={`inline-block mt-1 px-2 py-0.5 rounded-md border text-[10px] font-bold ${
                              p.status === 'active'
                                ? 'bg-emerald-50 border-emerald-200 text-emerald-700'
                                : 'bg-rose-50 border-rose-200 text-rose-700'
                            }`}
                          >
                            {p.status === 'active' ? 'Aktif' : 'Ditangguhkan'}
                          </span>
                        </td>
                        <td className="py-3.5 px-4">
                          <div className="font-semibold text-slate-800">
                            {p.schemeName}
                            {p.schemeIsLegacy && (
                              <span className="ml-1.5 px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 text-[10px] font-bold">
                                Legacy
                              </span>
                            )}
                          </div>
                          {p.custom_commission_type && p.custom_commission_value !== null && (
                            <div className="text-[11px] font-bold text-blue-700 mt-0.5">
                              Override:{' '}
                              {p.custom_commission_type === 'fixed'
                                ? formatIDR(p.custom_commission_value)
                                : `${p.custom_commission_value}%`}
                            </div>
                          )}
                        </td>
                        <td className="py-3.5 px-4 text-right tabular-nums">
                          <div className="font-bold text-slate-900">
                            {p.paidReferrals} / {p.totalReferrals}
                          </div>
                          {p.assistedByAdReferrals > 0 && (
                            <div className="text-[10px] text-amber-700">
                              {p.assistedByAdReferrals} via bantuan iklan
                            </div>
                          )}
                        </td>
                        <td className="py-3.5 px-4 text-right tabular-nums">
                          <div
                            className={`font-extrabold ${
                              p.wallet_balance < 0 ? 'text-rose-600' : 'text-emerald-700'
                            }`}
                          >
                            {formatIDR(p.wallet_balance)}
                          </div>
                          <div className="text-[10px] text-slate-500">
                            Holding: {formatIDR(p.pendingHolding)}
                          </div>
                        </td>
                        <td className="py-3.5 px-5 text-right whitespace-nowrap space-x-1.5">
                          <button
                            type="button"
                            onClick={() => setWalletPartner(p)}
                            className="px-2.5 py-1.5 rounded-lg border border-blue-200 bg-blue-50 hover:bg-blue-100 text-blue-700 text-[11px] font-bold"
                          >
                            + Dompet
                          </button>
                          <button
                            type="button"
                            onClick={() => setEditPartner(p)}
                            className="px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 text-[11px] font-bold"
                          >
                            Kelola
                          </button>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {/* Referral & Paid Ads Attribution Audit Table */}
          <div className="bg-white border border-slate-200/90 rounded-xl shadow-2xs overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-100">
              <h3 className="text-sm font-extrabold text-slate-900">
                Audit Atribusi Referral & Iklan Internal (Terbaru)
              </h3>
              <p className="text-xs text-slate-500 mt-0.5">
                Memantau secara transparan apakah pendaftar datang langsung dari affiliate atau sempat tersentuh iklan internal (UTM).
              </p>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[820px] text-left">
                <thead>
                  <tr className="bg-slate-50 border-b border-slate-200 text-[11px] font-bold uppercase tracking-wider text-slate-500">
                    <th className="py-3 px-5">Waktu Daftar</th>
                    <th className="py-3 px-4">Klien Terdaftar</th>
                    <th className="py-3 px-4">Partner</th>
                    <th className="py-3 px-4">Kanal Atribusi & UTM</th>
                    <th className="py-3 px-5">Konversi</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 text-xs">
                  {recentReferrals.length === 0 ? (
                    <tr>
                      <td colSpan={5} className="py-8 text-center text-slate-500">
                        Belum ada atribusi referral tercatat.
                      </td>
                    </tr>
                  ) : (
                    recentReferrals.map((r) => (
                      <tr key={r.id} className="hover:bg-slate-50/70">
                        <td className="py-3 px-5 text-slate-600 whitespace-nowrap">
                          {formatDateTimeID(r.created_at)}
                        </td>
                        <td className="py-3 px-4">
                          <div className="font-bold text-slate-900">{r.referredName}</div>
                          <div className="text-[11px] text-slate-500">{r.referredEmail}</div>
                        </td>
                        <td className="py-3 px-4 font-semibold text-slate-800">{r.partnerLabel}</td>
                        <td className="py-3 px-4">
                          <span
                            className={`inline-block px-2 py-0.5 rounded-md border text-[10px] font-bold ${
                              r.attribution_channel === 'affiliate_assisted_by_ad'
                                ? 'bg-amber-50 border-amber-200 text-amber-800'
                                : 'bg-blue-50 border-blue-200 text-blue-700'
                            }`}
                          >
                            {r.attribution_channel === 'affiliate_assisted_by_ad'
                              ? 'Affiliate + Bantuan Iklan'
                              : 'Affiliate Langsung'}
                          </span>
                          {(r.utm_source || r.utm_medium || r.utm_campaign) && (
                            <div className="text-[10px] text-slate-500 mt-1 font-mono">
                              {[r.utm_source, r.utm_medium, r.utm_campaign].filter(Boolean).join(' / ')}
                            </div>
                          )}
                        </td>
                        <td className="py-3 px-5">
                          {r.first_paid_at ? (
                            <span className="px-2 py-0.5 rounded-md bg-emerald-50 border border-emerald-200 text-emerald-700 text-[10px] font-bold">
                              ✓ Sudah Bayar
                            </span>
                          ) : (
                            <span className="text-[11px] text-slate-400">Trial / Belum bayar</span>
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

      {/* ── SUB-TAB 2: PAYOUTS & GLOBAL WALLET LEDGER ───────────────────── */}
      {subTab === 'payouts' && (
        <div className="space-y-5">
          <div className="bg-white border border-slate-200/90 rounded-xl shadow-2xs overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-100">
              <h3 className="text-sm font-extrabold text-slate-900">
                Antrean & Riwayat Penarikan Partner ({payouts.length})
              </h3>
              <p className="text-xs text-slate-500 mt-0.5">
                Menandai Dibayar mengunci transaksi; Menolak otomatis mengembalikan saldo ke Wallet Ledger partner via Atomic RPC.
              </p>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[860px] text-left">
                <thead>
                  <tr className="bg-slate-50 border-b border-slate-200 text-[11px] font-bold uppercase tracking-wider text-slate-500">
                    <th className="py-3.5 px-5">Tanggal Ajuan</th>
                    <th className="py-3.5 px-4">Partner</th>
                    <th className="py-3.5 px-4">Rekening Tujuan</th>
                    <th className="py-3.5 px-4 text-right">Nominal</th>
                    <th className="py-3.5 px-4">Status</th>
                    <th className="py-3.5 px-5 text-right">Aksi</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 text-xs">
                  {payouts.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="py-10 text-center text-slate-500">
                        Belum ada permintaan penarikan.
                      </td>
                    </tr>
                  ) : (
                    payouts.map((p) => (
                      <tr key={p.id} className="hover:bg-slate-50/70">
                        <td className="py-3.5 px-5 text-slate-600 whitespace-nowrap">
                          {formatDateTimeID(p.requested_at)}
                        </td>
                        <td className="py-3.5 px-4">
                          <div className="font-bold text-slate-900">{p.partnerName}</div>
                          <div className="text-[11px] text-slate-500 font-mono">{p.referralCode}</div>
                        </td>
                        <td className="py-3.5 px-4">
                          <div className="font-bold text-slate-900">
                            {p.bank_name_snapshot} • {p.bank_account_number_snapshot}
                          </div>
                          <div className="text-[11px] text-slate-500">a.n. {p.bank_account_holder_snapshot}</div>
                        </td>
                        <td className="py-3.5 px-4 text-right font-extrabold tabular-nums text-slate-900">
                          {formatIDR(p.amount)}
                        </td>
                        <td className="py-3.5 px-4">
                          {p.status === 'requested' ? (
                            <span className="px-2.5 py-0.5 rounded-md bg-amber-50 border border-amber-200 text-amber-800 text-[10px] font-bold">
                              ⏳ Menunggu
                            </span>
                          ) : p.status === 'paid' ? (
                            <div>
                              <span className="px-2.5 py-0.5 rounded-md bg-emerald-50 border border-emerald-200 text-emerald-700 text-[10px] font-bold">
                                ✓ Dibayar
                              </span>
                              {p.transfer_reference && (
                                <div className="text-[10px] font-mono text-slate-500 mt-1">
                                  Ref: {p.transfer_reference}
                                </div>
                              )}
                            </div>
                          ) : (
                            <span className="px-2.5 py-0.5 rounded-md bg-rose-50 border border-rose-200 text-rose-700 text-[10px] font-bold">
                              ✕ Ditolak
                            </span>
                          )}
                        </td>
                        <td className="py-3.5 px-5 text-right whitespace-nowrap space-x-1.5">
                          {p.status === 'requested' ? (
                            <>
                              <button
                                type="button"
                                onClick={() => setActionPayout({ item: p, mode: 'paid' })}
                                className="px-2.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-[11px] font-bold"
                              >
                                ✓ Dibayar
                              </button>
                              <button
                                type="button"
                                onClick={() => setActionPayout({ item: p, mode: 'rejected' })}
                                className="px-2.5 py-1.5 rounded-lg border border-rose-200 bg-rose-50 hover:bg-rose-100 text-rose-700 text-[11px] font-bold"
                              >
                                Tolak
                              </button>
                            </>
                          ) : (
                            <span className="text-[11px] text-slate-400">
                              {formatDateTimeID(p.processed_at)}
                            </span>
                          )}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {/* Global Append-Only Wallet Ledger Audit Feed */}
          <div className="bg-white border border-slate-200/90 rounded-xl shadow-2xs overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-100">
              <h3 className="text-sm font-extrabold text-slate-900">
                Buku Mutasi Dompet Global (Append-Only Wallet Ledger)
              </h3>
            </div>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[820px] text-left">
                <thead>
                  <tr className="bg-slate-50 border-b border-slate-200 text-[11px] font-bold uppercase tracking-wider text-slate-500">
                    <th className="py-3 px-5">Waktu</th>
                    <th className="py-3 px-4">Partner</th>
                    <th className="py-3 px-4">Tipe</th>
                    <th className="py-3 px-4">Keterangan</th>
                    <th className="py-3 px-4 text-right">Nominal</th>
                    <th className="py-3 px-5 text-right">Saldo Akhir</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 text-xs">
                  {recentLedger.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="py-8 text-center text-slate-500">
                        Belum ada mutasi dompet tercatat.
                      </td>
                    </tr>
                  ) : (
                    recentLedger.map((l) => (
                      <tr key={l.id} className="hover:bg-slate-50/70">
                        <td className="py-3 px-5 text-slate-600 whitespace-nowrap">
                          {formatDateTimeID(l.created_at)}
                        </td>
                        <td className="py-3 px-4">
                          <div className="font-bold text-slate-900">{l.partnerName}</div>
                          <div className="text-[10px] font-mono text-slate-500">{l.referralCode}</div>
                        </td>
                        <td className="py-3 px-4 font-mono text-[11px] text-slate-700">{l.entry_type}</td>
                        <td className="py-3 px-4 text-slate-700">{l.description}</td>
                        <td
                          className={`py-3 px-4 text-right font-extrabold tabular-nums whitespace-nowrap ${
                            l.amount >= 0 ? 'text-emerald-700' : 'text-rose-600'
                          }`}
                        >
                          {formatSignedIDR(l.amount)}
                        </td>
                        <td className="py-3 px-5 text-right font-bold tabular-nums text-slate-900 whitespace-nowrap">
                          {formatIDR(l.balance_after)}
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

      {/* ── SUB-TAB 3: CUSTOM COMMISSION SCHEMES ────────────────────────── */}
      {subTab === 'schemes' && (
        <div className="bg-white border border-slate-200/90 rounded-xl shadow-2xs overflow-hidden">
          <div className="px-5 py-4 border-b border-slate-100 flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="text-sm font-extrabold text-slate-900">
                Skema Komisi Custom & Grandfathering ({schemes.length})
              </h3>
              <p className="text-xs text-slate-500 mt-0.5">
                Menonaktifkan skema hanya menutup pendaftaran baru—partner lama tetap menikmati skema (Legacy) secara aman.
              </p>
            </div>
            <button
              type="button"
              onClick={() => {
                setEditingScheme(null)
                setIsSchemeModalOpen(true)
              }}
              className="px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold"
            >
              + Buat Skema Komisi
            </button>
          </div>

          <div className="divide-y divide-slate-100">
            {schemes.map((s) => (
              <div key={s.id} className="p-5 flex flex-wrap items-center justify-between gap-4">
                <div className="space-y-1 min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-extrabold text-sm text-slate-900">{s.name}</span>
                    {s.is_default && (
                      <span className="px-2 py-0.5 rounded-full bg-blue-100 text-blue-800 text-[10px] font-extrabold">
                        Default Baru
                      </span>
                    )}
                    <span
                      className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                        s.is_active ? 'bg-emerald-50 text-emerald-700' : 'bg-amber-100 text-amber-800'
                      }`}
                    >
                      {s.is_active ? 'Aktif' : 'Legacy / Nonaktif'}
                    </span>
                  </div>
                  <div className="text-xs text-slate-600">
                    Tipe: <strong>{s.commission_type}</strong> • Nilai:{' '}
                    <strong>
                      {s.commission_type === 'fixed' ? formatIDR(s.commission_value) : `${s.commission_value}%`}
                    </strong>{' '}
                    • Durasi:{' '}
                    <strong>
                      {s.recurring_duration_months ? `${s.recurring_duration_months} bulan` : 'Selamanya (Lifetime)'}
                    </strong>{' '}
                    • Holding: <strong>{s.holding_days} hari</strong> • Min Payout:{' '}
                    <strong>{formatIDR(s.min_payout_amount)}</strong>
                  </div>
                  {s.description && <p className="text-xs text-slate-500">{s.description}</p>}
                </div>
                <div className="flex items-center gap-3 shrink-0">
                  <div className="text-right text-xs">
                    <div className="font-bold text-slate-900">{s.partnerCount} Partner</div>
                    <div className="text-[11px] text-slate-500">{s.activePartnerCount} aktif</div>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setEditingScheme(s)
                      setIsSchemeModalOpen(true)
                    }}
                    className="px-3.5 py-2 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-xs font-bold text-slate-700"
                  >
                    Edit
                  </button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* ── SUB-TAB 4: ATTRIBUTION POLICY ───────────────────────────────── */}
      {subTab === 'attribution' && (
        <form
          onSubmit={handleSaveAttributionSettings}
          className="max-w-2xl bg-white border border-slate-200/90 rounded-xl shadow-2xs overflow-hidden"
        >
          <div className="px-5 py-4 border-b border-slate-100">
            <h3 className="text-sm font-extrabold text-slate-900">
              Kebijakan Atribusi Klik, Antar-Affiliate & Iklan Internal
            </h3>
            <p className="text-xs text-slate-500 mt-0.5">
              Perubahan langsung berlaku secara real-time saat pendaftaran baru tanpa perlu ubah kode.
            </p>
          </div>
          <div className="p-5 space-y-5 text-xs">
            <div>
              <label className="block font-bold text-slate-800 mb-2">
                1. Model Atribusi Antar-Affiliate (Sebelum Daftar)
              </label>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {(
                  [
                    {
                      val: 'last_touch',
                      title: 'Last-Touch (Standar Industri)',
                      desc: 'Klik affiliate terakhir sebelum daftar yang mendapatkan komisi.',
                    },
                    {
                      val: 'first_touch',
                      title: 'First-Touch',
                      desc: 'Klik affiliate pertama dalam periode cookie yang dipertahankan.',
                    },
                  ] as const
                ).map((opt) => (
                  <button
                    key={opt.val}
                    type="button"
                    onClick={() => setSettings((s) => ({ ...s, attribution_model: opt.val }))}
                    className={`p-3.5 rounded-xl border text-left transition ${
                      settings.attribution_model === opt.val
                        ? 'border-blue-600 bg-blue-50/70 ring-1 ring-blue-600'
                        : 'border-slate-200 hover:bg-slate-50'
                    }`}
                  >
                    <div className="font-extrabold text-slate-900">{opt.title}</div>
                    <div className="text-[11px] text-slate-600 mt-1">{opt.desc}</div>
                  </button>
                ))}
              </div>
            </div>

            <div>
              <label className="block font-bold text-slate-800 mb-2">
                2. Kebijakan Iklan Internal Berbayar vs Affiliate
              </label>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <button
                  type="button"
                  onClick={() => setSettings((s) => ({ ...s, paid_ads_override: false }))}
                  className={`p-3.5 rounded-xl border text-left transition ${
                    !settings.paid_ads_override
                      ? 'border-blue-600 bg-blue-50/70 ring-1 ring-blue-600'
                      : 'border-slate-200 hover:bg-slate-50'
                  }`}
                >
                  <div className="font-extrabold text-slate-900">Affiliate Tetap Menang (Default)</div>
                  <div className="text-[11px] text-slate-600 mt-1">
                    Aman dari retargeting pixel. UTM iklan tetap dicatat di laporan. Gunakan <code className="font-mono font-bold">?ref=direct</code> di URL iklan tertentu jika tidak ingin dobel komisi.
                  </div>
                </button>
                <button
                  type="button"
                  onClick={() => setSettings((s) => ({ ...s, paid_ads_override: true }))}
                  className={`p-3.5 rounded-xl border text-left transition ${
                    settings.paid_ads_override
                      ? 'border-blue-600 bg-blue-50/70 ring-1 ring-blue-600'
                      : 'border-slate-200 hover:bg-slate-50'
                  }`}
                >
                  <div className="font-extrabold text-slate-900">Iklan Berbayar Menimpa Affiliate</div>
                  <div className="text-[11px] text-slate-600 mt-1">
                    Klik terakhir dari <code className="font-mono">utm_medium=cpc/paid/ads</code> atau <code className="font-mono">fbclid/gclid</code> yang datang setelah klik affiliate akan membatalkan atribusi affiliate.
                  </div>
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block font-bold text-slate-800 mb-1.5">
                  Durasi Cookie Atribusi (Hari)
                </label>
                <input
                  type="number"
                  min={1}
                  max={365}
                  value={settings.cookie_window_days}
                  onChange={(e) =>
                    setSettings((s) => ({ ...s, cookie_window_days: Math.max(1, Math.min(365, Number(e.target.value) || 90)) }))
                  }
                  className="w-full px-3.5 py-2.5 rounded-xl border border-slate-200 bg-slate-50 font-bold text-slate-900"
                />
              </div>
              <div>
                <label className="block font-bold text-slate-800 mb-1.5">
                  Minimal Penarikan Default (IDR)
                </label>
                <input
                  type="number"
                  min={0}
                  step={10000}
                  value={settings.default_min_payout_amount}
                  onChange={(e) =>
                    setSettings((s) => ({ ...s, default_min_payout_amount: Math.max(0, Number(e.target.value) || 0) }))
                  }
                  className="w-full px-3.5 py-2.5 rounded-xl border border-slate-200 bg-slate-50 font-bold text-slate-900"
                />
              </div>
            </div>

            <div className="pt-2">
              <button
                type="submit"
                disabled={savingSettings}
                className="px-5 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-bold text-xs disabled:opacity-50"
              >
                {savingSettings ? 'Menyimpan...' : 'Simpan Kebijakan Atribusi'}
              </button>
            </div>
          </div>
        </form>
      )}

      {/* ── MODAL 1: EDIT PARTNER ───────────────────────────────────────── */}
      <FullScreenModal
        isOpen={Boolean(editPartner)}
        onClose={() => setEditPartner(null)}
        title={`Kelola Partner: ${editPartner?.partnerName || ''}`}
        description={editPartner?.partnerEmail}
        desktopSize="md"
        footer={
          <div className="flex justify-end gap-2 w-full">
            <button
              type="button"
              onClick={() => setEditPartner(null)}
              className="px-4 py-2 rounded-xl border border-slate-200 text-xs font-bold"
            >
              Batal
            </button>
            <button
              type="submit"
              form="admin-edit-partner-form"
              disabled={savingPartner}
              className="px-5 py-2 rounded-xl bg-blue-600 text-white text-xs font-bold disabled:opacity-50"
            >
              {savingPartner ? 'Menyimpan...' : 'Simpan Perubahan'}
            </button>
          </div>
        }
      >
        <form id="admin-edit-partner-form" onSubmit={handleSavePartner} className="space-y-4 text-xs">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block font-bold text-slate-700 mb-1">Status Partner</label>
              <select
                value={editStatus}
                onChange={(e) => setEditStatus(e.target.value === 'suspended' ? 'suspended' : 'active')}
                className="w-full px-3 py-2.5 rounded-xl border border-slate-200 bg-slate-50 font-semibold"
              >
                <option value="active">Aktif</option>
                <option value="suspended">Ditangguhkan (Suspended)</option>
              </select>
            </div>
            <div>
              <label className="block font-bold text-slate-700 mb-1">Kode Referral</label>
              <input
                type="text"
                value={editCode}
                onChange={(e) => setEditCode(e.target.value.toUpperCase().replace(/[^A-Z0-9_-]/g, '').slice(0, 20))}
                className="w-full px-3 py-2.5 rounded-xl border border-slate-200 bg-slate-50 font-mono font-bold"
              />
            </div>
          </div>

          <div>
            <label className="block font-bold text-slate-700 mb-1">Skema Komisi Master</label>
            <select
              value={editSchemeId}
              onChange={(e) => setEditSchemeId(e.target.value)}
              className="w-full px-3 py-2.5 rounded-xl border border-slate-200 bg-slate-50 font-semibold"
            >
              <option value="">-- Gunakan Default --</option>
              {schemes.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name} {!s.is_active ? '(Legacy)' : ''}
                </option>
              ))}
            </select>
          </div>

          <div className="p-4 rounded-xl bg-blue-50/60 border border-blue-100 space-y-3">
            <div className="font-extrabold text-blue-900">Override Komisi Khusus Per-Partner (Opsional)</div>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block font-bold text-slate-700 mb-1">Tipe Override</label>
                <select
                  value={editOverrideType}
                  onChange={(e) =>
                    setEditOverrideType(
                      e.target.value === 'percentage' || e.target.value === 'fixed' ? e.target.value : ''
                    )
                  }
                  className="w-full px-3 py-2 rounded-lg border border-slate-200 bg-white font-semibold"
                >
                  <option value="">Ikuti Skema Master</option>
                  <option value="percentage">Persentase Khusus (%)</option>
                  <option value="fixed">Nominal Tetap Khusus (IDR)</option>
                </select>
              </div>
              <div>
                <label className="block font-bold text-slate-700 mb-1">
                  Nilai {editOverrideType === 'fixed' ? '(IDR)' : '(%)'}
                </label>
                <input
                  type="number"
                  min={0}
                  disabled={!editOverrideType}
                  value={editOverrideValue}
                  onChange={(e) => setEditOverrideValue(e.target.value)}
                  className="w-full px-3 py-2 rounded-lg border border-slate-200 bg-white font-bold disabled:opacity-50"
                />
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block font-bold text-slate-700 mb-1">Min. Penarikan Khusus (Kosong = Ikuti Skema)</label>
              <input
                type="number"
                min={0}
                value={editMinPayout}
                onChange={(e) => setEditMinPayout(e.target.value)}
                placeholder="Kosongkan untuk default"
                className="w-full px-3 py-2.5 rounded-xl border border-slate-200 bg-slate-50 font-bold"
              />
            </div>
            <div>
              <label className="block font-bold text-slate-700 mb-1">Catatan Internal Admin</label>
              <input
                type="text"
                value={editNotes}
                onChange={(e) => setEditNotes(e.target.value)}
                className="w-full px-3 py-2.5 rounded-xl border border-slate-200 bg-slate-50"
              />
            </div>
          </div>
        </form>
      </FullScreenModal>

      {/* ── MODAL 2: WALLET BONUS / ADJUSTMENT ──────────────────────────── */}
      <FullScreenModal
        isOpen={Boolean(walletPartner)}
        onClose={() => setWalletPartner(null)}
        title={`Mutasi Dompet: ${walletPartner?.partnerName || ''}`}
        description={`Saldo saat ini: ${formatIDR(walletPartner?.wallet_balance || 0)}`}
        desktopSize="sm"
        footer={
          <div className="flex justify-end gap-2 w-full">
            <button
              type="button"
              onClick={() => setWalletPartner(null)}
              className="px-4 py-2 rounded-xl border border-slate-200 text-xs font-bold"
            >
              Batal
            </button>
            <button
              type="submit"
              form="admin-wallet-entry-form"
              disabled={savingWallet}
              className="px-5 py-2 rounded-xl bg-blue-600 text-white text-xs font-bold disabled:opacity-50"
            >
              {savingWallet ? 'Memposting...' : 'Posting ke Wallet Ledger'}
            </button>
          </div>
        }
      >
        <form id="admin-wallet-entry-form" onSubmit={handlePostWalletEntry} className="space-y-4 text-xs">
          <div>
            <label className="block font-bold text-slate-700 mb-1">Jenis Mutasi</label>
            <select
              value={walletEntryType}
              onChange={(e) => setWalletEntryType(e.target.value === 'adjustment' ? 'adjustment' : 'bonus')}
              className="w-full px-3 py-2.5 rounded-xl border border-slate-200 bg-slate-50 font-semibold"
            >
              <option value="bonus">Bonus Partner (+ Kredit)</option>
              <option value="adjustment">Penyesuaian Manual (+ atau −)</option>
            </select>
          </div>
          <div>
            <label className="block font-bold text-slate-700 mb-1">
              Nominal IDR {walletEntryType === 'adjustment' ? '(gunakan minus - untuk potong saldo)' : '(positif)'}
            </label>
            <input
              type="number"
              required
              value={walletAmount}
              onChange={(e) => setWalletAmount(e.target.value)}
              placeholder={walletEntryType === 'bonus' ? '250000' : '-50000 atau 50000'}
              className="w-full px-3 py-2.5 rounded-xl border border-slate-200 bg-slate-50 font-bold"
            />
          </div>
          <div>
            <label className="block font-bold text-slate-700 mb-1">Keterangan / Alasan Audit (Wajib)</label>
            <input
              type="text"
              required
              value={walletDesc}
              onChange={(e) => setWalletDesc(e.target.value)}
              placeholder="Contoh: Bonus target 10 klien aktif bulan ini"
              className="w-full px-3 py-2.5 rounded-xl border border-slate-200 bg-slate-50"
            />
          </div>
        </form>
      </FullScreenModal>

      {/* ── MODAL 3: CREATE / EDIT COMMISSION SCHEME ────────────────────── */}
      <FullScreenModal
        isOpen={isSchemeModalOpen}
        onClose={() => {
          setIsSchemeModalOpen(false)
          setEditingScheme(null)
        }}
        title={editingScheme ? `Edit Skema: ${editingScheme.name}` : 'Buat Skema Komisi Custom'}
        desktopSize="md"
        footer={
          <div className="flex justify-end gap-2 w-full">
            <button
              type="button"
              onClick={() => {
                setIsSchemeModalOpen(false)
                setEditingScheme(null)
              }}
              className="px-4 py-2 rounded-xl border border-slate-200 text-xs font-bold"
            >
              Batal
            </button>
            <button
              type="submit"
              form="admin-scheme-form"
              disabled={savingScheme}
              className="px-5 py-2 rounded-xl bg-blue-600 text-white text-xs font-bold disabled:opacity-50"
            >
              {savingScheme ? 'Menyimpan...' : 'Simpan Skema'}
            </button>
          </div>
        }
      >
        <form id="admin-scheme-form" onSubmit={handleSaveScheme} className="space-y-4 text-xs">
          <div>
            <label className="block font-bold text-slate-700 mb-1">Nama Skema</label>
            <input
              type="text"
              required
              value={schemeName}
              onChange={(e) => setSchemeName(e.target.value)}
              placeholder="Contoh: VIP Agency — 20% Selamanya"
              className="w-full px-3 py-2.5 rounded-xl border border-slate-200 bg-slate-50 font-semibold"
            />
          </div>
          <div>
            <label className="block font-bold text-slate-700 mb-1">Deskripsi</label>
            <input
              type="text"
              value={schemeDesc}
              onChange={(e) => setSchemeDesc(e.target.value)}
              className="w-full px-3 py-2.5 rounded-xl border border-slate-200 bg-slate-50"
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block font-bold text-slate-700 mb-1">Tipe Komisi</label>
              <select
                value={schemeType}
                onChange={(e) =>
                  setSchemeType(
                    e.target.value === 'fixed' || e.target.value === 'tiered' ? e.target.value : 'percentage'
                  )
                }
                className="w-full px-3 py-2.5 rounded-xl border border-slate-200 bg-slate-50 font-semibold"
              >
                <option value="percentage">Persentase (%)</option>
                <option value="fixed">Nominal Tetap (IDR)</option>
                <option value="tiered">Bertingkat (Tiered %)</option>
              </select>
            </div>
            <div>
              <label className="block font-bold text-slate-700 mb-1">
                Nilai Dasar {schemeType === 'fixed' ? '(IDR)' : '(%)'}
              </label>
              <input
                type="number"
                min={0}
                required
                value={schemeValue}
                onChange={(e) => setSchemeValue(e.target.value)}
                className="w-full px-3 py-2.5 rounded-xl border border-slate-200 bg-slate-50 font-bold"
              />
            </div>
          </div>

          {schemeType === 'tiered' && (
            <div>
              <label className="block font-bold text-slate-700 mb-1">
                Daftar Tier (format per baris: <code className="font-mono">min_klien:persen:label</code>)
              </label>
              <textarea
                rows={4}
                value={schemeTiersText}
                onChange={(e) => setSchemeTiersText(e.target.value)}
                className="w-full px-3 py-2 rounded-xl border border-slate-200 bg-slate-50 font-mono text-xs"
              />
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block font-bold text-slate-700 mb-1">Tarif Khusus Pembayaran ke-1 (Opsional)</label>
              <div className="flex gap-2">
                <select
                  value={schemeFirstType}
                  onChange={(e) => setSchemeFirstType(e.target.value === 'fixed' ? 'fixed' : 'percentage')}
                  className="px-2.5 py-2 rounded-xl border border-slate-200 bg-slate-50 font-semibold"
                >
                  <option value="percentage">%</option>
                  <option value="fixed">IDR</option>
                </select>
                <input
                  type="number"
                  min={0}
                  value={schemeFirstValue}
                  onChange={(e) => setSchemeFirstValue(e.target.value)}
                  placeholder="Kosong = sama"
                  className="flex-1 px-3 py-2 rounded-xl border border-slate-200 bg-slate-50 font-bold"
                />
              </div>
            </div>
            <div>
              <label className="block font-bold text-slate-700 mb-1">
                Batas Durasi (Bulan — Kosong = Selamanya)
              </label>
              <input
                type="number"
                min={1}
                value={schemeDuration}
                onChange={(e) => setSchemeDuration(e.target.value)}
                placeholder="Kosong = Selamanya (Lifetime)"
                className="w-full px-3 py-2.5 rounded-xl border border-slate-200 bg-slate-50 font-bold"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label className="block font-bold text-slate-700 mb-1">Masa Holding (Hari, 0 = Langsung Cair)</label>
              <input
                type="number"
                min={0}
                value={schemeHoldingDays}
                onChange={(e) => setSchemeHoldingDays(e.target.value)}
                className="w-full px-3 py-2.5 rounded-xl border border-slate-200 bg-slate-50 font-bold"
              />
            </div>
            <div>
              <label className="block font-bold text-slate-700 mb-1">Minimal Penarikan (IDR)</label>
              <input
                type="number"
                min={0}
                value={schemeMinPayout}
                onChange={(e) => setSchemeMinPayout(e.target.value)}
                className="w-full px-3 py-2.5 rounded-xl border border-slate-200 bg-slate-50 font-bold"
              />
            </div>
          </div>

          <div className="flex flex-wrap gap-5 pt-1">
            <label className="inline-flex items-center gap-2 font-bold text-slate-700 cursor-pointer">
              <input
                type="checkbox"
                checked={schemeIsActive}
                onChange={(e) => {
                  setSchemeIsActive(e.target.checked)
                  if (!e.target.checked) setSchemeIsDefault(false)
                }}
              />
              <span>Aktif untuk Partner Baru (Nonaktif = Legacy Grandfathering)</span>
            </label>
            <label className="inline-flex items-center gap-2 font-bold text-slate-700 cursor-pointer">
              <input
                type="checkbox"
                checked={schemeIsDefault}
                disabled={!schemeIsActive}
                onChange={(e) => setSchemeIsDefault(e.target.checked)}
              />
              <span>Jadikan Skema Default</span>
            </label>
          </div>
        </form>
      </FullScreenModal>

      {/* ── MODAL 4: PROCESS PAYOUT ─────────────────────────────────────── */}
      <FullScreenModal
        isOpen={Boolean(actionPayout)}
        onClose={() => setActionPayout(null)}
        title={
          actionPayout?.mode === 'paid'
            ? 'Konfirmasi Transfer Penarikan Partner'
            : 'Tolak Penarikan & Kembalikan Saldo'
        }
        description={`${actionPayout?.item.partnerName || ''} • ${formatIDR(actionPayout?.item.amount || 0)}`}
        desktopSize="sm"
        footer={
          <div className="flex justify-end gap-2 w-full">
            <button
              type="button"
              onClick={() => setActionPayout(null)}
              className="px-4 py-2 rounded-xl border border-slate-200 text-xs font-bold"
            >
              Batal
            </button>
            <button
              type="submit"
              form="admin-payout-action-form"
              disabled={processingPayout}
              className={`px-5 py-2 rounded-xl text-white text-xs font-bold disabled:opacity-50 ${
                actionPayout?.mode === 'paid' ? 'bg-emerald-600 hover:bg-emerald-700' : 'bg-rose-600 hover:bg-rose-700'
              }`}
            >
              {processingPayout
                ? 'Memproses...'
                : actionPayout?.mode === 'paid'
                  ? '✓ Tandai Sudah Ditransfer'
                  : '✕ Tolak & Kembalikan Saldo'}
            </button>
          </div>
        }
      >
        <form id="admin-payout-action-form" onSubmit={handleProcessPayout} className="space-y-4 text-xs">
          {actionPayout && (
            <div className="p-3.5 rounded-xl bg-slate-50 border border-slate-200 space-y-1">
              <div className="font-extrabold text-slate-900">
                {actionPayout.item.bank_name_snapshot} • {actionPayout.item.bank_account_number_snapshot}
              </div>
              <div className="text-slate-600">a.n. {actionPayout.item.bank_account_holder_snapshot}</div>
              <div className="font-black text-base text-slate-900 pt-1">
                {formatIDR(actionPayout.item.amount)}
              </div>
            </div>
          )}

          {actionPayout?.mode === 'paid' && (
            <div>
              <label className="block font-bold text-slate-700 mb-1">Nomor Referensi / Bukti Transfer</label>
              <input
                type="text"
                value={transferRef}
                onChange={(e) => setTransferRef(e.target.value)}
                placeholder="Contoh: TRF-BCA-20261229-001"
                className="w-full px-3 py-2.5 rounded-xl border border-slate-200 bg-slate-50 font-mono"
              />
            </div>
          )}

          <div>
            <label className="block font-bold text-slate-700 mb-1">
              {actionPayout?.mode === 'paid' ? 'Catatan Admin (Opsional)' : 'Alasan Penolakan (Wajib)'}
            </label>
            <input
              type="text"
              required={actionPayout?.mode === 'rejected'}
              value={payoutAdminNotes}
              onChange={(e) => setPayoutAdminNotes(e.target.value)}
              placeholder={
                actionPayout?.mode === 'paid'
                  ? 'Ditransfer via BCA Bisnis'
                  : 'Contoh: Nomor rekening tidak valid, mohon perbarui rekening'
              }
              className="w-full px-3 py-2.5 rounded-xl border border-slate-200 bg-slate-50"
            />
          </div>
        </form>
      </FullScreenModal>
    </div>
  )
}
