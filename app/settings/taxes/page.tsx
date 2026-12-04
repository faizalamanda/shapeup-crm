"use client"

import { useState, useEffect, useCallback, useRef } from 'react'
import SettingsLayout from '@/components/SettingsLayout'
import { useUserContext } from '@/components/UserContext'
import { TaxType } from '@/lib/taxEngine'

type TaxItem = {
  id: string
  business_id: string
  name: string
  short_code: string
  rate: number
  tax_type: TaxType
  is_inclusive_default: boolean
  is_default: boolean
  is_active: boolean
  account_id: string | null
  country_code: string
  sort_order: number
}

type COAAccount = {
  id: string
  code: string
  name: string
  type: 'LIABILITY' | 'ASSET'
  sub_type?: string | null
}

const COUNTRY_OPTIONS = [
  { code: 'ID', label: '🇮🇩 Indonesia (ID)' },
  { code: 'SG', label: '🇸🇬 Singapura (SG)' },
  { code: 'MY', label: '🇲🇾 Malaysia (MY)' }
]

export default function TaxSettingsPage() {
  const { activeBusiness, bizLoading } = useUserContext()
  const activeBusinessId = activeBusiness?.id || null

  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [countryCode, setCountryCode] = useState<string>('ID')
  const [taxes, setTaxes] = useState<TaxItem[]>([])
  const [taxAccounts, setTaxAccounts] = useState<COAAccount[]>([])
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; msg: string } | null>(null)

  // Modal state
  const [modalOpen, setModalOpen] = useState(false)
  const [editingTax, setEditingTax] = useState<TaxItem | null>(null)
  const [showAdvancedCoa, setShowAdvancedCoa] = useState(false)
  const prevModalOpenRef = useRef(false)

  const [formName, setFormName] = useState('')
  const [formShortCode, setFormShortCode] = useState('')
  const [formRate, setFormRate] = useState('11')
  const [formTaxType, setFormTaxType] = useState<TaxType>('sales_tax')
  const [formIsDefault, setFormIsDefault] = useState(false)
  const [formIsInclusive, setFormIsInclusive] = useState(false)
  const [formAccountId, setFormAccountId] = useState('')

  const loadTaxes = useCallback(async () => {
    if (!activeBusinessId) {
      setLoading(false)
      return
    }
    setLoading(true)
    try {
      const res = await fetch(`/api/taxes?include_accounts=true&business_id=${encodeURIComponent(activeBusinessId)}`)
      const json = await res.json().catch(() => null)
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || `Gagal memuat pengaturan pajak (Status: ${res.status})`)
      }
      setCountryCode(json.country_code || 'ID')
      setTaxes(Array.isArray(json.taxes) ? json.taxes : [])
      setTaxAccounts(Array.isArray(json.tax_accounts) ? json.tax_accounts : [])
    } catch (err: any) {
      setFeedback({ type: 'error', msg: err.message || 'Gagal memuat daftar pajak' })
    } finally {
      setLoading(false)
    }
  }, [activeBusinessId])

  useEffect(() => {
    if (!bizLoading && activeBusinessId) {
      loadTaxes()
    } else if (!bizLoading && !activeBusinessId) {
      setLoading(false)
    }
  }, [bizLoading, activeBusinessId, loadTaxes])

  // One-time transition guard on modal open
  useEffect(() => {
    if (modalOpen && !prevModalOpenRef.current) {
      if (editingTax) {
        setFormName(editingTax.name)
        setFormShortCode(editingTax.short_code)
        setFormRate(String(editingTax.rate))
        setFormTaxType(editingTax.tax_type)
        setFormIsDefault(Boolean(editingTax.is_default))
        setFormIsInclusive(Boolean(editingTax.is_inclusive_default))
        setFormAccountId(editingTax.account_id || '')
        setShowAdvancedCoa(false)
      } else {
        setFormName('')
        setFormShortCode('')
        setFormRate('11')
        setFormTaxType('sales_tax')
        setFormIsDefault(false)
        setFormIsInclusive(false)
        setFormAccountId('')
        setShowAdvancedCoa(false)
      }
    }
    prevModalOpenRef.current = modalOpen
  }, [modalOpen, editingTax])

  const openCreateModal = () => {
    setEditingTax(null)
    setModalOpen(true)
  }

  const openEditModal = (tax: TaxItem) => {
    setEditingTax(tax)
    setModalOpen(true)
  }

  const handleCountryChange = async (nextCountry: string) => {
    if (!activeBusinessId) return
    setCountryCode(nextCountry)
    setFeedback(null)
    try {
      const res = await fetch('/api/taxes', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          business_id: activeBusinessId,
          action: 'update_country',
          country_code: nextCountry,
          seed_presets: true
        })
      })
      const json = await res.json().catch(() => null)
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || 'Gagal mengubah negara pajak')
      }
      setTaxes(Array.isArray(json.taxes) ? json.taxes : [])
      setFeedback({ type: 'success', msg: `Negara pajak diperbarui ke ${nextCountry} beserta preset standarnya.` })
    } catch (err: any) {
      setFeedback({ type: 'error', msg: err.message || 'Gagal memperbarui negara' })
    }
  }

  const handleSaveTax = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!activeBusinessId) return
    const cleanName = formName.trim()
    const numRate = Number(formRate)
    if (!cleanName) {
      setFeedback({ type: 'error', msg: 'Nama pajak wajib diisi.' })
      return
    }
    if (!Number.isFinite(numRate) || numRate < 0 || numRate > 100) {
      setFeedback({ type: 'error', msg: 'Tarif pajak harus di antara 0% sampai 100%.' })
      return
    }

    setSaving(true)
    setFeedback(null)
    try {
      const payload = {
        business_id: activeBusinessId,
        name: cleanName,
        short_code: (formShortCode.trim() || cleanName).slice(0, 12),
        rate: numRate,
        tax_type: formTaxType,
        is_default: formTaxType === 'sales_tax' ? formIsDefault : false,
        is_inclusive_default: formTaxType === 'sales_tax' ? formIsInclusive : false,
        account_id: formAccountId || null
      }

      const url = editingTax ? `/api/taxes/${editingTax.id}` : '/api/taxes'
      const method = editingTax ? 'PATCH' : 'POST'
      const res = await fetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      })
      const json = await res.json().catch(() => null)
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || 'Gagal menyimpan pajak')
      }

      setModalOpen(false)
      setFeedback({
        type: 'success',
        msg: editingTax ? `Pajak "${cleanName}" berhasil diperbarui.` : `Pajak "${cleanName}" berhasil ditambahkan.`
      })
      await loadTaxes()
    } catch (err: any) {
      setFeedback({ type: 'error', msg: err.message || 'Terjadi kesalahan saat menyimpan pajak' })
    } finally {
      setSaving(false)
    }
  }

  const handleToggleActive = async (tax: TaxItem) => {
    if (!activeBusinessId) return
    setFeedback(null)
    try {
      const res = await fetch(`/api/taxes/${tax.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          business_id: activeBusinessId,
          is_active: !tax.is_active
        })
      })
      const json = await res.json().catch(() => null)
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || 'Gagal mengubah status pajak')
      }
      await loadTaxes()
    } catch (err: any) {
      setFeedback({ type: 'error', msg: err.message })
    }
  }

  const handleSetDefault = async (tax: TaxItem) => {
    if (!activeBusinessId || tax.tax_type !== 'sales_tax') return
    setFeedback(null)
    try {
      const res = await fetch(`/api/taxes/${tax.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          business_id: activeBusinessId,
          is_default: !tax.is_default
        })
      })
      const json = await res.json().catch(() => null)
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || 'Gagal memperbarui pajak default')
      }
      await loadTaxes()
    } catch (err: any) {
      setFeedback({ type: 'error', msg: err.message })
    }
  }

  const accountMap = new Map(taxAccounts.map(a => [a.id, a]))
  const filteredAccountsForForm = taxAccounts.filter(a =>
    formTaxType === 'withholding_tax' ? a.type === 'ASSET' : a.type === 'LIABILITY'
  )

  return (
    <SettingsLayout>
      <div className="max-w-4xl mx-auto p-4 sm:p-6 lg:p-8 space-y-6">
        {/* Header */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 border-b border-[#E2E2DC] pb-5">
          <div>
            <h1 className="text-xl font-black text-[#1C1C1A] tracking-tight">
              🏛️ Pajak & Tarif Invoice
            </h1>
            <p className="text-xs text-[#6B6B63] mt-1">
              Kelola tarif PPN, PB1, PPh 23, atau pajak kustom bisnis Anda untuk dipakai langsung di Invoice.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2.5">
            <select
              value={countryCode}
              onChange={e => handleCountryChange(e.target.value)}
              className="px-3 py-2 text-xs font-bold bg-white border border-[#E2E2DC] rounded-xl text-[#1C1C1A] focus:outline-none focus:ring-2 focus:ring-blue-500/20"
              title="Negara Preset Pajak"
            >
              {COUNTRY_OPTIONS.map(c => (
                <option key={c.code} value={c.code}>
                  {c.label}
                </option>
              ))}
            </select>
            <button
              type="button"
              onClick={openCreateModal}
              className="px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold rounded-xl shadow-xs transition cursor-pointer"
            >
              + Tambah Pajak Baru
            </button>
          </div>
        </div>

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

        {/* Tax List */}
        {loading ? (
          <div className="bg-white border border-[#E2E2DC] rounded-2xl p-8 text-center text-xs font-bold text-[#8C8C82] animate-pulse">
            Memuat daftar pajak bisnis...
          </div>
        ) : taxes.length === 0 ? (
          <div className="bg-white border border-[#E2E2DC] rounded-2xl p-8 text-center space-y-3">
            <p className="text-sm font-bold text-[#1C1C1A]">Belum ada tarif pajak terdaftar.</p>
            <p className="text-xs text-[#6B6B63]">Klik tombol Tambah Pajak Baru untuk membuat tarif pajak kustom Anda.</p>
          </div>
        ) : (
          <div className="bg-white border border-[#E2E2DC] rounded-2xl divide-y divide-[#EBEBEA] shadow-xs overflow-hidden">
            {taxes.map(tax => {
              const linkedAcc = tax.account_id ? accountMap.get(tax.account_id) : null
              const isWithholding = tax.tax_type === 'withholding_tax'
              return (
                <div
                  key={tax.id}
                  className={`p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4 transition ${
                    tax.is_active ? 'bg-white' : 'bg-[#F9F9F8] opacity-75'
                  }`}
                >
                  <div className="space-y-1.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-sm font-black text-[#1C1C1A]">{tax.name}</span>
                      <span className="px-2 py-0.5 text-[10px] font-bold bg-[#F4F4F0] text-[#55554F] rounded-md border border-[#E2E2DC]">
                        {tax.short_code} · {tax.rate}%
                      </span>
                      <span
                        className={`px-2 py-0.5 text-[10px] font-bold rounded-md ${
                          isWithholding
                            ? 'bg-amber-50 text-amber-800 border border-amber-200'
                            : 'bg-blue-50 text-blue-700 border border-blue-200'
                        }`}
                      >
                        {isWithholding ? '− Memotong Tagihan (B2B)' : '+ Menambah Tagihan'}
                      </span>
                      {tax.is_default && (
                        <span className="px-2 py-0.5 text-[10px] font-bold bg-emerald-50 text-emerald-700 border border-emerald-200 rounded-md">
                          ★ Default Invoice Baru
                        </span>
                      )}
                      {tax.is_inclusive_default && (
                        <span className="px-2 py-0.5 text-[10px] font-bold bg-purple-50 text-purple-700 border border-purple-200 rounded-md">
                          Harga Inklusif
                        </span>
                      )}
                    </div>
                    <div className="text-[11px] text-[#6B6B63]">
                      Akun Jurnal:{' '}
                      <span className="font-semibold text-[#1C1C1A]">
                        {linkedAcc
                          ? `[${linkedAcc.code}] ${linkedAcc.name}`
                          : isWithholding
                          ? '[105100] Pajak Dibayar di Muka'
                          : '[201200] Hutang Pajak (PPN/PPh)'}
                      </span>
                    </div>
                  </div>

                  <div className="flex items-center gap-2 self-end sm:self-center">
                    {tax.tax_type === 'sales_tax' && tax.is_active && (
                      <button
                        type="button"
                        onClick={() => handleSetDefault(tax)}
                        className={`px-2.5 py-1.5 text-[11px] font-bold rounded-lg border transition cursor-pointer ${
                          tax.is_default
                            ? 'bg-emerald-50 border-emerald-300 text-emerald-700 hover:bg-emerald-100'
                            : 'bg-white border-[#E2E2DC] text-[#6B6B63] hover:bg-[#F7F7F5]'
                        }`}
                      >
                        {tax.is_default ? 'Lepas Default' : 'Jadikan Default'}
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() => openEditModal(tax)}
                      className="px-3 py-1.5 text-[11px] font-bold bg-white border border-[#E2E2DC] text-[#1C1C1A] hover:bg-[#F7F7F5] rounded-lg transition cursor-pointer"
                    >
                      Edit
                    </button>

                    <button
                      type="button"
                      onClick={() => handleToggleActive(tax)}
                      className={`px-3 py-1.5 text-[11px] font-bold rounded-lg border transition cursor-pointer ${
                        tax.is_active
                          ? 'bg-emerald-600 border-emerald-600 text-white hover:bg-emerald-700'
                          : 'bg-gray-200 border-gray-300 text-gray-700 hover:bg-gray-300'
                      }`}
                    >
                      {tax.is_active ? 'Aktif' : 'Nonaktif'}
                    </button>
                  </div>
                </div>
              )
            })}
          </div>
        )}

        {/* Educational Tip */}
        <div className="p-4 bg-[#F7F7F5] border border-[#E2E2DC] rounded-2xl text-xs text-[#6B6B63] space-y-1.5">
          <div className="font-bold text-[#1C1C1A] flex items-center gap-1.5">
            <span>📘</span>
            <span>Bagaimana Pajak Ini Dicatat di Laporan Keuangan?</span>
          </div>
          <p className="leading-relaxed">
            <strong>PPN / PB1 (Menambah Tagihan)</strong> otomatis masuk ke akun Kewajiban Neraca (<code>201200 Hutang Pajak</code>), sehingga <strong>tidak menggelembungkan Omzet atau EBITDA</strong> di Laporan Laba Rugi. Perubahan tarif di masa depan juga tidak akan pernah mengubah angka pada invoice lama yang sudah diterbitkan.
          </p>
        </div>
      </div>

      {/* Add / Edit Tax Modal */}
      {modalOpen && (
        <div className="fixed inset-0 z-50 bg-black/40 backdrop-blur-[1px] flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl border border-[#E2E2DC] shadow-xl w-full max-w-md overflow-hidden">
            <div className="px-5 py-4 border-b border-[#EBEBEA] flex items-center justify-between">
              <h2 className="text-sm font-black text-[#1C1C1A]">
                {editingTax ? `Edit Pajak: ${editingTax.name}` : 'Tambah Pajak Kustom Baru'}
              </h2>
              <button
                type="button"
                onClick={() => setModalOpen(false)}
                className="text-gray-400 hover:text-gray-700 font-bold text-sm cursor-pointer"
              >
                ✕
              </button>
            </div>

            <form onSubmit={handleSaveTax} className="p-5 space-y-4">
              <div>
                <label className="block text-[11px] font-bold text-[#55554F] mb-1">
                  Nama Pajak *
                </label>
                <input
                  type="text"
                  required
                  placeholder="Contoh: PPN 11%, PB1 10%, Service Charge 5%"
                  value={formName}
                  onChange={e => setFormName(e.target.value)}
                  className="w-full px-3 py-2 text-xs rounded-xl border border-[#E2E2DC] focus:outline-none focus:ring-2 focus:ring-blue-500/20"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-[11px] font-bold text-[#55554F] mb-1">
                    Tarif (%) *
                  </label>
                  <input
                    type="number"
                    step="0.01"
                    min="0"
                    max="100"
                    required
                    value={formRate}
                    onChange={e => setFormRate(e.target.value)}
                    className="w-full px-3 py-2 text-xs rounded-xl border border-[#E2E2DC] focus:outline-none focus:ring-2 focus:ring-blue-500/20"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-bold text-[#55554F] mb-1">
                    Singkatan di Invoice
                  </label>
                  <input
                    type="text"
                    maxLength={12}
                    placeholder="Contoh: PPN"
                    value={formShortCode}
                    onChange={e => setFormShortCode(e.target.value)}
                    className="w-full px-3 py-2 text-xs rounded-xl border border-[#E2E2DC] focus:outline-none focus:ring-2 focus:ring-blue-500/20"
                  />
                </div>
              </div>

              <div>
                <label className="block text-[11px] font-bold text-[#55554F] mb-1">
                  Sifat Pajak
                </label>
                <select
                  value={formTaxType}
                  onChange={e => setFormTaxType(e.target.value as TaxType)}
                  className="w-full px-3 py-2 text-xs font-semibold rounded-xl border border-[#E2E2DC] bg-white focus:outline-none focus:ring-2 focus:ring-blue-500/20"
                >
                  <option value="sales_tax">+ Menambah Tagihan (PPN / PB1 / Service)</option>
                  <option value="withholding_tax">− Memotong Tagihan B2B (PPh 23 / PPh Final)</option>
                </select>
              </div>

              {formTaxType === 'sales_tax' && (
                <div className="space-y-2 pt-1">
                  <label className="flex items-center gap-2 text-xs text-[#1C1C1A] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={formIsDefault}
                      onChange={e => setFormIsDefault(e.target.checked)}
                      className="rounded border-gray-300"
                    />
                    <span>Jadikan pajak default otomatis pada Invoice baru</span>
                  </label>

                  <label className="flex items-center gap-2 text-xs text-[#1C1C1A] cursor-pointer">
                    <input
                      type="checkbox"
                      checked={formIsInclusive}
                      onChange={e => setFormIsInclusive(e.target.checked)}
                      className="rounded border-gray-300"
                    />
                    <span>Harga produk default sudah termasuk pajak (Inklusif)</span>
                  </label>
                </div>
              )}

              {/* Collapsible Accounting Accordion */}
              <div className="border border-[#EBEBEA] rounded-xl overflow-hidden">
                <button
                  type="button"
                  onClick={() => setShowAdvancedCoa(!showAdvancedCoa)}
                  className="w-full px-3.5 py-2.5 bg-[#F9F9F8] text-left text-[11px] font-bold text-[#55554F] flex items-center justify-between cursor-pointer"
                >
                  <span>⚙️ Pengaturan Akuntansi (Opsional)</span>
                  <span>{showAdvancedCoa ? '▲' : '▼'}</span>
                </button>
                {showAdvancedCoa && (
                  <div className="p-3.5 space-y-2 bg-white">
                    <label className="block text-[11px] font-semibold text-[#6B6B63]">
                      Akun Bagan Akun (COA) Tujuan
                    </label>
                    <select
                      value={formAccountId}
                      onChange={e => setFormAccountId(e.target.value)}
                      className="w-full px-3 py-2 text-xs rounded-xl border border-[#E2E2DC] bg-white focus:outline-none"
                    >
                      <option value="">
                        Otomatis ({formTaxType === 'withholding_tax' ? '105100 Pajak Dibayar di Muka' : '201200 Hutang Pajak'})
                      </option>
                      {filteredAccountsForForm.map(acc => (
                        <option key={acc.id} value={acc.id}>
                          [{acc.code}] {acc.name}
                        </option>
                      ))}
                    </select>
                  </div>
                )}
              </div>

              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setModalOpen(false)}
                  className="px-4 py-2 text-xs font-bold text-[#6B6B63] hover:bg-[#F4F4F0] rounded-xl cursor-pointer"
                >
                  Batal
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="px-4 py-2 bg-blue-600 hover:bg-blue-700 disabled:opacity-60 text-white text-xs font-bold rounded-xl cursor-pointer"
                >
                  {saving ? 'Menyimpan...' : 'Simpan Pajak'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </SettingsLayout>
  )
}

