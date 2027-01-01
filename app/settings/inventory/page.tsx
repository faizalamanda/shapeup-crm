"use client"

import { useState, useEffect, useCallback } from 'react'
import SettingsLayout from '@/components/SettingsLayout'
import { useUserContext } from '@/components/UserContext'
import Link from 'next/link'
import {
  VALUATION_METHOD_OPTIONS,
  ValuationMethod,
  safeValuationMethod
} from '@/lib/costing/types'

const IconAlertTriangle = ({ className = 'w-4 h-4' }: { className?: string }) => (
  <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z" />
    <path d="M12 9v4" />
    <path d="M12 17h.01" />
  </svg>
)
const IconCheck = ({ className = 'w-4 h-4' }: { className?: string }) => (
  <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
    <path d="M20 6 9 17l-5-5" />
  </svg>
)
const IconCheckCircle = ({ className = 'w-4 h-4' }: { className?: string }) => (
  <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="12" cy="12" r="10" />
    <path d="m9 12 2 2 4-4" />
  </svg>
)
const IconChevronDown = ({ className = 'w-4 h-4' }: { className?: string }) => (
  <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="m6 9 6 6 6-6" />
  </svg>
)
const IconChevronUp = ({ className = 'w-4 h-4' }: { className?: string }) => (
  <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="m18 15-6-6-6 6" />
  </svg>
)
const IconInfo = ({ className = 'w-4 h-4' }: { className?: string }) => (
  <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="12" cy="12" r="10" />
    <path d="M12 16v-4" />
    <path d="M12 8h.01" />
  </svg>
)
const IconLayers = ({ className = 'w-4 h-4' }: { className?: string }) => (
  <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="m12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z" />
    <path d="m22 17.65-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65" />
    <path d="m22 12.65-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65" />
  </svg>
)
const IconLock = ({ className = 'w-4 h-4' }: { className?: string }) => (
  <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <rect width="18" height="11" x="3" y="11" rx="2" ry="2" />
    <path d="M7 11V7a5 5 0 0 1 10 0v4" />
  </svg>
)
const IconPackage = ({ className = 'w-5 h-5' }: { className?: string }) => (
  <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="m7.5 4.27 9 5.15" />
    <path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z" />
    <path d="m3.3 7 8.7 5 8.7-5" />
    <path d="M12 22V12" />
  </svg>
)
const IconSave = ({ className = 'w-4 h-4' }: { className?: string }) => (
  <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M15.2 3a2 2 0 0 1 1.4.6l3.8 3.8a2 2 0 0 1 .6 1.4V19a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z" />
    <path d="M17 21v-7a1 1 0 0 0-1-1H8a1 1 0 0 0-1 1v7" />
    <path d="M7 3v4a1 1 0 0 0 1 1h7" />
  </svg>
)
const IconShieldCheck = ({ className = 'w-3.5 h-3.5' }: { className?: string }) => (
  <svg className={className} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
    <path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z" />
    <path d="m9 12 2 2 4-4" />
  </svg>
)

export default function GlobalInventorySettingsPage() {
  const { activeBusiness, bizLoading } = useUserContext()
  const activeBusinessId = activeBusiness?.id || null
  const activeBusinessName = activeBusiness?.name || ''

  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [saveSuccess, setSaveSuccess] = useState(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  const [showAdvancedMethods, setShowAdvancedMethods] = useState(false)
  const [initialValuationMethod, setInitialValuationMethod] = useState<ValuationMethod>('AVERAGE')

  const [globalForm, setGlobalForm] = useState<{
    global_stock_reduction_status: string[]
    global_journal_hpp_status: string[]
    global_default_hpp_percentage: number
    default_valuation_method: ValuationMethod
  }>({
    global_stock_reduction_status: ['shipped', 'completed'],
    global_journal_hpp_status: ['shipped', 'completed'],
    global_default_hpp_percentage: 0,
    default_valuation_method: 'AVERAGE'
  })

  // Fetch Active Business Inventory Settings with explicit business_id fast-path
  const fetchInventorySettings = useCallback(async () => {
    if (!activeBusinessId) {
      setLoading(false)
      return
    }
    setLoading(true)
    setLoadError(null)
    setErrorMessage(null)
    try {
      const res = await fetch(
        `/api/settings/inventory?business_id=${encodeURIComponent(activeBusinessId)}`,
        {
          headers: { 'x-business-id': activeBusinessId }
        }
      )
      const json = await res.json().catch(() => null)
      if (!res.ok || !json?.success) {
        setLoadError(json?.error || 'Gagal memuat pengaturan persediaan. Silakan muat ulang.')
        return
      }
      if (json.settings) {
        const loadedMethod = safeValuationMethod(json.settings.default_valuation_method, 'AVERAGE')
        setInitialValuationMethod(loadedMethod)
        if (loadedMethod === 'LIFO') {
          setShowAdvancedMethods(true)
        }
        setGlobalForm({
          global_stock_reduction_status: Array.isArray(json.settings.global_stock_reduction_status)
            ? json.settings.global_stock_reduction_status
            : ['shipped', 'completed'],
          global_journal_hpp_status: Array.isArray(json.settings.global_journal_hpp_status)
            ? json.settings.global_journal_hpp_status
            : ['shipped', 'completed'],
          global_default_hpp_percentage: typeof json.settings.global_default_hpp_percentage === 'number'
            ? json.settings.global_default_hpp_percentage
            : 0,
          default_valuation_method: loadedMethod
        })
      }
    } catch (err) {
      console.error('Failed to load global inventory settings:', err)
      setLoadError('Koneksi internet terputus saat memuat pengaturan. Periksa jaringan Anda lalu klik Muat Ulang.')
    } finally {
      setLoading(false)
    }
  }, [activeBusinessId])

  useEffect(() => {
    if (activeBusinessId) {
      fetchInventorySettings()
    }
  }, [activeBusinessId, fetchInventorySettings])

  // Save Settings Form
  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!activeBusinessId) return
    setSaving(true)
    setSaveSuccess(false)
    setErrorMessage(null)

    try {
      const res = await fetch(
        `/api/settings/inventory?business_id=${encodeURIComponent(activeBusinessId)}`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-business-id': activeBusinessId
          },
          body: JSON.stringify({
            ...globalForm,
            business_id: activeBusinessId
          })
        }
      )

      const json = await res.json()
      if (!res.ok || !json.success) {
        throw new Error(json.error || 'Gagal menyimpan pengaturan global')
      }

      setInitialValuationMethod(globalForm.default_valuation_method)
      setSaveSuccess(true)
      setTimeout(() => setSaveSuccess(false), 3500)
    } catch (err: any) {
      setErrorMessage(err.message || 'Terjadi kesalahan saat menyimpan')
    } finally {
      setSaving(false)
    }
  }

  const STATUS_OPTIONS = [
    { id: 'shipped', label: 'Shipped (Dikirim)' },
    { id: 'completed', label: 'Completed (Selesai)' },
    { id: 'processing', label: 'Processing (Diproses)' },
    { id: 'on-hold', label: 'On-Hold (Ditahan)' }
  ]

  const primaryMethods = VALUATION_METHOD_OPTIONS.filter(m => !m.isAdvanced)
  const advancedMethods = VALUATION_METHOD_OPTIONS.filter(m => m.isAdvanced)
  const valuationChanged = globalForm.default_valuation_method !== initialValuationMethod

  if (bizLoading) {
    return (
      <SettingsLayout title="Pengaturan Stok & HPP Global" subtitle="Konfigurasi metode penilaian persediaan dan aturan jurnal HPP terpusat.">
        <div className="bg-white rounded-xl border border-slate-200 p-12 flex flex-col items-center justify-center min-h-[350px] gap-3">
          <div className="w-7 h-7 border-2 border-slate-200 border-t-blue-600 rounded-full animate-spin" />
          <p className="text-xs font-medium text-slate-500">Memeriksa unit bisnis aktif...</p>
        </div>
      </SettingsLayout>
    )
  }

  if (!bizLoading && !activeBusinessId) {
    return (
      <SettingsLayout title="Pengaturan Stok & HPP Global" subtitle="Konfigurasi metode penilaian persediaan dan aturan jurnal HPP terpusat.">
        <div className="bg-white border border-slate-200 rounded-xl p-8 text-center space-y-4 max-w-xl mx-auto">
          <div className="w-11 h-11 bg-amber-50 text-amber-600 rounded-full flex items-center justify-center mx-auto">
            <IconAlertTriangle className="w-5 h-5" />
          </div>
          <h2 className="text-base font-semibold text-slate-900">Unit Bisnis Aktif Belum Dipilih</h2>
          <p className="text-[13px] text-slate-600">
            Pilih atau buat unit bisnis terlebih dahulu untuk mengelola Pengaturan Stok &amp; HPP Global.
          </p>
          <div className="pt-2">
            <Link
              href="/settings/business"
              className="inline-flex items-center gap-2 px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-[13px] font-medium transition-colors"
            >
              Pilih / Buat Unit Bisnis &rarr;
            </Link>
          </div>
        </div>
      </SettingsLayout>
    )
  }

  return (
    <SettingsLayout
      title="Pengaturan Stok & HPP Global"
      subtitle={`Standar penilaian persediaan dan aturan jurnal HPP terpusat untuk ${activeBusinessName || 'unit bisnis aktif'}.`}
    >
      <div className="max-w-4xl">
        <div className="bg-white border border-slate-200 rounded-xl shadow-xs overflow-hidden">
          {/* Header Bar — Clean Zoho Books Style */}
          <div className="px-6 py-5 border-b border-slate-200 flex items-start gap-3.5 bg-slate-50/50">
            <div className="w-10 h-10 rounded-lg bg-blue-50 border border-blue-100 text-blue-600 flex items-center justify-center shrink-0">
              <IconPackage className="w-5 h-5" />
            </div>
            <div className="min-w-0">
              <h2 className="text-[15px] font-semibold text-slate-900">
                Standar Persediaan &amp; Penilaian HPP
              </h2>
              <p className="text-[13px] text-slate-500 mt-0.5 leading-relaxed">
                Berlaku terpusat untuk seluruh modul: POS, Invoice, Pembelian, Retur, Opname, Impor Excel, dan integrasi marketplace.
              </p>
            </div>
          </div>

          {loading ? (
            <div className="p-10 text-center text-[13px] text-slate-500">
              Memuat pengaturan persediaan...
            </div>
          ) : loadError ? (
            <div className="p-8 text-center space-y-3">
              <p className="text-[13px] text-slate-600 max-w-md mx-auto leading-relaxed">
                {loadError}
              </p>
              <button
                type="button"
                onClick={fetchInventorySettings}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg text-[13px] font-medium bg-white border border-slate-300 text-slate-800 hover:bg-slate-50 transition-colors cursor-pointer"
              >
                Muat Ulang
              </button>
            </div>
          ) : (
            <form onSubmit={handleSave} className="divide-y divide-slate-200">
              {/* SECTION 1: Metode Penilaian Persediaan (HPP) Default — Zoho Style */}
              <div className="p-6 space-y-4">
                <div className="flex items-start justify-between gap-4">
                  <div>
                    <div className="flex items-center gap-2">
                      <IconLayers className="w-4 h-4 text-blue-600" />
                      <h3 className="text-[14px] font-semibold text-slate-900">
                        Metode Penilaian Persediaan (HPP) Default
                      </h3>
                    </div>
                    <p className="text-[13px] text-slate-500 mt-1 leading-relaxed">
                      Otomatis diterapkan setiap kali Anda menambah produk baru atau mengimpor katalog dari Excel. Anda tetap dapat memilih metode berbeda per produk sebelum transaksi pertama.
                    </p>
                  </div>
                </div>

                {/* Primary PSAK-Compliant Options (Average & FIFO) */}
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-1">
                  {primaryMethods.map((opt) => {
                    const selected = globalForm.default_valuation_method === opt.value
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        onClick={() =>
                          setGlobalForm({ ...globalForm, default_valuation_method: opt.value })
                        }
                        className={`text-left p-4 rounded-lg border transition-all cursor-pointer relative ${
                          selected
                            ? 'border-blue-600 bg-blue-50/40 ring-1 ring-blue-600/20'
                            : 'border-slate-200 bg-white hover:border-slate-300 hover:bg-slate-50/50'
                        }`}
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="flex items-center gap-2.5">
                            <span
                              className={`w-4 h-4 rounded-full border flex items-center justify-center shrink-0 ${
                                selected
                                  ? 'border-blue-600 bg-blue-600 text-white'
                                  : 'border-slate-300 bg-white'
                              }`}
                            >
                              {selected && <IconCheck className="w-2.5 h-2.5" />}
                            </span>
                            <span className="text-[13.5px] font-semibold text-slate-900">
                              {opt.label}
                            </span>
                          </div>
                        </div>

                        <div className="mt-2 pl-6 space-y-1.5">
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-medium bg-emerald-50 text-emerald-700 border border-emerald-200/70">
                            <IconShieldCheck className="w-3 h-3" />
                            {opt.badgeText}
                          </span>
                          <p className="text-[12.5px] text-slate-600 leading-relaxed">
                            {opt.description}
                          </p>
                          <p className="text-[11.5px] text-slate-500 leading-relaxed">
                            {opt.recommendedFor}
                          </p>
                        </div>
                      </button>
                    )
                  })}
                </div>

                {/* Progressive Disclosure: Advanced / Non-PSAK (LIFO) */}
                <div className="pt-1">
                  <button
                    type="button"
                    onClick={() => setShowAdvancedMethods(prev => !prev)}
                    className="inline-flex items-center gap-1.5 text-[12px] font-medium text-slate-500 hover:text-slate-800 transition-colors cursor-pointer"
                  >
                    {showAdvancedMethods ? (
                      <IconChevronUp className="w-3.5 h-3.5" />
                    ) : (
                      <IconChevronDown className="w-3.5 h-3.5" />
                    )}
                    Opsi Lanjutan (Non-PSAK / Analisa Internal)
                  </button>

                  {showAdvancedMethods && (
                    <div className="mt-2.5 space-y-2">
                      {advancedMethods.map((opt) => {
                        const selected = globalForm.default_valuation_method === opt.value
                        return (
                          <button
                            key={opt.value}
                            type="button"
                            onClick={() =>
                              setGlobalForm({ ...globalForm, default_valuation_method: opt.value })
                            }
                            className={`w-full text-left p-4 rounded-lg border transition-all cursor-pointer ${
                              selected
                                ? 'border-amber-500 bg-amber-50/40 ring-1 ring-amber-500/20'
                                : 'border-slate-200 bg-slate-50/40 hover:border-slate-300'
                            }`}
                          >
                            <div className="flex items-center justify-between gap-2">
                              <div className="flex items-center gap-2.5">
                                <span
                                  className={`w-4 h-4 rounded-full border flex items-center justify-center shrink-0 ${
                                    selected
                                      ? 'border-amber-600 bg-amber-600 text-white'
                                      : 'border-slate-300 bg-white'
                                  }`}
                                >
                                  {selected && <IconCheck className="w-2.5 h-2.5" />}
                                </span>
                                <span className="text-[13.5px] font-semibold text-slate-900">
                                  {opt.label}
                                </span>
                              </div>
                              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[11px] font-medium bg-amber-100/80 text-amber-800 border border-amber-200">
                                <IconAlertTriangle className="w-3 h-3" />
                                {opt.badgeText}
                              </span>
                            </div>
                            <p className="mt-1.5 pl-6 text-[12.5px] text-slate-600 leading-relaxed">
                              {opt.description} {opt.recommendedFor}
                            </p>
                          </button>
                        )
                      })}
                    </div>
                  )}
                </div>

                {/* Accounting Lock & Scope Info */}
                <div className="flex items-start gap-2.5 p-3.5 rounded-lg bg-slate-50 border border-slate-200/80 text-[12px] text-slate-600">
                  <IconLock className="w-4 h-4 text-slate-400 shrink-0 mt-0.5" />
                  <div className="leading-relaxed">
                    <span className="font-medium text-slate-800">Perlindungan Data &amp; Neraca:</span>{' '}
                    Perubahan pengaturan default ini <span className="font-medium text-slate-800">hanya berlaku untuk produk baru</span> dan tidak mengubah metode produk lama yang sudah berjalan. Metode pada setiap produk akan terkunci otomatis setelah transaksi stok pertama tercatat.
                  </div>
                </div>

                {valuationChanged && (
                  <div className="flex items-start gap-2.5 p-3.5 rounded-lg bg-blue-50 border border-blue-200 text-[12px] text-blue-800">
                    <IconInfo className="w-4 h-4 text-blue-600 shrink-0 mt-0.5" />
                    <div className="leading-relaxed">
                      Anda akan mengubah default metode HPP dari <b>{initialValuationMethod}</b> menjadi{' '}
                      <b>{globalForm.default_valuation_method}</b>. Klik <b>Simpan Pengaturan</b> untuk mengaktifkan bagi produk baru berikutnya.
                    </div>
                  </div>
                )}
              </div>

              {/* SECTION 2: Trigger Pengurangan Stok */}
              <div className="p-6 space-y-3">
                <div>
                  <h3 className="text-[14px] font-semibold text-slate-900">
                    Trigger Pengurangan Stok Produk Fisik
                  </h3>
                  <p className="text-[13px] text-slate-500 mt-0.5 leading-relaxed">
                    Status pesanan yang memicu pemotongan kuantitas stok fisik di gudang.
                  </p>
                </div>

                <div className="flex flex-wrap gap-2 pt-1">
                  {STATUS_OPTIONS.map((st) => {
                    const isChecked = globalForm.global_stock_reduction_status.includes(st.id)
                    return (
                      <button
                        key={st.id}
                        type="button"
                        onClick={() => {
                          const current = globalForm.global_stock_reduction_status
                          const updated = isChecked
                            ? current.filter(s => s !== st.id)
                            : [...current, st.id]
                          setGlobalForm({
                            ...globalForm,
                            global_stock_reduction_status: updated.length ? updated : ['shipped', 'completed']
                          })
                        }}
                        className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-[12.5px] font-medium transition-all border cursor-pointer ${
                          isChecked
                            ? 'bg-blue-600 text-white border-blue-600'
                            : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                        }`}
                      >
                        {isChecked && <IconCheck className="w-3.5 h-3.5" />}
                        {st.label}
                      </button>
                    )
                  })}
                </div>
                <p className="text-[11.5px] text-slate-500">
                  Direkomendasikan: <b>Shipped (Dikirim)</b> dan <b>Completed (Selesai)</b>.
                </p>
              </div>

              {/* SECTION 3: Trigger Jurnal HPP */}
              <div className="p-6 space-y-3">
                <div>
                  <h3 className="text-[14px] font-semibold text-slate-900">
                    Trigger Pembaruan Jurnal HPP (Debit HPP &amp; Kredit Persediaan)
                  </h3>
                  <p className="text-[13px] text-slate-500 mt-0.5 leading-relaxed">
                    Jurnal rincian HPP per item (Debit 501000 &amp; Kredit 102000) diterbitkan saat transaksi mencapai status ini.
                  </p>
                </div>

                <div className="flex flex-wrap gap-2 pt-1">
                  {STATUS_OPTIONS.map((st) => {
                    const isChecked = globalForm.global_journal_hpp_status.includes(st.id)
                    return (
                      <button
                        key={st.id}
                        type="button"
                        onClick={() => {
                          const current = globalForm.global_journal_hpp_status
                          const updated = isChecked
                            ? current.filter(s => s !== st.id)
                            : [...current, st.id]
                          setGlobalForm({
                            ...globalForm,
                            global_journal_hpp_status: updated.length ? updated : ['shipped', 'completed']
                          })
                        }}
                        className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-[12.5px] font-medium transition-all border cursor-pointer ${
                          isChecked
                            ? 'bg-blue-600 text-white border-blue-600'
                            : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                        }`}
                      >
                        {isChecked && <IconCheck className="w-3.5 h-3.5" />}
                        {st.label}
                      </button>
                    )
                  })}
                </div>
                <p className="text-[11.5px] text-slate-500">
                  Jurnal HPP merinci setiap barang beserta SKU, kuantitas, dan HPP aktual sesuai metode valuasi produk.
                </p>
              </div>

              {/* SECTION 4: Persentase Default HPP Produk Baru (Integrasi) */}
              <div className="p-6 space-y-3">
                <div>
                  <h3 className="text-[14px] font-semibold text-slate-900">
                    Persentase Default HPP Produk Baru (Integrasi)
                  </h3>
                  <p className="text-[13px] text-slate-500 mt-0.5 leading-relaxed">
                    Acuan estimasi HPP dari harga jual ketika produk baru dibuat otomatis dari integrasi (WooCommerce, Marketplace, Accurate). Default: <b>0%</b>.
                  </p>
                </div>

                <div className="flex items-center gap-3 pt-1">
                  <div className="relative w-32">
                    <input
                      type="number"
                      min="0"
                      max="100"
                      value={globalForm.global_default_hpp_percentage}
                      onChange={(e) => {
                        const val = parseFloat(e.target.value)
                        setGlobalForm({
                          ...globalForm,
                          global_default_hpp_percentage: isNaN(val) ? 0 : Math.max(0, Math.min(100, val))
                        })
                      }}
                      className="w-full px-3 py-2 pr-8 border border-slate-200 rounded-md text-[13px] font-medium text-slate-900 bg-white tabular-nums focus:outline-none focus:ring-2 focus:ring-blue-500/15 focus:border-blue-500"
                    />
                    <span className="absolute right-3 top-2.5 text-xs font-medium text-slate-400">%</span>
                  </div>
                  <span className="text-[13px] text-slate-600">dari harga jual</span>
                </div>
                <p className="text-[11.5px] text-slate-500">
                  Contoh: Jika diset 60% dan harga jual Rp 100.000, HPP awal otomatis terisi Rp 60.000.
                </p>
              </div>

              {/* Footer Save Bar */}
              <div className="px-6 py-4 bg-slate-50/70 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                <div className="min-h-[20px]">
                  {saveSuccess && (
                    <div className="inline-flex items-center gap-1.5 text-[12.5px] font-medium text-emerald-700">
                      <IconCheckCircle className="w-4 h-4" />
                      Pengaturan stok &amp; HPP global berhasil disimpan untuk {activeBusinessName}.
                    </div>
                  )}
                  {errorMessage && (
                    <div className="inline-flex items-center gap-1.5 text-[12.5px] font-medium text-rose-700">
                      <IconAlertTriangle className="w-4 h-4" />
                      {errorMessage}
                    </div>
                  )}
                </div>

                <button
                  type="submit"
                  disabled={saving}
                  className="inline-flex items-center justify-center gap-2 px-5 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-md text-[13px] font-medium transition-colors disabled:opacity-50 cursor-pointer shrink-0"
                >
                  <IconSave className="w-4 h-4" />
                  {saving ? 'Menyimpan...' : 'Simpan Pengaturan'}
                </button>
              </div>
            </form>
          )}
        </div>
      </div>
    </SettingsLayout>
  )
}
