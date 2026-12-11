"use client"

import { useState, useEffect, useRef } from 'react'
import { FullScreenModal } from '@/components/ui/FullScreenModal'
import { CustomerAddressForm, AddressData, EMPTY_ADDRESS } from '@/components/CustomerAddressForm'
import { useModalBackHandler } from '@/hooks/useModalBackHandler'
import {
  type ContactDirectoryItem,
  type ContactAccessFlags,
  notifyContactDirectoryUpdate
} from '@/lib/contactDirectoryStore'
import type { ContactBankAccount, ContactType } from '@/lib/contactHelper'

interface ContactFormModalProps {
  isOpen: boolean
  onClose: () => void
  businessId: string
  initialContact?: ContactDirectoryItem | null
  defaultRole?: 'customer' | 'vendor' | 'dual'
  access?: ContactAccessFlags
  onSaved?: (saved: ContactDirectoryItem) => void
}

const TERM_PRESETS = [
  { label: 'Tunai (COD)', days: 0 },
  { label: 'NET 7', days: 7 },
  { label: 'NET 14', days: 14 },
  { label: 'NET 30', days: 30 },
]

export function ContactFormModal({
  isOpen,
  onClose,
  businessId,
  initialContact = null,
  defaultRole = 'customer',
  access,
  onSaved
}: ContactFormModalProps) {
  const canCustomer = access ? access.canViewCustomers : true
  const canVendor = access ? access.canViewVendors : true

  // ─── Form States (All Hooks Unconditional at Top) ────────────────────────
  const [isCustomer, setIsCustomer] = useState(true)
  const [isVendor, setIsVendor] = useState(false)
  const [isOther, setIsOther] = useState(false)
  const [contactType, setContactType] = useState<ContactType>('individual')

  const [name, setName] = useState('')
  const [phone, setPhone] = useState('')
  const [email, setEmail] = useState('')
  const [category, setCategory] = useState('General')
  const [address, setAddress] = useState<AddressData>(EMPTY_ADDRESS)
  const [addressText, setAddressText] = useState('')

  const [notes, setNotes] = useState('')
  const [company, setCompany] = useState('')
  const [jobTitle, setJobTitle] = useState('')
  const [leadSource, setLeadSource] = useState('')
  const [tags, setTags] = useState<string[]>([])
  const [newTagInput, setNewTagInput] = useState('')

  // Customer specific
  const [creditLimit, setCreditLimit] = useState('0')
  const [shopee, setShopee] = useState('')
  const [tiktok, setTiktok] = useState('')
  const [tokopedia, setTokopedia] = useState('')
  const [otherPlatform, setOtherPlatform] = useState('')
  const [otherHandle, setOtherHandle] = useState('')

  // Vendor specific
  const [taxId, setTaxId] = useState('')
  const [paymentTermsDays, setPaymentTermsDays] = useState<number>(0)
  const [bankAccounts, setBankAccounts] = useState<ContactBankAccount[]>([])

  // Action states
  const [saving, setSaving] = useState(false)
  const [errorMessage, setErrorMessage] = useState('')
  const [duplicateConflict, setDuplicateConflict] = useState<ContactDirectoryItem | null>(null)

  const prevIsOpenRef = useRef(false)

  // Register nested duplicate confirmation dialog to LIFO Back handler
  useModalBackHandler(Boolean(duplicateConflict), () => setDuplicateConflict(null))

  // One-Time Transition Guard (AGENTS.md Rule #18 / mobile-modal-ux #11)
  useEffect(() => {
    const isTransitionToOpen = isOpen && !prevIsOpenRef.current
    prevIsOpenRef.current = isOpen
    if (!isTransitionToOpen) return

    setErrorMessage('')
    setDuplicateConflict(null)
    setSaving(false)
    setNewTagInput('')

    if (initialContact) {
      setIsCustomer(initialContact.is_customer)
      setIsVendor(initialContact.is_vendor)
      setIsOther(initialContact.is_other)
      setContactType(initialContact.contact_type || 'individual')
      setName(initialContact.name || '')
      setPhone(initialContact.phone || '')
      setEmail(initialContact.email || '')
      setCategory(initialContact.category || 'General')
      setAddress(
        initialContact.address_data && typeof initialContact.address_data === 'object'
          ? { ...EMPTY_ADDRESS, ...initialContact.address_data }
          : { ...EMPTY_ADDRESS }
      )
      setAddressText(initialContact.address_text || '')

      const meta = initialContact.metadata || {}
      setNotes(meta.notes || '')
      setCompany(meta.company || '')
      setJobTitle(meta.job_title || '')
      setLeadSource(meta.lead_source || '')
      setTags(Array.isArray(meta.tags) ? meta.tags : [])

      setCreditLimit(String(initialContact.credit_limit || 0))
      const mk = meta.marketplace_profiles || {}
      setShopee(mk.shopee || '')
      setTiktok(mk.tiktok || '')
      setTokopedia(mk.tokopedia || '')
      setOtherPlatform(mk.other_platform || '')
      setOtherHandle(mk.other_handle || '')

      setTaxId(initialContact.tax_id || '')
      setPaymentTermsDays(initialContact.payment_terms_days || 0)
      setBankAccounts(
        Array.isArray(initialContact.bank_accounts) ? initialContact.bank_accounts : []
      )
    } else {
      const defCust = (defaultRole === 'customer' || defaultRole === 'dual') && canCustomer
      const defVend = (defaultRole === 'vendor' || defaultRole === 'dual') && canVendor
      setIsCustomer(defCust || (!defVend && canCustomer))
      setIsVendor(defVend)
      setIsOther(false)
      setContactType('individual')
      setName('')
      setPhone('')
      setEmail('')
      setCategory('General')
      setAddress({ ...EMPTY_ADDRESS })
      setAddressText('')
      setNotes('')
      setCompany('')
      setJobTitle('')
      setLeadSource('')
      setTags([])
      setCreditLimit('0')
      setShopee('')
      setTiktok('')
      setTokopedia('')
      setOtherPlatform('')
      setOtherHandle('')
      setTaxId('')
      setPaymentTermsDays(0)
      setBankAccounts([])
    }
  }, [isOpen, initialContact, defaultRole, canCustomer, canVendor])

  const handleAddTag = () => {
    const clean = newTagInput.trim().toUpperCase()
    if (!clean) return
    if (!tags.includes(clean)) setTags([...tags, clean])
    setNewTagInput('')
  }

  const handleAddBankRow = () => {
    setBankAccounts(prev => [
      ...prev,
      {
        bank_name: '',
        account_number: '',
        account_holder: name.trim() || '',
        is_primary: prev.length === 0
      }
    ])
  }

  const handleUpdateBankRow = (idx: number, field: keyof ContactBankAccount, val: any) => {
    setBankAccounts(prev =>
      prev.map((row, i) => {
        if (field === 'is_primary') {
          return { ...row, is_primary: i === idx }
        }
        return i === idx ? { ...row, [field]: val } : row
      })
    )
  }

  const handleRemoveBankRow = (idx: number) => {
    setBankAccounts(prev => {
      const next = prev.filter((_, i) => i !== idx)
      if (next.length > 0 && !next.some(b => b.is_primary)) {
        next[0] = { ...next[0], is_primary: true }
      }
      return next
    })
  }

  const submitPayload = async (skipDuplicateCheck = false) => {
    if (!name.trim()) {
      setErrorMessage('Nama kontak wajib diisi.')
      return
    }
    if (!isCustomer && !isVendor && !isOther) {
      setErrorMessage('Pilih minimal satu peran (Pelanggan, Pemasok, atau Lainnya).')
      return
    }

    setSaving(true)
    setErrorMessage('')

    const mkProfiles: Record<string, string> = {}
    if (shopee.trim()) mkProfiles.shopee = shopee.trim().replace(/^@/, '')
    if (tiktok.trim()) mkProfiles.tiktok = tiktok.trim().replace(/^@/, '')
    if (tokopedia.trim()) mkProfiles.tokopedia = tokopedia.trim().replace(/^@/, '')
    if (otherHandle.trim()) {
      mkProfiles.other_platform = otherPlatform.trim() || 'Lainnya'
      mkProfiles.other_handle = otherHandle.trim().replace(/^@/, '')
    }

    const hasAddressInput = Boolean(
      address.address_line1.trim() ||
      address.address_line2.trim() ||
      address.subdistrict.trim() ||
      address.city.trim() ||
      address.state.trim() ||
      address.postcode.trim()
    )

    const payload: Record<string, any> = {
      business_id: businessId,
      is_customer: isCustomer,
      is_vendor: isVendor,
      is_other: isOther,
      contact_type: contactType,
      name: name.trim(),
      phone: phone.trim() || null,
      email: email.trim() || null,
      category: category || 'General',
      address_text: !hasAddressInput && addressText.trim() ? addressText.trim() : undefined,
      address_data: hasAddressInput ? address : (initialContact ? initialContact.address_data : null),
      replace_marketplace_profiles: true,
      metadata: {
        notes: notes.trim() || null,
        company: company.trim() || null,
        job_title: jobTitle.trim() || null,
        lead_source: leadSource.trim() || null,
        tags,
        marketplace_profiles: mkProfiles
      }
    }

    if (canCustomer) {
      payload.credit_limit = Number(creditLimit || 0)
    }
    // tax_id is a universal identity field for every contact role
    payload.tax_id = taxId.trim() || null
    if (canVendor) {
      payload.payment_terms_days = Number(paymentTermsDays || 0)
      payload.bank_accounts = bankAccounts.filter(
        b => b.bank_name.trim() || b.account_number.trim()
      )
    }
    if (skipDuplicateCheck) {
      payload.skip_duplicate_check = true
    }

    try {
      const isEdit = Boolean(initialContact?.id)
      const url = isEdit ? `/api/contacts/${initialContact!.id}` : '/api/contacts'
      const res = await fetch(url, {
        method: isEdit ? 'PATCH' : 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-business-id': businessId
        },
        body: JSON.stringify(payload)
      })
      const json = await res.json().catch(() => ({}))

      if (res.status === 409 && json.duplicate_found && json.existing_contact) {
        setDuplicateConflict(json.existing_contact)
        setSaving(false)
        return
      }

      if (!res.ok) {
        throw new Error(json?.error || 'Gagal menyimpan kontak')
      }

      const saved = json.contact as ContactDirectoryItem
      notifyContactDirectoryUpdate(saved, 'upsert', businessId)
      onSaved?.(saved)
      onClose()
    } catch (err: any) {
      setErrorMessage(err?.message || 'Terjadi kesalahan saat menyimpan kontak')
    } finally {
      setSaving(false)
    }
  }

  const handleUseExistingAndPromote = async () => {
    if (!duplicateConflict) return
    setSaving(true)
    setErrorMessage('')
    try {
      const nextIsCustomer = duplicateConflict.is_customer || isCustomer
      const nextIsVendor = duplicateConflict.is_vendor || isVendor
      const res = await fetch(`/api/contacts/${duplicateConflict.id}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'x-business-id': businessId
        },
        body: JSON.stringify({
          business_id: businessId,
          is_customer: nextIsCustomer,
          is_vendor: nextIsVendor,
          archived: false
        })
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json?.error || 'Gagal menghubungkan kontak')

      const updated = json.contact as ContactDirectoryItem
      notifyContactDirectoryUpdate(updated, 'upsert', businessId)
      setDuplicateConflict(null)
      onSaved?.(updated)
      onClose()
    } catch (err: any) {
      setErrorMessage(err?.message || 'Gagal mengaktifkan peran pada kontak yang ada')
      setDuplicateConflict(null)
    } finally {
      setSaving(false)
    }
  }

  const isEdit = Boolean(initialContact?.id)

  return (
    <FullScreenModal
      isOpen={isOpen}
      onClose={onClose}
      desktopSize="md"
      title={isEdit ? `Edit Kontak: ${initialContact?.name}` : 'Tambah Kontak Baru'}
      description="Satu profil kontak dapat berperan sebagai Pelanggan, Pemasok/Vendor, atau keduanya sekaligus."
      footer={
        <div className="flex flex-wrap items-center justify-end gap-2.5 w-full">
          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            className="px-4 py-2.5 rounded-xl border border-slate-300 bg-white text-slate-700 text-xs font-bold hover:bg-slate-50 transition-colors cursor-pointer disabled:opacity-50"
          >
            Batal
          </button>
          <button
            type="button"
            onClick={() => submitPayload(false)}
            disabled={saving}
            className="px-5 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-extrabold shadow-xs transition-colors cursor-pointer disabled:opacity-50"
          >
            {saving ? 'Menyimpan...' : isEdit ? 'Simpan Perubahan' : 'Simpan Kontak'}
          </button>
        </div>
      }
    >
      <div className="space-y-5 pb-2">
        {errorMessage && (
          <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs font-semibold text-rose-700">
            {errorMessage}
          </div>
        )}

        {/* Section 1: Role Pills & Entity Type */}
        <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-4 space-y-4">
          <div>
            <label className="block text-[11px] font-extrabold uppercase tracking-wider text-slate-600 mb-2">
              Peran Kontak (Bisa Pilih Lebih Dari Satu)
            </label>
            <div className="flex flex-wrap gap-2">
              {canCustomer && (
                <button
                  type="button"
                  onClick={() => setIsCustomer(v => !v)}
                  className={`px-3.5 py-2 rounded-xl text-xs font-bold border transition-all cursor-pointer flex items-center gap-2 ${
                    isCustomer
                      ? 'bg-blue-600 text-white border-blue-600 shadow-xs'
                      : 'bg-white text-slate-600 border-slate-300 hover:bg-slate-50'
                  }`}
                >
                  <span>{isCustomer ? '✓' : '+'}</span>
                  <span>Pelanggan (Customer)</span>
                </button>
              )}
              {canVendor && (
                <button
                  type="button"
                  onClick={() => setIsVendor(v => !v)}
                  className={`px-3.5 py-2 rounded-xl text-xs font-bold border transition-all cursor-pointer flex items-center gap-2 ${
                    isVendor
                      ? 'bg-amber-600 text-white border-amber-600 shadow-xs'
                      : 'bg-white text-slate-600 border-slate-300 hover:bg-slate-50'
                  }`}
                >
                  <span>{isVendor ? '✓' : '+'}</span>
                  <span>Pemasok (Vendor)</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => setIsOther(v => !v)}
                className={`px-3.5 py-2 rounded-xl text-xs font-bold border transition-all cursor-pointer flex items-center gap-2 ${
                  isOther
                    ? 'bg-slate-800 text-white border-slate-800 shadow-xs'
                    : 'bg-white text-slate-600 border-slate-300 hover:bg-slate-50'
                }`}
              >
                <span>{isOther ? '✓' : '+'}</span>
                <span>Mitra Lainnya</span>
              </button>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 pt-1 border-t border-slate-200/80">
            <span className="text-[11px] font-bold text-slate-500 mr-1">Tipe Entitas:</span>
            <button
              type="button"
              onClick={() => setContactType('individual')}
              className={`px-3 py-1.5 rounded-lg text-xs font-bold border cursor-pointer ${
                contactType === 'individual'
                  ? 'bg-white border-slate-800 text-slate-900 shadow-2xs'
                  : 'bg-transparent border-transparent text-slate-500 hover:text-slate-800'
              }`}
            >
              👤 Perorangan
            </button>
            <button
              type="button"
              onClick={() => setContactType('company')}
              className={`px-3 py-1.5 rounded-lg text-xs font-bold border cursor-pointer ${
                contactType === 'company'
                  ? 'bg-white border-slate-800 text-slate-900 shadow-2xs'
                  : 'bg-transparent border-transparent text-slate-500 hover:text-slate-800'
              }`}
            >
              🏢 Perusahaan / PT / Toko
            </button>
          </div>
        </div>

        {/* Section 2: Core Identity */}
        <div className="space-y-3.5">
          <div>
            <label className="block text-xs font-bold text-slate-700 mb-1">
              {contactType === 'company' ? 'Nama Perusahaan / Toko *' : 'Nama Lengkap *'}
            </label>
            <input
              type="text"
              value={name}
              onChange={e => setName(e.target.value)}
              placeholder={contactType === 'company' ? 'Misal: PT Sumber Makmur Jaya' : 'Misal: Budi Santoso'}
              className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 text-sm font-semibold text-slate-900 focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20 outline-none"
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                No. HP / WhatsApp
              </label>
              <input
                type="tel"
                value={phone}
                onChange={e => setPhone(e.target.value)}
                placeholder="081234567890 (otomatis 628...)"
                className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 text-sm font-semibold text-slate-900 focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20 outline-none"
              />
            </div>
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                Email
              </label>
              <input
                type="email"
                value={email}
                onChange={e => setEmail(e.target.value)}
                placeholder="nama@perusahaan.com"
                className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 text-sm font-semibold text-slate-900 focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20 outline-none"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                {contactType === 'company' ? 'Nama PIC / Kontak Utama' : 'Instansi / Perusahaan'}
              </label>
              <input
                type="text"
                value={company}
                onChange={e => setCompany(e.target.value)}
                placeholder={contactType === 'company' ? 'Nama PIC' : 'Nama tempat kerja / usaha'}
                className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 text-xs font-semibold text-slate-800 focus:border-blue-500 outline-none"
              />
            </div>
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-1">
                Jabatan / Divisi
              </label>
              <input
                type="text"
                value={jobTitle}
                onChange={e => setJobTitle(e.target.value)}
                placeholder="Misal: Purchasing / Owner"
                className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 text-xs font-semibold text-slate-800 focus:border-blue-500 outline-none"
              />
            </div>
          </div>

          {/* Universal tax identity (Odoo res.partner style): applies to customers, vendors, and others */}
          <div>
            <label className="block text-xs font-bold text-slate-700 mb-1">
              NPWP / NIK Faktur Pajak
            </label>
            <input
              type="text"
              value={taxId}
              onChange={e => setTaxId(e.target.value)}
              placeholder="00.000.000.0-000.000 atau 16 digit NIK/NPWP"
              className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 text-xs font-semibold text-slate-800 focus:border-blue-500 outline-none"
            />
          </div>
        </div>

        {/* Section 3: Structured Address */}
        <div className="rounded-xl border border-slate-200 p-4 space-y-3">
          <div className="flex items-center justify-between">
            <span className="text-xs font-extrabold uppercase tracking-wider text-slate-700">
              Alamat Lengkap
            </span>
          </div>
          {addressText && !address.address_line1 && (
            <div className="rounded-lg bg-amber-50 border border-amber-200 px-3 py-2 text-[11px] text-amber-800">
              Alamat lama (teks): <strong>{addressText}</strong>
            </div>
          )}
          <CustomerAddressForm value={address} onChange={setAddress} />
        </div>

        {/* Section 4: Progressive Disclosure — Customer Fields */}
        {isCustomer && canCustomer && (
          <div className="rounded-xl border border-blue-200/80 bg-blue-50/30 p-4 space-y-3.5">
            <h3 className="text-xs font-extrabold uppercase tracking-wider text-blue-800">
              Pengaturan Pelanggan
            </h3>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div>
                <label className="block text-[11px] font-bold text-slate-700 mb-1">Kategori / Tier</label>
                <select
                  value={category}
                  onChange={e => setCategory(e.target.value)}
                  className="w-full px-3 py-2 rounded-xl border border-slate-300 bg-white text-xs font-semibold text-slate-800 outline-none"
                >
                  <option value="General">General</option>
                  <option value="VIP">VIP</option>
                  <option value="Reseller">Reseller</option>
                  <option value="Grosir">Grosir</option>
                  <option value="Corporate">Corporate</option>
                </select>
              </div>
              <div>
                <label className="block text-[11px] font-bold text-slate-700 mb-1">Sumber Lead</label>
                <input
                  type="text"
                  value={leadSource}
                  onChange={e => setLeadSource(e.target.value)}
                  placeholder="Instagram, POS, Referral..."
                  className="w-full px-3 py-2 rounded-xl border border-slate-300 bg-white text-xs font-semibold text-slate-800 outline-none"
                />
              </div>
              <div>
                <label className="block text-[11px] font-bold text-slate-700 mb-1">Limit Piutang (Rp)</label>
                <input
                  type="number"
                  min={0}
                  value={creditLimit}
                  onChange={e => setCreditLimit(e.target.value)}
                  className="w-full px-3 py-2 rounded-xl border border-slate-300 bg-white text-xs font-semibold text-slate-800 outline-none"
                />
              </div>
            </div>

            <div>
              <label className="block text-[11px] font-bold text-slate-700 mb-1.5">
                Username Marketplace (Opsional)
              </label>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                <input
                  type="text"
                  value={shopee}
                  onChange={e => setShopee(e.target.value)}
                  placeholder="Shopee username"
                  className="w-full px-3 py-2 rounded-xl border border-slate-300 bg-white text-xs font-semibold text-slate-800 outline-none"
                />
                <input
                  type="text"
                  value={tiktok}
                  onChange={e => setTiktok(e.target.value)}
                  placeholder="TikTok username"
                  className="w-full px-3 py-2 rounded-xl border border-slate-300 bg-white text-xs font-semibold text-slate-800 outline-none"
                />
                <input
                  type="text"
                  value={tokopedia}
                  onChange={e => setTokopedia(e.target.value)}
                  placeholder="Tokopedia username"
                  className="w-full px-3 py-2 rounded-xl border border-slate-300 bg-white text-xs font-semibold text-slate-800 outline-none"
                />
              </div>
            </div>
          </div>
        )}

        {/* Section 5: Progressive Disclosure — Vendor Fields */}
        {isVendor && canVendor && (
          <div className="rounded-xl border border-amber-200/90 bg-amber-50/40 p-4 space-y-4">
            <h3 className="text-xs font-extrabold uppercase tracking-wider text-amber-800">
              Pengaturan Pemasok & Pembayaran (AP)
            </h3>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
              <div className="sm:col-span-2">
                <label className="block text-[11px] font-bold text-slate-700 mb-1">
                  Termin Pembayaran (Hari)
                </label>
                <div className="flex flex-wrap gap-1.5 mb-1.5">
                  {TERM_PRESETS.map(p => (
                    <button
                      key={p.days}
                      type="button"
                      onClick={() => setPaymentTermsDays(p.days)}
                      className={`px-2.5 py-1 rounded-lg text-[11px] font-bold border cursor-pointer ${
                        paymentTermsDays === p.days
                          ? 'bg-amber-600 text-white border-amber-600'
                          : 'bg-white text-slate-600 border-slate-300 hover:bg-slate-50'
                      }`}
                    >
                      {p.label}
                    </button>
                  ))}
                </div>
                <input
                  type="number"
                  min={0}
                  value={paymentTermsDays}
                  onChange={e => setPaymentTermsDays(Math.max(0, Number(e.target.value) || 0))}
                  className="w-full px-3 py-1.5 rounded-lg border border-slate-300 bg-white text-xs font-semibold text-slate-800 outline-none"
                />
              </div>
            </div>

            {/* Bank Accounts */}
            <div className="space-y-2">
              <div className="flex items-center justify-between">
                <label className="text-[11px] font-bold text-slate-700">
                  Rekening Bank Pembayaran Vendor
                </label>
                <button
                  type="button"
                  onClick={handleAddBankRow}
                  className="text-[11px] font-extrabold text-amber-700 hover:text-amber-900 cursor-pointer"
                >
                  + Tambah Rekening
                </button>
              </div>
              {bankAccounts.length === 0 ? (
                <p className="text-[11px] text-slate-500">
                  Belum ada rekening bank tersimpan. Klik &quot;+ Tambah Rekening&quot; untuk mempermudah transfer tagihan.
                </p>
              ) : (
                <div className="space-y-2">
                  {bankAccounts.map((bank, idx) => (
                    <div
                      key={idx}
                      className="rounded-xl border border-amber-200 bg-white p-3 space-y-2"
                    >
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                        <input
                          type="text"
                          value={bank.bank_name}
                          onChange={e => handleUpdateBankRow(idx, 'bank_name', e.target.value)}
                          placeholder="Nama Bank (BCA/Mandiri)"
                          className="px-2.5 py-1.5 rounded-lg border border-slate-300 text-xs font-semibold outline-none"
                        />
                        <input
                          type="text"
                          value={bank.account_number}
                          onChange={e => handleUpdateBankRow(idx, 'account_number', e.target.value)}
                          placeholder="No. Rekening"
                          className="px-2.5 py-1.5 rounded-lg border border-slate-300 text-xs font-semibold outline-none"
                        />
                        <input
                          type="text"
                          value={bank.account_holder}
                          onChange={e => handleUpdateBankRow(idx, 'account_holder', e.target.value)}
                          placeholder="Atas Nama"
                          className="px-2.5 py-1.5 rounded-lg border border-slate-300 text-xs font-semibold outline-none"
                        />
                      </div>
                      <div className="flex items-center justify-between">
                        <button
                          type="button"
                          onClick={() => handleUpdateBankRow(idx, 'is_primary', true)}
                          className={`text-[11px] font-bold cursor-pointer ${
                            bank.is_primary ? 'text-emerald-700' : 'text-slate-400 hover:text-slate-700'
                          }`}
                        >
                          {bank.is_primary ? '★ Rekening Utama' : 'Jadikan Utama'}
                        </button>
                        <button
                          type="button"
                          onClick={() => handleRemoveBankRow(idx)}
                          className="text-[11px] font-bold text-rose-600 hover:text-rose-800 cursor-pointer"
                        >
                          Hapus
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}

        {/* Section 6: Tags & Notes */}
        <div className="space-y-3">
          <div>
            <label className="block text-xs font-bold text-slate-700 mb-1">Tags</label>
            <div className="flex gap-2">
              <input
                type="text"
                value={newTagInput}
                onChange={e => setNewTagInput(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    handleAddTag()
                  }
                }}
                placeholder="Ketik tag lalu tekan Enter..."
                className="flex-1 px-3 py-2 rounded-xl border border-slate-300 text-xs font-semibold outline-none"
              />
              <button
                type="button"
                onClick={handleAddTag}
                className="px-3.5 py-2 rounded-xl border border-slate-300 bg-slate-50 text-xs font-bold text-slate-700 hover:bg-slate-100 cursor-pointer"
              >
                Tambah
              </button>
            </div>
            {tags.length > 0 && (
              <div className="flex flex-wrap gap-1.5 mt-2">
                {tags.map(tag => (
                  <span
                    key={tag}
                    className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-slate-100 border border-slate-200 text-[11px] font-bold text-slate-700"
                  >
                    {tag}
                    <button
                      type="button"
                      onClick={() => setTags(tags.filter(t => t !== tag))}
                      className="text-slate-400 hover:text-rose-600 cursor-pointer"
                    >
                      ✕
                    </button>
                  </span>
                ))}
              </div>
            )}
          </div>

          <div>
            <label className="block text-xs font-bold text-slate-700 mb-1">Catatan Internal</label>
            <textarea
              rows={2}
              value={notes}
              onChange={e => setNotes(e.target.value)}
              placeholder="Catatan preferensi pengiriman, termin, atau info tambahan..."
              className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 text-xs font-semibold text-slate-800 outline-none"
            />
          </div>
        </div>
      </div>

      {/* Nested Soft Duplicate Confirmation Dialog (Registered to LIFO Back Handler) */}
      {duplicateConflict && (() => {
        const blocksSeparateCustomer = isCustomer && Boolean(duplicateConflict.is_customer)
        const hasNewRoleToActivate =
          (isCustomer && !duplicateConflict.is_customer) ||
          (isVendor && !duplicateConflict.is_vendor) ||
          Boolean(duplicateConflict.archived_at)

        return (
          <div
            className="fixed inset-0 z-[1000] flex items-center justify-center bg-slate-900/60 p-4"
            role="dialog"
            aria-modal="true"
          >
            <div className="w-full max-w-md rounded-2xl bg-white p-5 shadow-2xl border border-slate-200 space-y-4">
              <div className="space-y-1.5">
                <span className="inline-block px-2.5 py-0.5 rounded-full bg-amber-100 text-amber-800 text-[10px] font-extrabold uppercase">
                  Kontak Serupa Ditemukan
                </span>
                <h4 className="text-base font-extrabold text-slate-900">
                  Nomor HP Sudah Terdaftar
                </h4>
                <p className="text-xs text-slate-600 leading-relaxed">
                  Nomor ini sudah dipakai oleh <strong>{duplicateConflict.name}</strong> (
                  {duplicateConflict.is_customer && duplicateConflict.is_vendor
                    ? 'Pelanggan & Pemasok'
                    : duplicateConflict.is_customer
                      ? 'Pelanggan'
                      : 'Pemasok'}
                  ).
                  {blocksSeparateCustomer
                    ? ' Saat ini 1 nomor HP hanya dapat dimiliki oleh 1 Pelanggan (untuk sinkronisasi POS, Loyalty & Chat). Gunakan kontak ini atau ubah nomor HP.'
                    : ' Hubungkan dan aktifkan peran baru pada kontak tersebut agar data tidak ganda?'}
                </p>
              </div>
              <div className="flex flex-col sm:flex-row justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setDuplicateConflict(null)}
                  disabled={saving}
                  className="px-3.5 py-2 rounded-xl border border-slate-300 text-xs font-bold text-slate-700 hover:bg-slate-50 cursor-pointer"
                >
                  Ubah Nomor HP
                </button>
                {!blocksSeparateCustomer && (
                  <button
                    type="button"
                    onClick={() => {
                      setDuplicateConflict(null)
                      submitPayload(true)
                    }}
                    disabled={saving}
                    className="px-3.5 py-2 rounded-xl border border-slate-300 bg-slate-50 text-xs font-bold text-slate-700 hover:bg-slate-100 cursor-pointer"
                  >
                    Tetap Buat Terpisah
                  </button>
                )}
                <button
                  type="button"
                  onClick={handleUseExistingAndPromote}
                  disabled={saving}
                  className="px-4 py-2 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-extrabold cursor-pointer"
                >
                  {hasNewRoleToActivate ? 'Gunakan & Aktifkan Peran' : 'Gunakan Kontak Ini'}
                </button>
              </div>
            </div>
          </div>
        )
      })()}
    </FullScreenModal>
  )
}

