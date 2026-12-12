"use client"

import { useState, useEffect, useCallback, useRef, useMemo } from 'react'
import SettingsLayout from '@/components/SettingsLayout'
import { useUserContext } from '@/components/UserContext'
import { useModalBackHandler } from '@/hooks/useModalBackHandler'
import { useBodyScrollLock } from '@/hooks/useBodyScrollLock'
import { getEffectiveTaxRate, normalizeDppRatio, TaxAppliesTo, TaxType } from '@/lib/taxEngine'

type TaxItem = {
  id: string
  business_id: string
  name: string
  short_code: string
  rate: number
  dpp_ratio?: number
  tax_type: TaxType
  applies_to?: TaxAppliesTo
  description?: string | null
  is_inclusive_default: boolean
  is_default: boolean
  is_active: boolean
  account_id: string | null
  sales_account_id?: string | null
  purchase_account_id?: string | null
  country_code: string
  sort_order: number
}

type COAAccount = {
  id: string
  code: string
  name: string
  type: 'LIABILITY' | 'ASSET' | 'EXPENSE'
  sub_type?: string | null
}

type CachedTaxPayload = {
  country_code: string
  is_pkp: boolean
  default_tax_inclusive: boolean
  taxes: TaxItem[]
  tax_accounts: COAAccount[]
  ts: number
}

const TAX_CACHE_TTL_MS = 120_000
const taxMemCache = new Map<string, CachedTaxPayload>()

function readTaxCache(businessId: string): CachedTaxPayload | null {
  if (!businessId) return null
  const mem = taxMemCache.get(businessId)
  if (mem && Date.now() - mem.ts < TAX_CACHE_TTL_MS) return mem
  if (typeof window === 'undefined') return null
  try {
    const raw = sessionStorage.getItem(`su_taxes_settings_v1_${businessId}`)
    if (!raw) return null
    const parsed = JSON.parse(raw) as CachedTaxPayload
    if (parsed && Array.isArray(parsed.taxes)) {
      taxMemCache.set(businessId, parsed)
      return parsed
    }
  } catch {
    /* ignore storage errors */
  }
  return null
}

function writeTaxCache(businessId: string, payload: Omit<CachedTaxPayload, 'ts'>) {
  if (!businessId) return
  const entry: CachedTaxPayload = { ...payload, ts: Date.now() }
  taxMemCache.set(businessId, entry)
  if (typeof window !== 'undefined') {
    try {
      sessionStorage.setItem(`su_taxes_settings_v1_${businessId}`, JSON.stringify(entry))
    } catch {
      /* ignore storage errors */
    }
  }
}

function invalidateCrossModuleTaxCaches(businessId: string) {
  if (!businessId || typeof window === 'undefined') return
  try {
    sessionStorage.removeItem(`su_purchase_lookups_${businessId}`)
  } catch {
    /* ignore */
  }
}

const COUNTRY_OPTIONS = [
  { code: 'ID', label: '🇮🇩 Indonesia (ID)' },
  { code: 'SG', label: '🇸🇬 Singapura (SG)' },
  { code: 'MY', label: '🇲🇾 Malaysia (MY)' }
]

const QUICK_RATE_CHIPS = ['12', '11', '10', '2', '0.5', '0']
const DPP_11_12_RATIO = Number((11 / 12).toFixed(6))

const UMKM_QUICK_TEMPLATES: Array<{
  label: string
  name: string
  shortCode: string
  rate: string
  dppRatio: number
  taxType: TaxType
  appliesTo: TaxAppliesTo
  description: string
}> = [
  {
    label: 'PPN 12% (DPP 11/12)',
    name: 'PPN 12% (DPP 11/12)',
    shortCode: 'PPN 12%',
    rate: '12',
    dppRatio: DPP_11_12_RATIO,
    taxType: 'sales_tax',
    appliesTo: 'both',
    description: 'Tarif resmi PPN 12% dengan DPP Nilai Lain 11/12 (tarif efektif 11% untuk barang/jasa umum).'
  },
  {
    label: 'PPN 11%',
    name: 'PPN 11%',
    shortCode: 'PPN',
    rate: '11',
    dppRatio: 1,
    taxType: 'sales_tax',
    appliesTo: 'both',
    description: 'Pajak Pertambahan Nilai standar (menambah tagihan penjualan & pembelian).'
  },
  {
    label: 'PB1 Restoran 10%',
    name: 'PB1 / Pajak Restoran 10%',
    shortCode: 'PB1',
    rate: '10',
    dppRatio: 1,
    taxType: 'sales_tax',
    appliesTo: 'sales',
    description: 'Pajak daerah untuk usaha F&B, kafe, restoran, dan perhotelan.'
  },
  {
    label: 'PPh 23 Jasa 2%',
    name: 'PPh 23 (Jasa) 2%',
    shortCode: 'PPh 23',
    rate: '2',
    dppRatio: 1,
    taxType: 'withholding_tax',
    appliesTo: 'both',
    description: 'Pajak potong 2% atas transaksi jasa B2B (mengurangi nominal bayar).'
  },
  {
    label: 'PPh 4(2) Sewa 10%',
    name: 'PPh 4(2) Sewa 10%',
    shortCode: 'PPh 4(2)',
    rate: '10',
    dppRatio: 1,
    taxType: 'withholding_tax',
    appliesTo: 'purchase',
    description: 'Pajak potong 10% saat membayar sewa tempat/bangunan ke pemilik.'
  }
]

const APPLIES_TO_BADGE: Record<TaxAppliesTo, { label: string; cls: string }> = {
  both: {
    label: 'Penjualan & Pembelian',
    cls: 'bg-blue-50 text-blue-700 border-blue-200'
  },
  sales: {
    label: 'Khusus Penjualan',
    cls: 'bg-slate-100 text-slate-700 border-slate-200'
  },
  purchase: {
    label: 'Khusus Pembelian',
    cls: 'bg-emerald-50 text-emerald-700 border-emerald-200'
  }
}

const inputCls =
  'w-full px-3 py-2 border border-slate-200 rounded-md text-[13px] text-slate-900 bg-white outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-500/15 placeholder:text-slate-400'
const labelCls = 'block text-[12px] font-medium text-slate-600 mb-1.5'

const formatIDR = (val: number) =>
  new Intl.NumberFormat('id-ID', {
    style: 'currency',
    currency: 'IDR',
    maximumFractionDigits: 0
  }).format(Math.round(val))

function deriveShortCode(name: string): string {
  const cleaned = name.replace(/\d+(\.\d+)?%/g, '').trim()
  if (!cleaned) return name.trim().slice(0, 12)
  return cleaned.slice(0, 12).trim()
}

export default function TaxSettingsPage() {
  const { activeBusiness, bizLoading } = useUserContext()
  const activeBusinessId = activeBusiness?.id || null

  const [loading, setLoading] = useState(true)
  const [bgSyncing, setBgSyncing] = useState(false)
  const [saving, setSaving] = useState(false)
  const [countryCode, setCountryCode] = useState<string>('ID')
  const [isPkp, setIsPkp] = useState<boolean>(false)
  const [defaultTaxInclusive, setDefaultTaxInclusive] = useState<boolean>(false)
  const [savingBizTaxSetting, setSavingBizTaxSetting] = useState(false)
  const [taxes, setTaxes] = useState<TaxItem[]>([])
  const [taxAccounts, setTaxAccounts] = useState<COAAccount[]>([])
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; msg: string } | null>(null)

  // Zoho Pembelian-style filters
  const [searchQuery, setSearchQuery] = useState('')
  const [viewFilter, setViewFilter] = useState<'all' | 'active' | 'sales' | 'purchase' | 'inactive'>('all')

  // Modal state
  const [modalOpen, setModalOpen] = useState(false)
  const [editingTax, setEditingTax] = useState<TaxItem | null>(null)
  const [modalError, setModalError] = useState<string | null>(null)
  const [showAccountMapping, setShowAccountMapping] = useState(false)
  const prevModalOpenRef = useRef(false)
  const shortCodeTouchedRef = useRef(false)
  const savingRef = useRef(false)
  const nameInputRef = useRef<HTMLInputElement>(null)
  const fetchAbortRef = useRef<AbortController | null>(null)

  useModalBackHandler(modalOpen, () => setModalOpen(false))
  useBodyScrollLock(modalOpen)

  // Form fields
  const [formName, setFormName] = useState('')
  const [formShortCode, setFormShortCode] = useState('')
  const [formRate, setFormRate] = useState('11')
  const [formDppMode, setFormDppMode] = useState<'normal' | '11_12' | 'custom'>('normal')
  const [formCustomDppPercent, setFormCustomDppPercent] = useState('100')
  const [formTaxType, setFormTaxType] = useState<TaxType>('sales_tax')
  const [formAppliesTo, setFormAppliesTo] = useState<TaxAppliesTo>('both')
  const [formDescription, setFormDescription] = useState('')
  const [formIsDefault, setFormIsDefault] = useState(false)
  const [formIsInclusive, setFormIsInclusive] = useState(false)
  const [formSalesAccountId, setFormSalesAccountId] = useState('')
  const [formPurchaseAccountId, setFormPurchaseAccountId] = useState('')

  const loadTaxes = useCallback(async (opts?: { silent?: boolean }) => {
    if (!activeBusinessId) {
      setLoading(false)
      return
    }
    fetchAbortRef.current?.abort()
    const controller = new AbortController()
    fetchAbortRef.current = controller

    if (!opts?.silent) setLoading(true)
    else setBgSyncing(true)

    try {
      const res = await fetch(
        `/api/taxes?include_accounts=true&business_id=${encodeURIComponent(activeBusinessId)}`,
        { signal: controller.signal }
      )
      const json = await res.json().catch(() => null)
      if (controller.signal.aborted) return
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || `Gagal memuat pengaturan pajak (Status: ${res.status})`)
      }
      const nextCountry = json.country_code || 'ID'
      const nextIsPkp = Boolean(json.is_pkp)
      const nextDefaultInc = Boolean(json.default_tax_inclusive)
      const nextTaxes = Array.isArray(json.taxes) ? json.taxes : []
      const nextAccounts = Array.isArray(json.tax_accounts) ? json.tax_accounts : []

      setCountryCode(nextCountry)
      setIsPkp(nextIsPkp)
      setDefaultTaxInclusive(nextDefaultInc)
      setTaxes(nextTaxes)
      setTaxAccounts(nextAccounts)
      writeTaxCache(activeBusinessId, {
        country_code: nextCountry,
        is_pkp: nextIsPkp,
        default_tax_inclusive: nextDefaultInc,
        taxes: nextTaxes,
        tax_accounts: nextAccounts
      })
    } catch (err: any) {
      if (err?.name === 'AbortError') return
      setFeedback({ type: 'error', msg: err.message || 'Gagal memuat daftar pajak' })
    } finally {
      if (!controller.signal.aborted) {
        setLoading(false)
        setBgSyncing(false)
      }
    }
  }, [activeBusinessId])

  // 0ms Instant L1/L2 Hydration + Background Revalidation
  useEffect(() => {
    if (!activeBusinessId) {
      if (!bizLoading) setLoading(false)
      return
    }
    const cached = readTaxCache(activeBusinessId)
    if (cached) {
      setCountryCode(cached.country_code)
      setIsPkp(Boolean(cached.is_pkp))
      setDefaultTaxInclusive(Boolean(cached.default_tax_inclusive))
      setTaxes(cached.taxes)
      setTaxAccounts(cached.tax_accounts)
      setLoading(false)
      loadTaxes({ silent: true })
    } else {
      loadTaxes({ silent: false })
    }
    return () => {
      fetchAbortRef.current?.abort()
    }
  }, [activeBusinessId, bizLoading, loadTaxes])

  // One-time transition guard on modal open (Rule 18)
  useEffect(() => {
    if (modalOpen && !prevModalOpenRef.current) {
      setModalError(null)
      if (editingTax) {
        shortCodeTouchedRef.current = true
        setFormName(editingTax.name)
        setFormShortCode(editingTax.short_code)
        setFormRate(String(editingTax.rate))
        const ratio = normalizeDppRatio(editingTax.dpp_ratio)
        if (Math.abs(ratio - 1) < 0.0001) {
          setFormDppMode('normal')
          setFormCustomDppPercent('100')
        } else if (Math.abs(ratio - 11 / 12) < 0.001) {
          setFormDppMode('11_12')
          setFormCustomDppPercent('91.67')
        } else {
          setFormDppMode('custom')
          setFormCustomDppPercent(String(Number((ratio * 100).toFixed(2))))
        }
        setFormTaxType(editingTax.tax_type)
        setFormAppliesTo(
          editingTax.applies_to === 'sales' || editingTax.applies_to === 'purchase'
            ? editingTax.applies_to
            : 'both'
        )
        setFormDescription(editingTax.description || '')
        setFormIsDefault(Boolean(editingTax.is_default))
        setFormIsInclusive(Boolean(editingTax.is_inclusive_default))
        setFormSalesAccountId(editingTax.sales_account_id || editingTax.account_id || '')
        setFormPurchaseAccountId(editingTax.purchase_account_id || '')
        setShowAccountMapping(false)
      } else {
        shortCodeTouchedRef.current = false
        setFormName('')
        setFormShortCode('')
        setFormRate('11')
        setFormDppMode('normal')
        setFormCustomDppPercent('100')
        setFormTaxType('sales_tax')
        setFormAppliesTo('both')
        setFormDescription('')
        setFormIsDefault(false)
        setFormIsInclusive(false)
        setFormSalesAccountId('')
        setFormPurchaseAccountId('')
        setShowAccountMapping(false)
      }
      setTimeout(() => nameInputRef.current?.focus(), 30)
    }
    prevModalOpenRef.current = modalOpen
  }, [modalOpen, editingTax])

  // Escape key to close modal
  useEffect(() => {
    if (!modalOpen) return
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !savingRef.current) {
        setModalOpen(false)
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [modalOpen])

  const openCreateModal = () => {
    setEditingTax(null)
    setModalOpen(true)
  }

  const openEditModal = (tax: TaxItem) => {
    setEditingTax(tax)
    setModalOpen(true)
  }

  const handleNameChange = (val: string) => {
    setFormName(val)
    if (!shortCodeTouchedRef.current && !editingTax) {
      setFormShortCode(deriveShortCode(val))
    }
  }

  const applyQuickTemplate = (tpl: (typeof UMKM_QUICK_TEMPLATES)[number]) => {
    shortCodeTouchedRef.current = true
    setModalError(null)
    setFormName(tpl.name)
    setFormShortCode(tpl.shortCode)
    setFormRate(tpl.rate)
    if (Math.abs(tpl.dppRatio - 11 / 12) < 0.001) {
      setFormDppMode('11_12')
      setFormCustomDppPercent('91.67')
    } else {
      setFormDppMode('normal')
      setFormCustomDppPercent('100')
    }
    setFormTaxType(tpl.taxType)
    setFormAppliesTo(tpl.appliesTo)
    setFormDescription(tpl.description)
    setFormSalesAccountId('')
    setFormPurchaseAccountId('')
    if (tpl.taxType === 'withholding_tax') {
      setFormIsDefault(false)
      setFormIsInclusive(false)
    }
  }

  const handleCountryChange = async (nextCountry: string) => {
    if (!activeBusinessId) return
    const prevCountry = countryCode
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
      const nextTaxes = Array.isArray(json.taxes) ? json.taxes : []
      setTaxes(nextTaxes)
      writeTaxCache(activeBusinessId, {
        country_code: nextCountry,
        is_pkp: isPkp,
        default_tax_inclusive: defaultTaxInclusive,
        taxes: nextTaxes,
        tax_accounts: taxAccounts
      })
      invalidateCrossModuleTaxCaches(activeBusinessId)
      setFeedback({ type: 'success', msg: `Negara pajak diperbarui ke ${nextCountry} beserta preset standarnya.` })
    } catch (err: any) {
      setCountryCode(prevCountry)
      setFeedback({ type: 'error', msg: err.message || 'Gagal memperbarui negara' })
    }
  }

  const handleUpdateBizTaxSetting = async (patch: { is_pkp?: boolean; default_tax_inclusive?: boolean }) => {
    if (!activeBusinessId || savingBizTaxSetting) return
    const prevPkp = isPkp
    const prevInc = defaultTaxInclusive
    const nextPkp = patch.is_pkp !== undefined ? patch.is_pkp : isPkp
    const nextInc = patch.default_tax_inclusive !== undefined ? patch.default_tax_inclusive : defaultTaxInclusive

    setIsPkp(nextPkp)
    setDefaultTaxInclusive(nextInc)
    setSavingBizTaxSetting(true)
    setFeedback(null)
    try {
      const res = await fetch('/api/taxes', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          business_id: activeBusinessId,
          action: 'update_settings',
          ...patch
        })
      })
      const json = await res.json().catch(() => null)
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || 'Gagal memperbarui pengaturan status pajak usaha')
      }
      writeTaxCache(activeBusinessId, {
        country_code: countryCode,
        is_pkp: nextPkp,
        default_tax_inclusive: nextInc,
        taxes,
        tax_accounts: taxAccounts
      })
      invalidateCrossModuleTaxCaches(activeBusinessId)
      setFeedback({ type: 'success', msg: 'Pengaturan status pajak usaha berhasil disimpan.' })
    } catch (err: any) {
      setIsPkp(prevPkp)
      setDefaultTaxInclusive(prevInc)
      setFeedback({ type: 'error', msg: err.message || 'Gagal memperbarui pengaturan pajak usaha' })
    } finally {
      setSavingBizTaxSetting(false)
    }
  }

  const handleSaveTax = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!activeBusinessId || savingRef.current) return
    const cleanName = formName.trim()
    const numRate = Number(formRate)
    if (!cleanName) {
      setModalError('Nama pajak wajib diisi.')
      return
    }
    if (!Number.isFinite(numRate) || numRate < 0 || numRate > 100) {
      setModalError('Tarif pajak harus di antara 0% sampai 100%.')
      return
    }

    const activeDppRatio =
      formDppMode === '11_12'
        ? DPP_11_12_RATIO
        : formDppMode === 'custom'
        ? normalizeDppRatio((Number(formCustomDppPercent) || 100) / 100)
        : 1

    if (formDppMode === 'custom') {
      const pct = Number(formCustomDppPercent)
      if (!Number.isFinite(pct) || pct <= 0 || pct > 100) {
        setModalError('Persentase DPP custom harus di antara 0.01% sampai 100%.')
        return
      }
    }

    savingRef.current = true
    setSaving(true)
    setModalError(null)
    setFeedback(null)
    try {
      const payload = {
        business_id: activeBusinessId,
        name: cleanName,
        short_code: (formShortCode.trim() || deriveShortCode(cleanName)).slice(0, 12),
        rate: numRate,
        dpp_ratio: activeDppRatio,
        tax_type: formTaxType,
        applies_to: formAppliesTo,
        description: formDescription.trim() || null,
        is_default: formTaxType === 'sales_tax' && formAppliesTo !== 'purchase' ? formIsDefault : false,
        is_inclusive_default: formTaxType === 'sales_tax' ? formIsInclusive : false,
        sales_account_id: formSalesAccountId || null,
        purchase_account_id: formPurchaseAccountId || null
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

      const savedTax = json.tax as TaxItem | undefined
      if (savedTax) {
        setTaxes(prev => {
          const exists = prev.some(t => t.id === savedTax.id)
          const updated = exists
            ? prev.map(t => (t.id === savedTax.id ? savedTax : savedTax.is_default ? { ...t, is_default: false } : t))
            : [...prev.map(t => (savedTax.is_default ? { ...t, is_default: false } : t)), savedTax]
          writeTaxCache(activeBusinessId, {
            country_code: countryCode,
            is_pkp: isPkp,
            default_tax_inclusive: defaultTaxInclusive,
            taxes: updated,
            tax_accounts: taxAccounts
          })
          return updated
        })
      }
      invalidateCrossModuleTaxCaches(activeBusinessId)
      setModalOpen(false)
      setFeedback({
        type: 'success',
        msg: editingTax ? `Pajak "${cleanName}" berhasil diperbarui.` : `Pajak "${cleanName}" berhasil ditambahkan.`
      })
      loadTaxes({ silent: true })
    } catch (err: any) {
      setModalError(err.message || 'Terjadi kesalahan saat menyimpan pajak')
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }

  const handleToggleActive = async (tax: TaxItem) => {
    if (!activeBusinessId) return
    setFeedback(null)
    const prevTaxes = taxes
    const nextActive = !tax.is_active
    const optimistic = taxes.map(t =>
      t.id === tax.id ? { ...t, is_active: nextActive, is_default: nextActive ? t.is_default : false } : t
    )
    setTaxes(optimistic)
    try {
      const res = await fetch(`/api/taxes/${tax.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          business_id: activeBusinessId,
          is_active: nextActive
        })
      })
      const json = await res.json().catch(() => null)
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || 'Gagal mengubah status pajak')
      }
      writeTaxCache(activeBusinessId, {
        country_code: countryCode,
        is_pkp: isPkp,
        default_tax_inclusive: defaultTaxInclusive,
        taxes: optimistic,
        tax_accounts: taxAccounts
      })
      invalidateCrossModuleTaxCaches(activeBusinessId)
    } catch (err: any) {
      setTaxes(prevTaxes)
      setFeedback({ type: 'error', msg: err.message })
    }
  }

  const handleSetDefault = async (tax: TaxItem) => {
    if (!activeBusinessId || tax.tax_type !== 'sales_tax') return
    setFeedback(null)
    const prevTaxes = taxes
    const nextDefault = !tax.is_default
    const optimistic = taxes.map(t =>
      t.id === tax.id
        ? { ...t, is_default: nextDefault, is_active: nextDefault ? true : t.is_active }
        : nextDefault && t.tax_type === 'sales_tax'
        ? { ...t, is_default: false }
        : t
    )
    setTaxes(optimistic)
    try {
      const res = await fetch(`/api/taxes/${tax.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          business_id: activeBusinessId,
          is_default: nextDefault
        })
      })
      const json = await res.json().catch(() => null)
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || 'Gagal memperbarui pajak default')
      }
      writeTaxCache(activeBusinessId, {
        country_code: countryCode,
        is_pkp: isPkp,
        default_tax_inclusive: defaultTaxInclusive,
        taxes: optimistic,
        tax_accounts: taxAccounts
      })
      invalidateCrossModuleTaxCaches(activeBusinessId)
    } catch (err: any) {
      setTaxes(prevTaxes)
      setFeedback({ type: 'error', msg: err.message })
    }
  }

  const accountMap = useMemo(() => new Map(taxAccounts.map(a => [a.id, a])), [taxAccounts])

  const salesAccountOptions = useMemo(() => {
    const preferredType = formTaxType === 'withholding_tax' ? 'ASSET' : 'LIABILITY'
    return [...taxAccounts].sort((a, b) => {
      const aPref = a.type === preferredType ? 0 : 1
      const bPref = b.type === preferredType ? 0 : 1
      if (aPref !== bPref) return aPref - bPref
      return a.code.localeCompare(b.code)
    })
  }, [taxAccounts, formTaxType])

  const purchaseAccountOptions = useMemo(() => {
    const preferredType = formTaxType === 'withholding_tax' ? 'LIABILITY' : 'ASSET'
    return [...taxAccounts].sort((a, b) => {
      const aPref = a.type === preferredType ? 0 : 1
      const bPref = b.type === preferredType ? 0 : 1
      if (aPref !== bPref) return aPref - bPref
      return a.code.localeCompare(b.code)
    })
  }, [taxAccounts, formTaxType])

  const filteredTaxes = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    return taxes.filter(t => {
      const scope: TaxAppliesTo = t.applies_to === 'sales' || t.applies_to === 'purchase' ? t.applies_to : 'both'
      if (viewFilter === 'active' && !t.is_active) return false
      if (viewFilter === 'inactive' && t.is_active) return false
      if (viewFilter === 'sales' && scope === 'purchase') return false
      if (viewFilter === 'purchase' && scope === 'sales') return false
      if (q) {
        const hay = `${t.name} ${t.short_code} ${t.description || ''}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })
  }, [taxes, searchQuery, viewFilter])

  const summary = useMemo(() => {
    const activeCount = taxes.filter(t => t.is_active).length
    const salesCount = taxes.filter(t => t.is_active && t.applies_to !== 'purchase').length
    const purchaseCount = taxes.filter(t => t.is_active && t.applies_to !== 'sales').length
    const defaultTax = taxes.find(t => t.is_active && t.is_default)
    return { total: taxes.length, activeCount, salesCount, purchaseCount, defaultTax }
  }, [taxes])

  // Live UMKM calculation preview for Rp 100.000
  const simulationText = useMemo(() => {
    const r = Math.max(0, Math.min(100, Number(formRate) || 0))
    const dppRatio =
      formDppMode === '11_12'
        ? 11 / 12
        : formDppMode === 'custom'
        ? normalizeDppRatio((Number(formCustomDppPercent) || 100) / 100)
        : 1
    const effRate = getEffectiveTaxRate(r, dppRatio)
    const effPrefix = dppRatio < 0.9999 ? `Tarif efektif ${Number(effRate.toFixed(2))}% · ` : ''
    const sample = 100_000
    if (formTaxType === 'withholding_tax') {
      const dppVal = Math.round(sample * dppRatio)
      const taxAmt = Math.round((dppVal * r) / 100)
      return `${effPrefix}Contoh transaksi ${formatIDR(sample)} − Potongan ${formatIDR(taxAmt)} = Dibayar ${formatIDR(sample - taxAmt)}`
    }
    if (formIsInclusive && effRate > 0) {
      const dpp = Math.round(sample / (1 + effRate / 100))
      const taxAmt = sample - dpp
      return `${effPrefix}Contoh harga ${formatIDR(sample)} sudah termasuk pajak ${formatIDR(taxAmt)} (Dasar ${formatIDR(dpp)})`
    }
    const dppVal = Math.round(sample * dppRatio)
    const taxAmt = Math.round((dppVal * r) / 100)
    return `${effPrefix}Contoh transaksi ${formatIDR(sample)} + Pajak ${formatIDR(taxAmt)} = Total ${formatIDR(sample + taxAmt)}`
  }, [formRate, formDppMode, formCustomDppPercent, formTaxType, formIsInclusive])

  const kpis = [
    {
      label: 'Total Tarif Pajak',
      value: `${summary.activeCount} Aktif`,
      sub: `dari ${summary.total} tarif terdaftar`,
      tone: 'text-slate-900',
      onClick: () => setViewFilter('active')
    },
    {
      label: 'Dipakai di Penjualan',
      value: `${summary.salesCount} Tarif`,
      sub: 'Invoice & Penjualan',
      tone: 'text-blue-600',
      onClick: () => setViewFilter('sales')
    },
    {
      label: 'Dipakai di Pembelian',
      value: `${summary.purchaseCount} Tarif`,
      sub: 'Pembelian & Pengeluaran',
      tone: 'text-emerald-600',
      onClick: () => setViewFilter('purchase')
    },
    {
      label: 'Default Invoice Baru',
      value: summary.defaultTax ? summary.defaultTax.short_code : 'Tidak Ada',
      sub: summary.defaultTax ? `${summary.defaultTax.rate}% otomatis` : 'Opsional per transaksi',
      tone: 'text-slate-800',
      onClick: undefined
    }
  ]

  const renderAccountCell = (accId: string | null | undefined, fallbackCode: string, fallbackName: string) => {
    const acc = accId ? accountMap.get(accId) : null
    if (acc) {
      return (
        <div className="min-w-0">
          <div className="text-[12.5px] font-medium text-slate-800 truncate max-w-[200px]" title={acc.name}>
            {acc.name}
          </div>
          <div className="text-[11px] font-mono text-slate-400">{acc.code}</div>
        </div>
      )
    }
    return (
      <div className="min-w-0">
        <div className="text-[12.5px] font-medium text-slate-600 truncate max-w-[200px]">{fallbackName}</div>
        <div className="text-[11px] font-mono text-slate-400">{fallbackCode} · Otomatis</div>
      </div>
    )
  }

  return (
    <SettingsLayout>
      <div className="max-w-5xl mx-auto p-4 sm:p-6 lg:p-8 space-y-4">
        {/* Clean Zoho Pembelian Header */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <h1 className="text-xl font-semibold text-slate-900 tracking-tight">Pengaturan Pajak</h1>
              {bgSyncing && (
                <span className="text-[10.5px] font-medium text-slate-400 bg-slate-100 px-2 py-0.5 rounded-full">
                  Menyinkronkan...
                </span>
              )}
            </div>
            <p className="text-[13px] text-slate-500 mt-0.5">
              Atur tarif pajak dan akun pemasukan / pengeluaran otomatis tanpa repot konfigurasi akuntansi.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <select
              value={countryCode}
              onChange={e => handleCountryChange(e.target.value)}
              className="pl-3 pr-7 py-2 border border-slate-200 rounded-md text-[13px] font-medium text-slate-700 bg-white outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-500/15 cursor-pointer"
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
              className="inline-flex items-center justify-center gap-1.5 px-4 py-2 bg-[#2563eb] hover:bg-[#1d4ed8] text-white font-medium text-[13px] rounded-md shadow-xs transition-colors cursor-pointer"
            >
              <span>+ Baru</span>
            </button>
          </div>
        </div>

        {/* Zoho-style segmented KPI bar */}
        <div className="bg-white border border-slate-200 rounded-lg grid grid-cols-2 lg:grid-cols-4 divide-y lg:divide-y-0 lg:divide-x divide-slate-200 overflow-hidden">
          {kpis.map(k => (
            <button
              key={k.label}
              type="button"
              onClick={k.onClick}
              disabled={!k.onClick}
              className="text-left px-4 py-2.5 hover:bg-slate-50/80 transition-colors disabled:hover:bg-white cursor-pointer disabled:cursor-default min-w-0"
            >
              <div className="text-[11px] font-medium text-slate-500 truncate">{k.label}</div>
              <div className={`text-base font-semibold mt-0.5 tabular-nums truncate ${k.tone}`}>{k.value}</div>
              <div className="text-[11px] text-slate-400 truncate">{k.sub}</div>
            </button>
          ))}
        </div>

        {/* Pengaturan Umum Status Pajak Usaha (Non-PKP Default vs PKP) */}
        <div className="bg-white border border-slate-200 rounded-lg p-4 space-y-3">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
            <div>
              <h2 className="text-[13px] font-semibold text-slate-900">
                Status Pajak Usaha (Diakui Sebagai Apa?)
              </h2>
              <p className="text-[12px] text-slate-500">
                Cukup atur sekali di sini agar form Pembelian & Pengeluaran tetap bersih dan tidak membingungkan.
              </p>
            </div>
            {savingBizTaxSetting && (
              <span className="text-[11px] text-slate-400">Menyimpan...</span>
            )}
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <button
              type="button"
              disabled={savingBizTaxSetting}
              onClick={() => handleUpdateBizTaxSetting({ is_pkp: false })}
              className={`p-3 rounded-lg border text-left transition cursor-pointer ${
                !isPkp
                  ? 'bg-blue-50/60 border-blue-500 ring-1 ring-blue-500/20'
                  : 'bg-white border-slate-200 hover:bg-slate-50'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-[13px] font-semibold text-slate-900">
                  🏪 Non-PKP / UMKM (Default)
                </span>
                {!isPkp && (
                  <span className="text-[10.5px] font-semibold px-2 py-0.5 rounded bg-blue-600 text-white">
                    Aktif
                  </span>
                )}
              </div>
              <p className="text-[11.5px] text-slate-500 mt-1 leading-relaxed">
                Jika membeli barang/biaya yang ada PPN-nya, PPN otomatis digabung ke <strong>harga modal (HPP) / biaya</strong>. Cocok untuk usaha omzet di bawah Rp 4,8 M/tahun.
              </p>
            </button>

            <button
              type="button"
              disabled={savingBizTaxSetting}
              onClick={() => handleUpdateBizTaxSetting({ is_pkp: true })}
              className={`p-3 rounded-lg border text-left transition cursor-pointer ${
                isPkp
                  ? 'bg-emerald-50/60 border-emerald-500 ring-1 ring-emerald-500/20'
                  : 'bg-white border-slate-200 hover:bg-slate-50'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-[13px] font-semibold text-slate-900">
                  🏛️ PKP (Pengusaha Kena Pajak)
                </span>
                {isPkp && (
                  <span className="text-[10.5px] font-semibold px-2 py-0.5 rounded bg-emerald-600 text-white">
                    Aktif
                  </span>
                )}
              </div>
              <p className="text-[11.5px] text-slate-500 mt-1 leading-relaxed">
                PPN pembelian dicatat terpisah ke akun <strong>PPN Masukan (105100)</strong> sebagai kredit pajak yang mengurangi PPN yang disetor ke negara, tanpa menambah HPP.
              </p>
            </button>
          </div>

          <label className="flex items-center gap-2 pt-1 text-[12px] text-slate-600 cursor-pointer select-none">
            <input
              type="checkbox"
              disabled={savingBizTaxSetting}
              checked={defaultTaxInclusive}
              onChange={e => handleUpdateBizTaxSetting({ default_tax_inclusive: e.target.checked })}
              className="rounded border-slate-300 text-blue-600 focus:ring-blue-500"
            />
            <span>
              Harga beli pada form Pembelian secara default <strong>sudah termasuk pajak (Inklusif)</strong>
            </span>
          </label>
        </div>

        {/* Feedback Banner */}
        {feedback && (
          <div
            className={`px-4 py-2.5 rounded-lg border text-[13px] font-medium flex items-center justify-between ${
              feedback.type === 'success'
                ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                : 'bg-red-50 border-red-200 text-red-700'
            }`}
          >
            <span>{feedback.msg}</span>
            <button
              type="button"
              onClick={() => setFeedback(null)}
              className="text-current opacity-60 hover:opacity-100 font-bold ml-3 cursor-pointer"
            >
              ✕
            </button>
          </div>
        )}

        {/* View selector + Search bar */}
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <select
              value={viewFilter}
              onChange={e => setViewFilter(e.target.value as any)}
              className="pl-3 pr-8 py-1.5 border border-slate-200 rounded-md text-[13px] font-semibold text-slate-800 bg-white outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-500/15 cursor-pointer"
              aria-label="Filter Tampilan Pajak"
            >
              <option value="all">Semua Pajak</option>
              <option value="active">Pajak Aktif</option>
              <option value="sales">Dipakai di Penjualan</option>
              <option value="purchase">Dipakai di Pembelian</option>
              <option value="inactive">Nonaktif</option>
            </select>
            <span className="text-xs text-slate-400 tabular-nums">{filteredTaxes.length} tarif</span>
          </div>

          <div className="relative w-full sm:w-72">
            <span className="absolute left-3 top-2 text-slate-400 text-xs">🔍</span>
            <input
              type="text"
              placeholder="Cari nama atau kode pajak..."
              className="w-full py-1.5 pl-8 pr-3 border border-slate-200 rounded-md text-[13px] text-slate-800 bg-white outline-none focus:border-blue-500 focus:ring-2 focus:ring-blue-500/15 placeholder:text-slate-400"
              value={searchQuery}
              onChange={e => setSearchQuery(e.target.value)}
            />
          </div>
        </div>

        {/* Zoho-style Responsive List (Mobile Cards + Desktop Table) */}
        {loading ? (
          <div className="bg-white border border-slate-200 rounded-lg p-10 text-center text-[13px] text-slate-400">
            Memuat data pengaturan pajak...
          </div>
        ) : filteredTaxes.length === 0 ? (
          <div className="bg-white border border-slate-200 rounded-lg p-12 text-center">
            <h3 className="text-sm font-semibold text-slate-800">
              {taxes.length === 0 ? 'Belum ada tarif pajak' : 'Tarif pajak tidak ditemukan'}
            </h3>
            <p className="text-xs text-slate-400 mt-1">
              {taxes.length === 0
                ? 'Klik "+ Baru" untuk menambahkan tarif pajak pertama Anda.'
                : 'Tidak ada tarif pajak yang cocok dengan tampilan atau pencarian ini.'}
            </p>
          </div>
        ) : (
          <>
            {/* Mobile Compact Cards (< md) */}
            <div className="md:hidden bg-white border border-slate-200 rounded-lg divide-y divide-slate-100 overflow-hidden">
              {filteredTaxes.map(tax => {
                const isWithholding = tax.tax_type === 'withholding_tax'
                const scope: TaxAppliesTo =
                  tax.applies_to === 'sales' || tax.applies_to === 'purchase' ? tax.applies_to : 'both'
                const scopeInfo = APPLIES_TO_BADGE[scope]
                return (
                  <div
                    key={tax.id}
                    onClick={() => openEditModal(tax)}
                    className={`p-3.5 hover:bg-slate-50 transition-colors cursor-pointer ${tax.is_active ? '' : 'opacity-60'}`}
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          <span className="text-[13px] font-semibold text-blue-600 truncate">{tax.name}</span>
                          <span className="text-[11px] font-mono text-slate-400">({tax.short_code})</span>
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-1.5">
                          <span className={`inline-flex text-[10.5px] font-medium px-1.5 py-0.5 rounded border ${scopeInfo.cls}`}>
                            {scopeInfo.label}
                          </span>
                          {tax.is_default && (
                            <span className="inline-flex text-[10.5px] font-medium px-1.5 py-0.5 rounded border bg-emerald-50 text-emerald-700 border-emerald-200">
                              ★ Default
                            </span>
                          )}
                        </div>
                      </div>
                      <div className="text-right shrink-0">
                        <div className="text-[13.5px] font-semibold text-slate-900 tabular-nums">{tax.rate}%</div>
                        <div className={`text-[10.5px] ${isWithholding ? 'text-amber-700' : 'text-slate-500'}`}>
                          {isWithholding ? '− Memotong' : '+ Menambah'}
                        </div>
                      </div>
                    </div>
                  </div>
                )
              })}
            </div>

            {/* Desktop Zoho Table (>= md) */}
            <div className="hidden md:block bg-white border border-slate-200 rounded-lg overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="bg-[#f8fafc] border-b border-slate-200">
                      <th className="py-2.5 px-4 text-[11.5px] font-medium text-slate-500">Nama Pajak</th>
                      <th className="py-2.5 px-4 text-[11.5px] font-medium text-slate-500">Tarif</th>
                      <th className="py-2.5 px-4 text-[11.5px] font-medium text-slate-500">Berlaku Untuk</th>
                      <th className="py-2.5 px-4 text-[11.5px] font-medium text-slate-500">Akun Pemasukan (Penjualan)</th>
                      <th className="py-2.5 px-4 text-[11.5px] font-medium text-slate-500">Akun Pengeluaran (Pembelian)</th>
                      <th className="py-2.5 px-4 text-[11.5px] font-medium text-slate-500">Status</th>
                      <th className="py-2.5 px-4 text-[11.5px] font-medium text-slate-500 text-right">Aksi</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 text-[13px] text-slate-700">
                    {filteredTaxes.map(tax => {
                      const isWithholding = tax.tax_type === 'withholding_tax'
                      const scope: TaxAppliesTo =
                        tax.applies_to === 'sales' || tax.applies_to === 'purchase' ? tax.applies_to : 'both'
                      const scopeInfo = APPLIES_TO_BADGE[scope]
                      const showSalesAcc = scope === 'both' || scope === 'sales'
                      const showPurchaseAcc = scope === 'both' || scope === 'purchase'

                      return (
                        <tr
                          key={tax.id}
                          onClick={() => openEditModal(tax)}
                          className={`hover:bg-[#f8fafc] transition-colors cursor-pointer ${tax.is_active ? '' : 'opacity-60'}`}
                        >
                          <td className="py-3 px-4 align-top">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="font-semibold text-blue-600 hover:underline">{tax.name}</span>
                              <span className="text-[11px] text-slate-400 font-mono">({tax.short_code})</span>
                            </div>
                            <div className="flex flex-wrap items-center gap-1.5 mt-1">
                              {tax.is_default && (
                                <span className="inline-flex text-[10.5px] font-medium px-1.5 py-0.5 rounded border bg-emerald-50 text-emerald-700 border-emerald-200">
                                  ★ Default Invoice
                                </span>
                              )}
                              {tax.is_inclusive_default && (
                                <span className="inline-flex text-[10.5px] font-medium px-1.5 py-0.5 rounded border bg-slate-100 text-slate-600 border-slate-200">
                                  Inklusif
                                </span>
                              )}
                            </div>
                          </td>

                          <td className="py-3 px-4 align-top whitespace-nowrap">
                            <div className="font-semibold text-slate-900 tabular-nums">{tax.rate}%</div>
                            <div className={`text-[11px] ${isWithholding ? 'text-amber-700' : 'text-slate-500'}`}>
                              {isWithholding ? '− Memotong' : '+ Menambah'}
                            </div>
                            {normalizeDppRatio(tax.dpp_ratio) < 0.9999 && (
                              <div className="text-[10.5px] font-medium text-blue-700 mt-0.5">
                                {Math.abs(normalizeDppRatio(tax.dpp_ratio) - 11 / 12) < 0.001
                                  ? `DPP 11/12 · Efektif ${Number(getEffectiveTaxRate(tax.rate, tax.dpp_ratio).toFixed(2))}%`
                                  : `DPP ${Number((normalizeDppRatio(tax.dpp_ratio) * 100).toFixed(2))}% · Efektif ${Number(getEffectiveTaxRate(tax.rate, tax.dpp_ratio).toFixed(2))}%`}
                              </div>
                            )}
                          </td>

                          <td className="py-3 px-4 align-top whitespace-nowrap">
                            <span className={`inline-flex whitespace-nowrap text-[11px] font-medium px-2 py-0.5 rounded border ${scopeInfo.cls}`}>
                              {scopeInfo.label}
                            </span>
                          </td>

                          <td className="py-3 px-4 align-top">
                            {showSalesAcc ? (
                              renderAccountCell(
                                tax.sales_account_id || tax.account_id,
                                isWithholding ? '105100' : '201200',
                                isWithholding ? 'Pajak Dibayar di Muka' : 'Hutang Pajak'
                              )
                            ) : (
                              <span className="text-slate-300">—</span>
                            )}
                          </td>

                          <td className="py-3 px-4 align-top">
                            {showPurchaseAcc ? (
                              !isWithholding && !isPkp ? (
                                <div className="min-w-0">
                                  <div className="text-[12.5px] font-medium text-slate-700 truncate max-w-[210px]">
                                    Gabung ke HPP / Biaya
                                  </div>
                                  <div className="text-[11px] text-slate-400">Mode Non-PKP · Otomatis</div>
                                </div>
                              ) : (
                                renderAccountCell(
                                  tax.purchase_account_id,
                                  isWithholding ? '201200' : '105100',
                                  isWithholding ? 'Hutang Pajak' : 'Pajak Dibayar di Muka'
                                )
                              )
                            ) : (
                              <span className="text-slate-300">—</span>
                            )}
                          </td>

                          <td className="py-3 px-4 align-top whitespace-nowrap" onClick={e => e.stopPropagation()}>
                            <button
                              type="button"
                              onClick={() => handleToggleActive(tax)}
                              className={`inline-flex whitespace-nowrap text-[11px] font-medium px-2 py-0.5 rounded border cursor-pointer transition ${
                                tax.is_active
                                  ? 'bg-emerald-50 text-emerald-700 border-emerald-200 hover:bg-emerald-100'
                                  : 'bg-slate-100 text-slate-500 border-slate-200 hover:bg-slate-200'
                              }`}
                            >
                              {tax.is_active ? 'Aktif' : 'Nonaktif'}
                            </button>
                          </td>

                          <td className="py-3 px-4 align-top text-right whitespace-nowrap" onClick={e => e.stopPropagation()}>
                            <div className="inline-flex items-center gap-1.5">
                              {tax.tax_type === 'sales_tax' && tax.is_active && scope !== 'purchase' && (
                                <button
                                  type="button"
                                  onClick={() => handleSetDefault(tax)}
                                  className={`px-2.5 py-1 text-[11.5px] font-medium rounded-md border transition cursor-pointer ${
                                    tax.is_default
                                      ? 'bg-emerald-50 border-emerald-200 text-emerald-700 hover:bg-emerald-100'
                                      : 'bg-white border-slate-200 text-slate-600 hover:bg-slate-50'
                                  }`}
                                >
                                  {tax.is_default ? 'Lepas Default' : 'Set Default'}
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() => openEditModal(tax)}
                                className="px-2.5 py-1 text-[11.5px] font-medium bg-white border border-slate-200 text-slate-700 hover:bg-slate-50 rounded-md transition cursor-pointer"
                              >
                                Edit
                              </button>
                            </div>
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          </>
        )}

        {/* Concise UMKM Info Note */}
        <div className="bg-white border border-slate-200 rounded-lg px-4 py-3 text-xs text-slate-500 flex items-start gap-2.5">
          <span className="text-sm leading-none mt-0.5">📘</span>
          <p className="leading-relaxed">
            <strong className="text-slate-700">Otomatis sesuai standar akuntansi:</strong> PPN penjualan masuk ke{' '}
            <code className="text-slate-700 font-mono">201200 Hutang Pajak</code> (tidak menggelembungkan omzet/laba), sedangkan PPN pembelian PKP masuk ke{' '}
            <code className="text-slate-700 font-mono">105100 Pajak Dibayar di Muka</code>. Anda bisa mengubah akun ini kapan saja per jenis pajak.
          </p>
        </div>
      </div>

      {/* Zoho-style Clean Form Modal */}
      {modalOpen && (
        <div className="fixed inset-0 z-50 bg-slate-900/40 backdrop-blur-[1px] flex items-center justify-center p-3 sm:p-4">
          <div className="bg-white rounded-lg border border-slate-200 shadow-xl w-full max-w-lg max-h-[92vh] flex flex-col overflow-hidden">
            <div className="px-5 py-3.5 border-b border-slate-200 flex items-center justify-between bg-[#f8fafc]">
              <div>
                <h2 className="text-sm font-semibold text-slate-900">
                  {editingTax ? `Edit Pajak · ${editingTax.name}` : 'Tambah Pajak Baru'}
                </h2>
                <p className="text-[11.5px] text-slate-500">
                  Pilih template cepat atau atur tarif & akun pencatatan sendiri.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setModalOpen(false)}
                className="w-7 h-7 rounded-md flex items-center justify-center text-slate-400 hover:text-slate-700 hover:bg-slate-100 text-sm cursor-pointer"
              >
                ✕
              </button>
            </div>

            <form onSubmit={handleSaveTax} className="p-5 space-y-4 overflow-y-auto">
              {/* Quick Template Pills for UMKM */}
              {!editingTax && (
                <div className="bg-[#f8fafc] border border-slate-200 rounded-md p-3 space-y-2">
                  <div className="text-[11px] font-medium text-slate-500">
                    ⚡ Template Cepat UMKM (klik untuk isi otomatis)
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {UMKM_QUICK_TEMPLATES.map(tpl => (
                      <button
                        key={tpl.label}
                        type="button"
                        onClick={() => applyQuickTemplate(tpl)}
                        className="px-2.5 py-1 text-[11.5px] font-medium bg-white hover:bg-blue-600 hover:text-white text-slate-700 border border-slate-200 rounded-md transition cursor-pointer"
                      >
                        {tpl.label}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              <div>
                <label className={labelCls}>Nama Pajak *</label>
                <input
                  ref={nameInputRef}
                  type="text"
                  required
                  placeholder="Contoh: PPN 11%, PB1 Restoran, PPh 23 Jasa"
                  value={formName}
                  onChange={e => handleNameChange(e.target.value)}
                  className={inputCls}
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className={labelCls}>Tarif (%) *</label>
                  <input
                    type="number"
                    step="0.01"
                    min="0"
                    max="100"
                    required
                    value={formRate}
                    onChange={e => setFormRate(e.target.value)}
                    className={inputCls + ' tabular-nums font-medium'}
                  />
                  <div className="flex flex-wrap gap-1 mt-1.5">
                    {QUICK_RATE_CHIPS.map(r => (
                      <button
                        key={r}
                        type="button"
                        onClick={() => setFormRate(r)}
                        className={`px-1.5 py-0.5 text-[10.5px] rounded border cursor-pointer transition ${
                          formRate === r
                            ? 'bg-blue-50 border-blue-300 text-blue-700 font-semibold'
                            : 'bg-white border-slate-200 text-slate-500 hover:bg-slate-50'
                        }`}
                      >
                        {r}%
                      </button>
                    ))}
                  </div>
                </div>
                <div>
                  <label className={labelCls}>Singkatan di Struk / Nota</label>
                  <input
                    type="text"
                    maxLength={12}
                    placeholder="Contoh: PPN"
                    value={formShortCode}
                    onChange={e => {
                      shortCodeTouchedRef.current = true
                      setFormShortCode(e.target.value)
                    }}
                    className={inputCls}
                  />
                </div>
              </div>

              <div>
                <label className={labelCls}>Cara Kerja Pajak</label>
                <div className="grid grid-cols-2 gap-2.5">
                  <button
                    type="button"
                    onClick={() => setFormTaxType('sales_tax')}
                    className={`p-2.5 rounded-md border text-left transition cursor-pointer ${
                      formTaxType === 'sales_tax'
                        ? 'bg-blue-50/70 border-blue-500 ring-1 ring-blue-500/20'
                        : 'bg-white border-slate-200 hover:bg-slate-50'
                    }`}
                  >
                    <div className="text-[12.5px] font-semibold text-slate-900">+ Menambah Tagihan</div>
                    <div className="text-[11px] text-slate-500 mt-0.5">PPN, PB1, Pajak Daerah</div>
                  </button>
                  <button
                    type="button"
                    onClick={() => setFormTaxType('withholding_tax')}
                    className={`p-2.5 rounded-md border text-left transition cursor-pointer ${
                      formTaxType === 'withholding_tax'
                        ? 'bg-amber-50/70 border-amber-500 ring-1 ring-amber-500/20'
                        : 'bg-white border-slate-200 hover:bg-slate-50'
                    }`}
                  >
                    <div className="text-[12.5px] font-semibold text-slate-900">− Memotong Tagihan</div>
                    <div className="text-[11px] text-slate-500 mt-0.5">PPh 23, PPh 4(2) Final</div>
                  </button>
                </div>

                {/* Live Simulation Preview */}
                <div className="mt-2 px-3 py-2 rounded-md bg-slate-50 border border-slate-200 text-[11.5px] text-slate-600">
                  💡 {simulationText}
                </div>
              </div>

              {/* Dasar Pengenaan Pajak (DPP) — PPN 12% 11/12 / Custom */}
              <div>
                <label className={labelCls}>Dasar Pengenaan Pajak (DPP)</label>
                <div className="grid grid-cols-3 gap-2">
                  {(
                    [
                      { id: 'normal', label: 'Normal (100%)' },
                      { id: '11_12', label: 'DPP 11/12 (PPN 12%)' },
                      { id: 'custom', label: 'Custom %' }
                    ] as const
                  ).map(opt => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setFormDppMode(opt.id)}
                      className={`py-1.5 px-2 text-[11.5px] font-medium rounded-md border text-center transition cursor-pointer ${
                        formDppMode === opt.id
                          ? 'bg-blue-50 text-blue-700 border-blue-400'
                          : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
                {formDppMode === 'custom' && (
                  <div className="mt-2 flex items-center gap-2">
                    <input
                      type="number"
                      step="0.01"
                      min="0.01"
                      max="100"
                      value={formCustomDppPercent}
                      onChange={e => setFormCustomDppPercent(e.target.value)}
                      className={inputCls + ' max-w-[140px] tabular-nums'}
                      placeholder="Mis. 10 atau 91.67"
                    />
                    <span className="text-[11.5px] text-slate-500">
                      % dari harga transaksi (misal 10% untuk DPP Nilai Lain tertentu)
                    </span>
                  </div>
                )}
              </div>

              <div>
                <label className={labelCls}>Berlaku Untuk</label>
                <div className="grid grid-cols-3 gap-2">
                  {(
                    [
                      { id: 'both', label: 'Keduanya' },
                      { id: 'sales', label: 'Penjualan Saja' },
                      { id: 'purchase', label: 'Pembelian Saja' }
                    ] as const
                  ).map(opt => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setFormAppliesTo(opt.id)}
                      className={`py-1.5 px-2.5 text-[12px] font-medium rounded-md border text-center transition cursor-pointer ${
                        formAppliesTo === opt.id
                          ? 'bg-slate-900 text-white border-slate-900'
                          : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>

              {formTaxType === 'sales_tax' && (
                <div className="space-y-2 pt-0.5">
                  {formAppliesTo !== 'purchase' && (
                    <label className="flex items-center gap-2 text-[12.5px] text-slate-700 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={formIsDefault}
                        onChange={e => setFormIsDefault(e.target.checked)}
                        className="rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                      />
                      <span>Otomatis terpilih saat membuat Invoice Penjualan baru</span>
                    </label>
                  )}

                  <label className="flex items-center gap-2 text-[12.5px] text-slate-700 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={formIsInclusive}
                      onChange={e => setFormIsInclusive(e.target.checked)}
                      className="rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                    />
                    <span>Harga produk default sudah termasuk pajak (Inklusif)</span>
                  </label>
                </div>
              )}

              {/* Dual Account Mapping (Zoho / Xero style with safe defaults) */}
              <div className="border border-slate-200 rounded-md overflow-hidden">
                <button
                  type="button"
                  onClick={() => setShowAccountMapping(!showAccountMapping)}
                  className="w-full px-3.5 py-2.5 bg-[#f8fafc] hover:bg-slate-100 text-left text-[12.5px] font-medium text-slate-700 flex items-center justify-between cursor-pointer transition"
                >
                  <span className="flex items-center gap-2">
                    <span>Akun Pemasukan & Pengeluaran</span>
                    <span className="text-[10.5px] font-medium text-emerald-700 bg-emerald-50 border border-emerald-200 px-1.5 py-0.5 rounded">
                      Terisi Otomatis
                    </span>
                  </span>
                  <span className="text-slate-400 text-[11px]">{showAccountMapping ? '▲ Tutup' : '▼ Ubah'}</span>
                </button>

                {showAccountMapping && (
                  <div className="p-3.5 space-y-3 bg-white border-t border-slate-200">
                    {(formAppliesTo === 'both' || formAppliesTo === 'sales') && (
                      <div>
                        <label className={labelCls}>Saat Penjualan (Pemasukan), catat ke akun:</label>
                        <select
                          value={formSalesAccountId}
                          onChange={e => setFormSalesAccountId(e.target.value)}
                          className={inputCls}
                        >
                          <option value="">
                            Otomatis — {formTaxType === 'withholding_tax' ? '[105100] Pajak Dibayar di Muka' : '[201200] Hutang Pajak (PPN/PPh)'}
                          </option>
                          {salesAccountOptions.map(acc => (
                            <option key={acc.id} value={acc.id}>
                              [{acc.code}] {acc.name}
                            </option>
                          ))}
                        </select>
                      </div>
                    )}

                    {(formAppliesTo === 'both' || formAppliesTo === 'purchase') && (
                      <div>
                        <label className={labelCls}>Saat Pembelian / Pengeluaran, catat ke akun:</label>
                        {formTaxType === 'sales_tax' && !isPkp ? (
                          <div className="px-3 py-2 rounded-md border border-slate-200 bg-slate-50 text-[12px] text-slate-600 leading-relaxed">
                            <strong>Otomatis (Non-PKP):</strong> PPN pembelian langsung digabung ke{' '}
                            <strong>Harga Modal (HPP) / Biaya</strong>. Jika ingin dicatat ke akun PPN Masukan (<code>105100</code>), ubah status usaha ke <strong>PKP</strong>.
                          </div>
                        ) : (
                          <select
                            value={formPurchaseAccountId}
                            onChange={e => setFormPurchaseAccountId(e.target.value)}
                            className={inputCls}
                          >
                            <option value="">
                              Otomatis — {formTaxType === 'withholding_tax' ? '[201200] Hutang Pajak (PPN/PPh)' : '[105100] Pajak Dibayar di Muka (PPN Masukan)'}
                            </option>
                            {purchaseAccountOptions.map(acc => (
                              <option key={acc.id} value={acc.id}>
                                [{acc.code}] {acc.name}
                              </option>
                            ))}
                          </select>
                        )}
                      </div>
                    )}

                    <div>
                      <label className={labelCls}>Catatan Singkat (Opsional)</label>
                      <input
                        type="text"
                        maxLength={240}
                        placeholder="Contoh: Khusus transaksi jasa dengan vendor PKP"
                        value={formDescription}
                        onChange={e => setFormDescription(e.target.value)}
                        className={inputCls}
                      />
                    </div>
                  </div>
                )}
              </div>

              {/* In-Modal Error Banner */}
              {modalError && (
                <div className="px-3 py-2 rounded-md bg-red-50 border border-red-200 text-xs font-medium text-red-700">
                  ⚠️ {modalError}
                </div>
              )}

              <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-200">
                <button
                  type="button"
                  onClick={() => setModalOpen(false)}
                  className="px-4 py-2 text-[13px] font-medium text-slate-600 hover:bg-slate-100 rounded-md cursor-pointer"
                >
                  Batal
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="px-4 py-2 bg-[#2563eb] hover:bg-[#1d4ed8] disabled:opacity-60 text-white text-[13px] font-medium rounded-md shadow-xs cursor-pointer"
                >
                  {saving ? 'Menyimpan...' : 'Simpan'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </SettingsLayout>
  )
}
