"use client"

import { useState, useEffect, useCallback, useRef } from 'react'
import Link from 'next/link'
import { useUserContext } from '@/components/UserContext'
import { formatCurrencyIDR, invalidateAccountingReportCache } from '../utils'
import { formatDisplayDate } from '@/lib/timeUtils'
import { getBusinessTimezone } from '@/lib/localzone'

type TaxSummary = {
  sales_tax_payable_balance: number
  prepaid_tax_balance: number
  net_sales_tax_due: number
  period_operating_revenue: number
  period_ebt: number
  estimated_umkm_pph: number
  period_income_tax_recorded: number
}

type TaxRegime = 'none' | 'umkm_final' | 'corporate_31e' | 'corporate_22' | 'custom_ebt'

type PaymentAccount = {
  id: string
  code: string
  name: string
}

type TaxPaymentRow = {
  id: string
  document_number: string
  tax_category: 'sales_tax' | 'income_tax'
  tax_name: string
  period_month: string
  payment_date: string
  settlement_mode: 'cash_payment' | 'accrual_only'
  gross_tax_amount: number
  credit_offset_amount: number
  amount: number
  payment_method: string | null
  ntpn_reference: string | null
  notes: string | null
  status: 'active' | 'voided'
  void_reason: string | null
  created_at: string
}

type ModalPreset = {
  category: 'sales_tax' | 'income_tax'
  taxName: string
  grossAmount: number
  useOffset: boolean
}

function getCurrentMonthStr(tz: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  })
    .format(new Date())
    .slice(0, 7)
}

function getCurrentDateStr(tz: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: tz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date())
}

export default function AccountingTaxesPage() {
  const { activeBusiness, bizLoading } = useUserContext()
  const activeBizId = activeBusiness?.id || ''
  const activeTimezone = getBusinessTimezone(activeBusiness?.timezone)

  const [periodMonth, setPeriodMonth] = useState<string>(() => getCurrentMonthStr(activeTimezone))
  const [loading, setLoading] = useState<boolean>(true)
  const [migrationPending, setMigrationPending] = useState<boolean>(false)
  const [summary, setSummary] = useState<TaxSummary>({
    sales_tax_payable_balance: 0,
    prepaid_tax_balance: 0,
    net_sales_tax_due: 0,
    period_operating_revenue: 0,
    period_ebt: 0,
    estimated_umkm_pph: 0,
    period_income_tax_recorded: 0
  })
  const [taxRegime, setTaxRegime] = useState<TaxRegime>('umkm_final')
  const [customEbtRate, setCustomEbtRate] = useState<number>(17)
  const [defaultPrepaidAccId, setDefaultPrepaidAccId] = useState<string>('')
  const [paymentAccounts, setPaymentAccounts] = useState<PaymentAccount[]>([])
  const [payments, setPayments] = useState<TaxPaymentRow[]>([])
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; msg: string } | null>(null)

  // Remittance Modal State + One-Time Transition Guard
  const [payModalOpen, setPayModalOpen] = useState<boolean>(false)
  const [modalPreset, setModalPreset] = useState<ModalPreset | null>(null)
  const prevPayModalOpenRef = useRef<boolean>(false)

  const [formCategory, setFormCategory] = useState<'sales_tax' | 'income_tax'>('sales_tax')
  const [formTaxName, setFormTaxName] = useState<string>('PPN Masa')
  const [formPeriodMonth, setFormPeriodMonth] = useState<string>(periodMonth)
  const [formPaymentDate, setFormPaymentDate] = useState<string>(() => getCurrentDateStr(activeTimezone))
  const [formGrossAmount, setFormGrossAmount] = useState<string>('0')
  const [formUseOffset, setFormUseOffset] = useState<boolean>(false)
  const [formOffsetAmount, setFormOffsetAmount] = useState<string>('0')
  const [formSettlementMode, setFormSettlementMode] = useState<'cash_payment' | 'accrual_only'>('cash_payment')
  const [formPayAccId, setFormPayAccId] = useState<string>('')
  const [formNtpn, setFormNtpn] = useState<string>('')
  const [formNotes, setFormNotes] = useState<string>('')
  const [submitting, setSubmitting] = useState<boolean>(false)

  // Void Modal State + One-Time Transition Guard
  const [voidTarget, setVoidTarget] = useState<TaxPaymentRow | null>(null)
  const [voidReason, setVoidReason] = useState<string>('')
  const [voiding, setVoiding] = useState<boolean>(false)
  const prevVoidOpenRef = useRef<boolean>(false)

  // Body scroll lock for both modals
  useEffect(() => {
    const isAnyOpen = payModalOpen || Boolean(voidTarget)
    document.body.style.overflow = isAnyOpen ? 'hidden' : ''
    return () => {
      document.body.style.overflow = ''
    }
  }, [payModalOpen, voidTarget])

  const loadData = useCallback(async () => {
    if (!activeBizId) {
      setLoading(false)
      return
    }
    setLoading(true)
    try {
      const res = await fetch(
        `/api/accounting/taxes?business_id=${encodeURIComponent(activeBizId)}&period_month=${encodeURIComponent(periodMonth)}`
      )
      const json = await res.json().catch(() => null)
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || `Gagal memuat data pajak (Status: ${res.status})`)
      }
      setMigrationPending(Boolean(json.migration_pending))
      setSummary(json.summary)
      const prepaidList = Array.isArray(json.tax_accounts?.prepaid) ? json.tax_accounts.prepaid : []
      const activePrepaid =
        prepaidList.find((a: any) => Number(a.balance || 0) > 0) || prepaidList[0] || null
      setDefaultPrepaidAccId(activePrepaid?.id || '')
      setPaymentAccounts(Array.isArray(json.payment_accounts) ? json.payment_accounts : [])
      setPayments(Array.isArray(json.payments) ? json.payments : [])
    } catch (err: any) {
      setFeedback({ type: 'error', msg: err.message || 'Gagal memuat ringkasan pajak' })
    } finally {
      setLoading(false)
    }
  }, [activeBizId, periodMonth])

  useEffect(() => {
    if (!activeBizId || typeof window === 'undefined') return
    try {
      const savedRegime = localStorage.getItem(`su_tax_regime_${activeBizId}`) as TaxRegime | null
      if (
        savedRegime &&
        ['none', 'umkm_final', 'corporate_31e', 'corporate_22', 'custom_ebt'].includes(savedRegime)
      ) {
        setTaxRegime(savedRegime)
      } else {
        setTaxRegime('umkm_final')
      }
      const savedRate = Number(localStorage.getItem(`su_tax_custom_rate_${activeBizId}`))
      if (Number.isFinite(savedRate) && savedRate >= 0 && savedRate <= 100) {
        setCustomEbtRate(savedRate)
      }
    } catch {
      // ignore storage error
    }
  }, [activeBizId])

  useEffect(() => {
    if (!bizLoading && activeBizId) {
      loadData()
    } else if (!bizLoading && !activeBizId) {
      setLoading(false)
    }
  }, [bizLoading, activeBizId, loadData])

  // One-Time Transition Guard: Payment Modal
  useEffect(() => {
    if (payModalOpen && !prevPayModalOpenRef.current) {
      const preset = modalPreset || {
        category: 'sales_tax' as const,
        taxName: 'PPN Masa',
        grossAmount: Math.max(0, summary.sales_tax_payable_balance),
        useOffset: summary.prepaid_tax_balance > 0 && summary.sales_tax_payable_balance > 0
      }

      setFormCategory(preset.category)
      setFormTaxName(preset.taxName)
      setFormPeriodMonth(periodMonth)
      setFormPaymentDate(getCurrentDateStr(activeTimezone))
      setFormGrossAmount(String(Math.max(0, Math.round(preset.grossAmount))))
      const maxOffset = Math.min(
        Math.max(0, Math.round(preset.grossAmount)),
        Math.max(0, Math.round(summary.prepaid_tax_balance))
      )
      setFormUseOffset(Boolean(preset.useOffset && maxOffset > 0))
      setFormOffsetAmount(preset.useOffset && maxOffset > 0 ? String(maxOffset) : '0')
      setFormSettlementMode('cash_payment')
      setFormPayAccId(paymentAccounts[0]?.id || '')
      setFormNtpn('')
      setFormNotes('')
    }
    prevPayModalOpenRef.current = payModalOpen
  }, [payModalOpen, modalPreset, periodMonth, activeTimezone, summary, paymentAccounts])

  // One-Time Transition Guard: Void Modal
  useEffect(() => {
    const isOpen = Boolean(voidTarget)
    if (isOpen && !prevVoidOpenRef.current) {
      setVoidReason('')
    }
    prevVoidOpenRef.current = isOpen
  }, [voidTarget])

  const openPaymentModal = (preset?: ModalPreset) => {
    setFeedback(null)
    setModalPreset(preset || null)
    setPayModalOpen(true)
  }

  const parsedGross = Math.max(0, Math.round(Number(formGrossAmount) || 0))
  const maxAllowedOffset = Math.min(parsedGross, Math.max(0, Math.round(summary.prepaid_tax_balance)))
  const effectiveOffset = formUseOffset
    ? Math.min(maxAllowedOffset, Math.max(0, Math.round(Number(formOffsetAmount) || 0)))
    : 0
  const effectiveCashAmount = Math.max(0, parsedGross - effectiveOffset)

  const handleSubmitPayment = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!activeBizId || submitting) return

    if (!formTaxName.trim()) {
      setFeedback({ type: 'error', msg: 'Nama jenis pajak wajib diisi.' })
      return
    }
    if (parsedGross <= 0) {
      setFeedback({ type: 'error', msg: 'Nominal pajak harus lebih besar dari Rp 0.' })
      return
    }
    if (effectiveCashAmount > 0 && formSettlementMode === 'cash_payment' && !formPayAccId) {
      setFeedback({ type: 'error', msg: 'Pilih rekening Kas/Bank pembayaran terlebih dahulu.' })
      return
    }

    setSubmitting(true)
    setFeedback(null)
    try {
      const selectedPayAcc = paymentAccounts.find(a => a.id === formPayAccId)
      const res = await fetch('/api/accounting/taxes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          business_id: activeBizId,
          tax_category: formCategory,
          tax_name: formTaxName.trim(),
          period_month: formPeriodMonth,
          payment_date: formPaymentDate,
          settlement_mode: formCategory === 'income_tax' ? formSettlementMode : 'cash_payment',
          gross_tax_amount: parsedGross,
          credit_offset_amount: effectiveOffset,
          offset_account_id: effectiveOffset > 0 ? (defaultPrepaidAccId || null) : null,
          payment_method_account_id:
            effectiveCashAmount > 0 && formSettlementMode === 'cash_payment'
              ? formPayAccId || null
              : null,
          payment_method: selectedPayAcc?.name || null,
          ntpn_reference: formNtpn.trim() || null,
          notes: formNotes.trim() || null
        })
      })
      const json = await res.json().catch(() => null)
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || 'Gagal mencatat setoran pajak')
      }

      invalidateAccountingReportCache(activeBizId)
      setPayModalOpen(false)
      setFeedback({
        type: 'success',
        msg: `Berhasil mencatat ${json.payment?.document_number || 'setoran pajak'} sebesar ${formatCurrencyIDR(parsedGross)}.`
      })
      await loadData()
    } catch (err: any) {
      setFeedback({ type: 'error', msg: err.message || 'Gagal mencatat setoran pajak' })
    } finally {
      setSubmitting(false)
    }
  }

  const handleConfirmVoid = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!voidTarget || !activeBizId || voiding) return

    const cleanReason = voidReason.trim()
    if (cleanReason.length < 5) {
      setFeedback({ type: 'error', msg: 'Alasan void wajib diisi minimal 5 karakter.' })
      return
    }

    setVoiding(true)
    setFeedback(null)
    try {
      const res = await fetch(`/api/accounting/taxes/${voidTarget.id}/void`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          business_id: activeBizId,
          void_reason: cleanReason
        })
      })
      const json = await res.json().catch(() => null)
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || 'Gagal membatalkan setoran pajak')
      }

      invalidateAccountingReportCache(activeBizId)
      setVoidTarget(null)
      setFeedback({
        type: 'success',
        msg: `Setoran ${voidTarget.document_number} berhasil dibatalkan (Void) beserta jurnal pembaliknya.`
      })
      await loadData()
    } catch (err: any) {
      setFeedback({ type: 'error', msg: err.message || 'Gagal membatalkan setoran pajak' })
    } finally {
      setVoiding(false)
    }
  }

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col md:flex-row md:items-end justify-between gap-4 border-b border-gray-200 pb-5">
        <div>
          <div className="flex items-center gap-2 mb-1">
            <span className="text-[10px] font-black uppercase tracking-widest px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200">
              Kepatuhan &amp; Kas Negara
            </span>
            {activeBusiness?.name && (
              <span className="text-[10px] font-black uppercase tracking-widest px-2 py-0.5 rounded-full bg-amber-50 text-amber-700 border border-amber-200">
                📍 {activeBusiness.name}
              </span>
            )}
          </div>
          <h1 className="text-2xl font-black text-gray-900 tracking-tight">
            🏛️ Pajak &amp; Setoran Negara
          </h1>
          <p className="text-xs text-gray-500 mt-1">
            Pantau saldo PPN/PB1 terhutang, kredit pajak masukan / PPh 23, estimasi PPh Final UMKM 0,5%, dan catat setoran resmi ke kas negara dalam 1 klik.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <div className="flex items-center gap-1.5 bg-white border border-gray-200 rounded-xl px-3 py-1.5">
            <span className="text-[10px] font-bold uppercase text-gray-400">Masa:</span>
            <input
              type="month"
              value={periodMonth}
              onChange={e => e.target.value && setPeriodMonth(e.target.value)}
              className="text-xs font-bold text-gray-800 outline-none bg-transparent"
            />
          </div>

          <Link
            href="/settings/taxes"
            className="px-3.5 py-2 bg-white border border-gray-300 hover:bg-gray-50 text-gray-700 text-xs font-bold rounded-xl transition"
          >
            ⚙️ Pengaturan Tarif
          </Link>

          <button
            type="button"
            disabled={migrationPending}
            onClick={() => openPaymentModal()}
            className="px-4 py-2 bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white text-xs font-bold rounded-xl shadow-xs transition cursor-pointer"
          >
            💸 Catat Setoran Pajak
          </button>
        </div>
      </div>

      {/* Migration Notice */}
      {migrationPending && (
        <div className="p-4 rounded-xl bg-amber-50 border border-amber-200 text-amber-900 text-xs font-semibold">
          ⚠️ Tabel <code>tax_payments</code> belum dimigrasikan ke database Supabase. Jalankan migrasi SQL Tahap 3 (<code>20261204162000_create_tax_payments_and_unified_view.sql</code>) untuk mengaktifkan pencatatan setoran pajak.
        </div>
      )}

      {/* Feedback Banner */}
      {feedback && (
        <div
          className={`p-3.5 rounded-xl border text-xs font-semibold flex items-center justify-between ${
            feedback.type === 'success'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
              : 'bg-rose-50 border-rose-200 text-rose-800'
          }`}
        >
          <span>{feedback.type === 'success' ? '✅' : '⚠️'} {feedback.msg}</span>
          <button
            type="button"
            onClick={() => setFeedback(null)}
            className="text-current opacity-60 hover:opacity-100 font-bold ml-3 cursor-pointer"
          >
            ✕
          </button>
        </div>
      )}

      {/* 3 Summary KPI Cards */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        {/* Card 1: Sales Tax Payable */}
        <div className="bg-white border border-gray-200 rounded-2xl p-5 shadow-xs flex flex-col justify-between gap-4">
          <div>
            <div className="text-[10px] font-extrabold uppercase tracking-widest text-gray-400">
              Pajak Penjualan Belum Disetor (201200)
            </div>
            <div className="text-2xl font-black text-gray-900 mt-1.5">
              {loading ? '...' : formatCurrencyIDR(summary.sales_tax_payable_balance)}
            </div>
            <p className="text-[11px] text-gray-500 mt-1.5">
              Kurang Bayar setelah kompensasi kredit:{' '}
              <span className="font-bold text-gray-800">
                {formatCurrencyIDR(summary.net_sales_tax_due)}
              </span>
            </p>
          </div>
          <button
            type="button"
            disabled={migrationPending || summary.sales_tax_payable_balance <= 0}
            onClick={() =>
              openPaymentModal({
                category: 'sales_tax',
                taxName: 'PPN Masa',
                grossAmount: summary.sales_tax_payable_balance,
                useOffset: summary.prepaid_tax_balance > 0
              })
            }
            className="w-full py-2 px-3 rounded-xl bg-amber-50 hover:bg-amber-100 disabled:opacity-50 border border-amber-200 text-amber-900 text-xs font-bold transition cursor-pointer"
          >
            Setor PPN / PB1 Sekarang →
          </button>
        </div>

        {/* Card 2: Prepaid / Input Tax */}
        <div className="bg-white border border-gray-200 rounded-2xl p-5 shadow-xs flex flex-col justify-between gap-4">
          <div>
            <div className="text-[10px] font-extrabold uppercase tracking-widest text-gray-400">
              Pajak Dibayar di Muka (105100 / 104000)
            </div>
            <div className="text-2xl font-black text-blue-700 mt-1.5">
              {loading ? '...' : formatCurrencyIDR(summary.prepaid_tax_balance)}
            </div>
            <p className="text-[11px] text-gray-500 mt-1.5">
              Saldo PPN Masukan &amp; Bukti Potong PPh 23 yang dapat dikreditkan saat menyetor pajak.
            </p>
          </div>
          <div className="text-[11px] font-semibold text-blue-700 bg-blue-50 border border-blue-100 rounded-xl px-3 py-2">
            ℹ️ Otomatis tersedia sebagai opsi kompensasi/netting di form setor pajak.
          </div>
        </div>

        {/* Card 3: Flexible Income Tax Estimator (Nonaktif / UMKM / PT Non-UMKM / Custom) */}
        {(() => {
          const cleanRate = Math.max(0, Math.min(100, Number(customEbtRate) || 0))
          const computedIncomeTaxEstimate =
            taxRegime === 'none'
              ? 0
              : taxRegime === 'umkm_final'
              ? Math.round(Math.max(0, summary.period_operating_revenue) * 0.005)
              : taxRegime === 'corporate_31e'
              ? Math.round(Math.max(0, summary.period_ebt) * 0.11)
              : taxRegime === 'corporate_22'
              ? Math.round(Math.max(0, summary.period_ebt) * 0.22)
              : Math.round(Math.max(0, summary.period_ebt) * (cleanRate / 100))

          const presetTaxName =
            taxRegime === 'umkm_final'
              ? 'PPh Final UMKM 0,5%'
              : taxRegime === 'corporate_31e'
              ? 'PPh Badan 11%'
              : taxRegime === 'corporate_22'
              ? 'PPh Badan 22%'
              : 'PPh Penghasilan'

          return (
            <div className="bg-white border border-gray-200 rounded-2xl p-5 shadow-xs flex flex-col justify-between gap-3">
              <div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[10px] font-extrabold uppercase tracking-widest text-gray-400">
                    Skema PPh Usaha ({periodMonth})
                  </span>
                  <select
                    value={taxRegime}
                    onChange={e => {
                      const val = e.target.value as TaxRegime
                      setTaxRegime(val)
                      if (activeBizId && typeof window !== 'undefined') {
                        localStorage.setItem(`su_tax_regime_${activeBizId}`, val)
                      }
                    }}
                    className="text-[11px] font-bold text-gray-700 bg-gray-50 border border-gray-200 rounded-lg px-2 py-1 outline-none"
                  >
                    <option value="none">Nonaktif / Bebas PPh (0%)</option>
                    <option value="umkm_final">UMKM Final 0,5% (Omzet)</option>
                    <option value="corporate_31e">PPh Badan 11% (Pasal 31E · EBT)</option>
                    <option value="corporate_22">PPh Badan 22% (Tarif Normal · EBT)</option>
                    <option value="custom_ebt">Tarif Kustom % (EBT)</option>
                  </select>
                </div>

                {taxRegime === 'custom_ebt' && (
                  <div className="mt-2 flex items-center gap-2 text-[11px]">
                    <span className="text-gray-500 font-semibold">Tarif Efektif (% dari EBT):</span>
                    <input
                      type="number"
                      min="0"
                      max="100"
                      step="0.5"
                      value={customEbtRate}
                      onChange={e => {
                        const r = Math.max(0, Math.min(100, Number(e.target.value) || 0))
                        setCustomEbtRate(r)
                        if (activeBizId && typeof window !== 'undefined') {
                          localStorage.setItem(`su_tax_custom_rate_${activeBizId}`, String(r))
                        }
                      }}
                      className="w-16 px-2 py-0.5 border border-gray-300 rounded-lg font-bold text-right"
                    />
                    <span className="font-bold text-gray-600">%</span>
                  </div>
                )}

                {taxRegime === 'none' ? (
                  <>
                    <div className="text-lg font-black text-gray-400 mt-2">Estimasi Dinonaktifkan</div>
                    <p className="text-[11px] text-gray-500 mt-1.5 leading-relaxed">
                      Cocok untuk usaha bebas PPh (omzet ≤ Rp 500 jt/thn UU HPP) atau pajak dikelola eksternal. Anda tetap dapat mencatat PPh manual kapan saja.
                    </p>
                  </>
                ) : (
                  <>
                    <div className="text-2xl font-black text-indigo-700 mt-1.5">
                      {loading ? '...' : formatCurrencyIDR(computedIncomeTaxEstimate)}
                    </div>
                    <p className="text-[11px] text-gray-500 mt-1.5">
                      {taxRegime === 'umkm_final'
                        ? `Dari omzet usaha ${formatCurrencyIDR(summary.period_operating_revenue)}`
                        : `Dari EBT ${formatCurrencyIDR(summary.period_ebt)} (Rp 0 jika rugi)`}{' '}
                      · Tercatat di 506000:{' '}
                      <span className="font-bold text-gray-800">
                        {formatCurrencyIDR(summary.period_income_tax_recorded)}
                      </span>
                    </p>
                  </>
                )}
              </div>

              {taxRegime === 'none' ? (
                <div className="text-[11px] font-semibold text-gray-500 bg-gray-50 border border-gray-200 rounded-xl px-3 py-2">
                  ⏸️ Estimasi PPh usaha dimatikan untuk unit bisnis ini.
                </div>
              ) : (
                <button
                  type="button"
                  disabled={migrationPending}
                  onClick={() =>
                    openPaymentModal({
                      category: 'income_tax',
                      taxName: presetTaxName,
                      grossAmount: Math.max(0, computedIncomeTaxEstimate - summary.period_income_tax_recorded),
                      useOffset: summary.prepaid_tax_balance > 0 && taxRegime !== 'umkm_final'
                    })
                  }
                  className="w-full py-2 px-3 rounded-xl bg-indigo-50 hover:bg-indigo-100 disabled:opacity-50 border border-indigo-200 text-indigo-800 text-xs font-bold transition cursor-pointer"
                >
                  Catat / Bayar {presetTaxName} →
                </button>
              )}
            </div>
          )
        })()}
      </div>

      {/* History Table */}
      <div className="bg-white border border-gray-200 rounded-2xl shadow-xs overflow-hidden">
        <div className="px-5 py-4 border-b border-gray-200 flex items-center justify-between">
          <div>
            <h2 className="text-sm font-black text-gray-900">Riwayat Setoran &amp; Pengakuan Pajak</h2>
            <p className="text-[11px] text-gray-500">
              Semua setoran kas otomatis masuk ke jurnal akuntansi dan halaman Pembayaran &amp; Kas (<code>Tax</code>).
            </p>
          </div>
        </div>

        {loading ? (
          <div className="p-8 text-center text-xs font-bold text-gray-400 animate-pulse">
            Memuat riwayat setoran pajak...
          </div>
        ) : payments.length === 0 ? (
          <div className="p-10 text-center space-y-2">
            <p className="text-sm font-bold text-gray-700">Belum ada riwayat setoran pajak tercatat.</p>
            <p className="text-xs text-gray-400">
              Gunakan tombol &ldquo;Catat Setoran Pajak&rdquo; di atas untuk mencatat penyetoran PPN, PB1, atau PPh.
            </p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="bg-gray-50 border-b border-gray-200 text-[10px] font-bold uppercase tracking-wider text-gray-500">
                  <th className="px-4 py-3">Tanggal</th>
                  <th className="px-4 py-3">No. Dokumen</th>
                  <th className="px-4 py-3">Masa</th>
                  <th className="px-4 py-3">Jenis Pajak</th>
                  <th className="px-4 py-3">NTPN / Metode</th>
                  <th className="px-4 py-3 text-right">Netting Kredit</th>
                  <th className="px-4 py-3 text-right">Kas Dibayar</th>
                  <th className="px-4 py-3 text-center">Status</th>
                  <th className="px-4 py-3 text-center">Aksi</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {payments.map(row => {
                  const isVoided = row.status === 'voided'
                  return (
                    <tr key={row.id} className={isVoided ? 'bg-gray-50/70 opacity-65' : 'hover:bg-gray-50/50'}>
                      <td className="px-4 py-3 whitespace-nowrap text-gray-600">
                        {formatDisplayDate(row.payment_date, 'short', activeTimezone)}
                      </td>
                      <td className="px-4 py-3 font-bold text-gray-900">{row.document_number}</td>
                      <td className="px-4 py-3 text-gray-600 font-semibold">{row.period_month}</td>
                      <td className="px-4 py-3">
                        <div className="font-bold text-gray-900">{row.tax_name}</div>
                        <div className="text-[10px] text-gray-500">
                          {row.tax_category === 'income_tax' ? 'Pajak Penghasilan (506000)' : 'Pajak Penjualan (201200)'}
                        </div>
                      </td>
                      <td className="px-4 py-3">
                        <div className="font-semibold text-gray-700">{row.payment_method || '-'}</div>
                        {row.ntpn_reference && (
                          <div className="text-[10px] text-indigo-600 font-bold">NTPN: {row.ntpn_reference}</div>
                        )}
                      </td>
                      <td className="px-4 py-3 text-right text-blue-700 font-semibold">
                        {Number(row.credit_offset_amount) > 0
                          ? formatCurrencyIDR(Number(row.credit_offset_amount))
                          : '-'}
                      </td>
                      <td className="px-4 py-3 text-right font-black text-gray-900">
                        {formatCurrencyIDR(Number(row.amount || 0))}
                      </td>
                      <td className="px-4 py-3 text-center">
                        {isVoided ? (
                          <span
                            title={row.void_reason || 'Dibatalkan'}
                            className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-rose-50 text-rose-700 border border-rose-200"
                          >
                            Voided
                          </span>
                        ) : (
                          <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-50 text-emerald-700 border border-emerald-200">
                            Aktif
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-center">
                        {!isVoided ? (
                          <button
                            type="button"
                            onClick={() => setVoidTarget(row)}
                            className="px-2.5 py-1 text-[11px] font-bold text-rose-600 hover:bg-rose-50 rounded-lg border border-transparent hover:border-rose-200 transition cursor-pointer"
                          >
                            Void
                          </button>
                        ) : (
                          <span className="text-[10px] text-gray-400 italic">Dibatalkan</span>
                        )}
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Modal: Catat Setoran Pajak */}
      {payModalOpen && (
        <div className="fixed inset-0 z-50 bg-black/45 backdrop-blur-[1px] flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl border border-gray-200 shadow-2xl w-full max-w-lg max-h-[92vh] flex flex-col overflow-hidden">
            <div className="px-5 py-4 border-b border-gray-200 flex items-center justify-between">
              <div>
                <h2 className="text-sm font-black text-gray-900">💸 Catat Setoran / Pengakuan Pajak</h2>
                <p className="text-[11px] text-gray-500">Jurnal akuntansi otomatis dibuat tanpa perlu input debit/kredit manual.</p>
              </div>
              <button
                type="button"
                onClick={() => setPayModalOpen(false)}
                className="text-gray-400 hover:text-gray-700 font-bold text-sm cursor-pointer"
              >
                ✕
              </button>
            </div>

            <form onSubmit={handleSubmitPayment} className="p-5 space-y-4 overflow-y-auto text-xs">
              {/* Category Selector */}
              <div className="grid grid-cols-2 gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setFormCategory('sales_tax')
                    setFormSettlementMode('cash_payment')
                    if (!formTaxName || formTaxName.includes('PPh')) setFormTaxName('PPN Masa')
                  }}
                  className={`p-2.5 rounded-xl border text-left transition cursor-pointer ${
                    formCategory === 'sales_tax'
                      ? 'bg-blue-50 border-blue-500 text-blue-900'
                      : 'bg-white border-gray-200 text-gray-600 hover:bg-gray-50'
                  }`}
                >
                  <div className="font-black">Setor PPN / PB1</div>
                  <div className="text-[10px] opacity-80">Melunasi Hutang Pajak (201200)</div>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setFormCategory('income_tax')
                    if (!formTaxName || formTaxName.includes('PPN') || formTaxName.includes('PB1')) {
                      setFormTaxName('PPh Final UMKM 0,5%')
                    }
                  }}
                  className={`p-2.5 rounded-xl border text-left transition cursor-pointer ${
                    formCategory === 'income_tax'
                      ? 'bg-indigo-50 border-indigo-500 text-indigo-900'
                      : 'bg-white border-gray-200 text-gray-600 hover:bg-gray-50'
                  }`}
                >
                  <div className="font-black">PPh UMKM / PPh Badan</div>
                  <div className="text-[10px] opacity-80">Beban Pajak di bawah EBT (506000)</div>
                </button>
              </div>

              {/* Quick Name Chips + Input */}
              <div>
                <label className="block text-[11px] font-bold text-gray-700 mb-1">Nama Pajak *</label>
                <div className="flex flex-wrap gap-1.5 mb-2">
                  {(formCategory === 'sales_tax'
                    ? ['PPN Masa', 'PB1 Restoran 10%']
                    : ['PPh Final UMKM 0,5%', 'PPh Badan Tahunan', 'PPh Pasal 25']
                  ).map(label => (
                    <button
                      key={label}
                      type="button"
                      onClick={() => setFormTaxName(label)}
                      className={`px-2 py-1 rounded-lg text-[10px] font-bold border cursor-pointer ${
                        formTaxName === label
                          ? 'bg-gray-900 text-white border-gray-900'
                          : 'bg-gray-50 text-gray-600 border-gray-200 hover:bg-gray-100'
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                <input
                  type="text"
                  required
                  value={formTaxName}
                  onChange={e => setFormTaxName(e.target.value)}
                  className="w-full px-3 py-2 rounded-xl border border-gray-300 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-[11px] font-bold text-gray-700 mb-1">Masa Pajak *</label>
                  <input
                    type="month"
                    required
                    value={formPeriodMonth}
                    onChange={e => setFormPeriodMonth(e.target.value)}
                    className="w-full px-3 py-2 rounded-xl border border-gray-300 focus:outline-none"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-bold text-gray-700 mb-1">Tanggal Transaksi *</label>
                  <input
                    type="date"
                    required
                    value={formPaymentDate}
                    onChange={e => setFormPaymentDate(e.target.value)}
                    className="w-full px-3 py-2 rounded-xl border border-gray-300 focus:outline-none"
                  />
                </div>
              </div>

              <div>
                <label className="block text-[11px] font-bold text-gray-700 mb-1">
                  Total Kewajiban / Nominal Pajak (Rp) *
                </label>
                <input
                  type="number"
                  min="0"
                  required
                  value={formGrossAmount}
                  onChange={e => setFormGrossAmount(e.target.value)}
                  onWheel={e => e.currentTarget.blur()}
                  className="w-full px-3 py-2 rounded-xl border border-gray-300 font-bold text-gray-900 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
                />
              </div>

              {/* Netting / Offset Option */}
              {summary.prepaid_tax_balance > 0 && (
                <div className="p-3 bg-blue-50/70 border border-blue-200 rounded-xl space-y-2">
                  <label className="flex items-center gap-2 font-bold text-blue-900 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={formUseOffset}
                      onChange={e => {
                        const checked = e.target.checked
                        setFormUseOffset(checked)
                        if (checked) {
                          setFormOffsetAmount(String(maxAllowedOffset))
                        } else {
                          setFormOffsetAmount('0')
                        }
                      }}
                    />
                    <span>
                      Kreditkan Pajak Dibayar di Muka (Saldo:{' '}
                      {formatCurrencyIDR(summary.prepaid_tax_balance)})
                    </span>
                  </label>
                  {formUseOffset && (
                    <div>
                      <label className="block text-[10px] font-semibold text-blue-800 mb-1">
                        Nominal Kompensasi / Kredit (maks. {formatCurrencyIDR(maxAllowedOffset)})
                      </label>
                      <input
                        type="number"
                        min="0"
                        max={maxAllowedOffset}
                        value={formOffsetAmount}
                        onChange={e => setFormOffsetAmount(e.target.value)}
                        onWheel={e => e.currentTarget.blur()}
                        className="w-full px-3 py-1.5 rounded-lg border border-blue-300 bg-white font-bold text-blue-900"
                      />
                    </div>
                  )}
                </div>
              )}

              {/* Settlement Mode for Income Tax */}
              {formCategory === 'income_tax' && (
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => setFormSettlementMode('cash_payment')}
                    className={`py-2 px-3 rounded-xl border font-bold text-center cursor-pointer ${
                      formSettlementMode === 'cash_payment'
                        ? 'bg-gray-900 text-white border-gray-900'
                        : 'bg-white text-gray-600 border-gray-200'
                    }`}
                  >
                    💸 Bayar Langsung Kas/Bank
                  </button>
                  <button
                    type="button"
                    onClick={() => setFormSettlementMode('accrual_only')}
                    className={`py-2 px-3 rounded-xl border font-bold text-center cursor-pointer ${
                      formSettlementMode === 'accrual_only'
                        ? 'bg-gray-900 text-white border-gray-900'
                        : 'bg-white text-gray-600 border-gray-200'
                    }`}
                  >
                    📝 Akrual Terhutang Dulu
                  </button>
                </div>
              )}

              {/* Cash / Bank Selector */}
              {effectiveCashAmount > 0 && formSettlementMode === 'cash_payment' && (
                <div>
                  <label className="block text-[11px] font-bold text-gray-700 mb-1">
                    Bayar dari Rekening Kas / Bank *
                  </label>
                  <select
                    required
                    value={formPayAccId}
                    onChange={e => setFormPayAccId(e.target.value)}
                    className="w-full px-3 py-2 rounded-xl border border-gray-300 bg-white font-semibold focus:outline-none"
                  >
                    {paymentAccounts.map(acc => (
                      <option key={acc.id} value={acc.id}>
                        [{acc.code}] {acc.name}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-[11px] font-bold text-gray-700 mb-1">
                    Nomor NTPN / Kode Billing (Opsional)
                  </label>
                  <input
                    type="text"
                    placeholder="Contoh: NTPN-98123..."
                    value={formNtpn}
                    onChange={e => setFormNtpn(e.target.value)}
                    className="w-full px-3 py-2 rounded-xl border border-gray-300 focus:outline-none"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-bold text-gray-700 mb-1">Catatan (Opsional)</label>
                  <input
                    type="text"
                    placeholder="Catatan setoran..."
                    value={formNotes}
                    onChange={e => setFormNotes(e.target.value)}
                    className="w-full px-3 py-2 rounded-xl border border-gray-300 focus:outline-none"
                  />
                </div>
              </div>

              {/* Human-Friendly Accounting Impact Preview */}
              <div className="p-3.5 rounded-xl bg-gray-50 border border-gray-200 space-y-1 text-[11px] text-gray-700">
                <div className="font-black text-gray-900">📊 Dampak ke Laporan Keuangan:</div>
                {formCategory === 'sales_tax' ? (
                  <p>
                    Hutang Pajak (<code>201200</code>) berkurang{' '}
                    <b>{formatCurrencyIDR(parsedGross)}</b>
                    {effectiveOffset > 0 && (
                      <>
                        , mengkreditkan Pajak Dibayar di Muka sebesar{' '}
                        <b>{formatCurrencyIDR(effectiveOffset)}</b>
                      </>
                    )}
                    {effectiveCashAmount > 0 && (
                      <>
                        , dan saldo Kas/Bank berkurang <b>{formatCurrencyIDR(effectiveCashAmount)}</b>
                      </>
                    )}
                    . <b>Tidak mengubah Laba Rugi / EBITDA.</b>
                  </p>
                ) : (
                  <p>
                    Beban Pajak Penghasilan (<code>506000</code>) bertambah{' '}
                    <b>{formatCurrencyIDR(parsedGross)}</b> (tampil di bawah <b>EBT</b>,{' '}
                    <b>EBITDA tetap utuh</b>).{' '}
                    {formSettlementMode === 'accrual_only'
                      ? `Hutang Pajak (201200) bertambah ${formatCurrencyIDR(effectiveCashAmount)}.`
                      : effectiveCashAmount > 0
                      ? `Saldo Kas/Bank berkurang ${formatCurrencyIDR(effectiveCashAmount)}.`
                      : 'Dilunasi penuh dengan kredit pajak.'}
                  </p>
                )}
              </div>

              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setPayModalOpen(false)}
                  className="px-4 py-2 rounded-xl text-gray-600 hover:bg-gray-100 font-bold cursor-pointer"
                >
                  Batal
                </button>
                <button
                  type="submit"
                  disabled={submitting}
                  className="px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:opacity-60 text-white font-bold cursor-pointer"
                >
                  {submitting ? 'Menyimpan...' : 'Simpan & Posting Jurnal'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Modal: Void Setoran Pajak */}
      {voidTarget && (
        <div className="fixed inset-0 z-50 bg-black/45 backdrop-blur-[1px] flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl border border-gray-200 shadow-2xl w-full max-w-md overflow-hidden">
            <div className="px-5 py-4 border-b border-gray-200 flex items-center justify-between">
              <h2 className="text-sm font-black text-rose-700">
                Batalkan (Void) {voidTarget.document_number}
              </h2>
              <button
                type="button"
                onClick={() => setVoidTarget(null)}
                className="text-gray-400 hover:text-gray-700 font-bold text-sm cursor-pointer"
              >
                ✕
              </button>
            </div>
            <form onSubmit={handleConfirmVoid} className="p-5 space-y-4 text-xs">
              <p className="text-gray-600 leading-relaxed">
                Sistem akan memposting jurnal pembalik otomatis tepat pada tanggal transaksi asal (
                <b>{voidTarget.payment_date}</b>) sesuai prinsip <i>Append-Only Same-Date Reversal</i> tanpa menghapus jejak audit.
              </p>
              <div>
                <label className="block text-[11px] font-bold text-gray-700 mb-1">
                  Alasan Pembatalan (min. 5 karakter) *
                </label>
                <textarea
                  rows={3}
                  required
                  minLength={5}
                  placeholder="Contoh: Salah pilih rekening bank / salah ketik nominal..."
                  value={voidReason}
                  onChange={e => setVoidReason(e.target.value)}
                  className="w-full px-3 py-2 rounded-xl border border-gray-300 focus:outline-none focus:ring-2 focus:ring-rose-500/20"
                />
              </div>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setVoidTarget(null)}
                  className="px-4 py-2 rounded-xl text-gray-600 hover:bg-gray-100 font-bold cursor-pointer"
                >
                  Batal
                </button>
                <button
                  type="submit"
                  disabled={voiding}
                  className="px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-700 disabled:opacity-60 text-white font-bold cursor-pointer"
                >
                  {voiding ? 'Memproses Void...' : 'Konfirmasi Void'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  )
}

