"use client"
import { useState, useEffect, useMemo, useCallback, useRef } from 'react'
import { createPortal } from 'react-dom'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { supabase } from '@/lib/supabase'
import { PageLayout } from '@/components/ui/PageLayout'
import { SupplierSelectCombobox } from '@/components/SupplierSelectCombobox'
import { ProductSelectCombobox, ProductComboboxItem } from '@/components/ProductSelectCombobox'
import { fetchAllBusinessProducts } from '@/lib/chunkedQueryHelper'
import {
  ProductAlias,
  fetchProductAliases,
  getCachedProductAliases,
  buildPurchaseComboboxItems,
} from '@/lib/productAliasHelper'
import QuickAddSupplierModal from '@/components/QuickAddSupplierModal'
import ProductModal, { SavedProductResult } from '@/components/ProductModal'
import { useModalBackHandler } from '@/hooks/useModalBackHandler'
import { useUserContext } from '@/components/UserContext'
import { BusinessTaxRate, calculatePurchaseTaxes, extractPurchaseTaxSummary, TaxMode } from '@/lib/taxEngine'
import { getLocalDateString } from '@/lib/timeUtils'
import { invalidateAccountingReportCache } from '../../accounting/utils'
import {
  findCachedPurchaseById,
  getCachedPurchaseLookups,
  getCachedPurchaseProducts,
  setCachedPurchaseDetail,
  setCachedPurchaseLookups,
  setCachedPurchaseProducts,
  upsertPurchaseInCache
} from '../lib/purchaseCache'
import {
  Account,
  addDaysToDateString,
  DUPLICATE_PURCHASE_KEY,
  formatIDR,
  PAYMENT_TERMS,
  PaymentTerm,
  Purchase,
  PurchaseItem,
  Supplier
} from '../lib/purchaseTypes'

type Product = {
  id: string
  name: string
  sku: string | null
  price: number
  cost_price: number
  type: 'physical' | 'service'
  stock_quantity?: number | null
  stock_type?: string | null
  product_variants?: { id: string; name: string; sku: string | null; price: number; cost_price: number | null; stock_quantity?: number | null }[]
}

type ComboProduct = ProductComboboxItem & { type?: 'physical' | 'service' }
type SaveMode = 'draft' | 'ordered' | 'ordered_and_received'

const emptyItem = (): PurchaseItem => ({ name: '', quantity: 1, price: 0, discount: 0, tax_ids: [], is_physical: true })

const inputCls =
  'w-full px-3 py-2 border border-slate-200 rounded-md text-[13px] text-slate-800 outline-none focus:ring-2 focus:ring-blue-500/15 focus:border-blue-500 bg-white disabled:bg-slate-50 disabled:text-slate-400'
const labelCls = 'block text-xs font-medium text-slate-600 mb-1.5'

function getNumberLocaleForBusiness(countryCode?: string | null, timezone?: string | null): string {
  const code = String(countryCode || '').trim().toUpperCase()
  if (code === 'SG') return 'en-SG'
  if (code === 'MY') return 'ms-MY'
  if (code === 'ID') return 'id-ID'
  const tz = String(timezone || '').trim()
  if (tz.includes('Singapore')) return 'en-SG'
  if (tz.includes('Kuala_Lumpur')) return 'ms-MY'
  return 'id-ID'
}

function FormattedNumberInput({
  value,
  onChangeValue,
  locale = 'id-ID',
  min = 0,
  max,
  disabled = false,
  placeholder = '0',
  className = ''
}: {
  value: number
  onChangeValue: (val: number) => void
  locale?: string
  min?: number
  max?: number
  disabled?: boolean
  placeholder?: string
  className?: string
}) {
  const [focused, setFocused] = useState(false)
  const [draft, setDraft] = useState('')

  const numericVal = Number.isFinite(Number(value)) ? Number(value) : 0
  const formatted = useMemo(
    () => new Intl.NumberFormat(locale, { maximumFractionDigits: 0 }).format(Math.round(numericVal)),
    [locale, numericVal]
  )

  return (
    <input
      type="text"
      inputMode="numeric"
      disabled={disabled}
      placeholder={placeholder}
      className={className}
      value={focused ? draft : formatted}
      onFocus={e => {
        setFocused(true)
        const raw = numericVal === 0 ? '' : String(Math.round(numericVal))
        setDraft(raw)
        setTimeout(() => e.target.select(), 0)
      }}
      onBlur={() => {
        setFocused(false)
      }}
      onChange={e => {
        const digitsOnly = e.target.value.replace(/[^\d]/g, '')
        let parsed = digitsOnly === '' ? 0 : parseInt(digitsOnly, 10)
        if (!Number.isFinite(parsed)) parsed = 0
        if (min !== undefined && parsed < min && digitsOnly !== '') parsed = min
        if (max !== undefined && parsed > max) {
          parsed = Math.round(max)
          setDraft(String(parsed))
        } else {
          setDraft(digitsOnly)
        }
        onChangeValue(parsed)
      }}
    />
  )
}

type Props = { purchaseId?: string }

export function PurchaseForm({ purchaseId }: Props) {
  const router = useRouter()
  const isEdit = Boolean(purchaseId)
  const { activeBusiness, bizLoading } = useUserContext()
  const activeBizId = activeBusiness?.id || null
  const timezone = activeBusiness?.timezone || 'Asia/Jakarta'
  const todayStr = useMemo(() => getLocalDateString(undefined, timezone), [timezone])

  const [suppliers, setSuppliers] = useState<Supplier[]>([])
  const [products, setProducts] = useState<Product[]>([])
  const [productAliases, setProductAliases] = useState<ProductAlias[]>([])
  const [accounts, setAccounts] = useState<Account[]>([])
  const [availableTaxes, setAvailableTaxes] = useState<BusinessTaxRate[]>([])
  const [loadingPurchase, setLoadingPurchase] = useState(isEdit)
  const [loadError, setLoadError] = useState('')
  const [saving, setSaving] = useState(false)
  const [mounted, setMounted] = useState(false)
  const [showSuccess, setShowSuccess] = useState(false)
  const [duplicateModalMsg, setDuplicateModalMsg] = useState<string | null>(null)
  const [pendingSaveMode, setPendingSaveMode] = useState<SaveMode>('ordered_and_received')
  const [lockedReason, setLockedReason] = useState('')

  // Form state
  const [supplierId, setSupplierId] = useState('')
  const [purchaseNumber, setPurchaseNumber] = useState('')
  const [supplierReference, setSupplierReference] = useState('')
  const [notes, setNotes] = useState('')
  const [date, setDate] = useState('')
  const [paymentTerm, setPaymentTerm] = useState<PaymentTerm>('custom')
  const [dueDate, setDueDate] = useState('')
  const [existingDocStatus, setExistingDocStatus] = useState<'draft' | 'ordered' | 'void'>('draft')
  const [existingReceiptStatus, setExistingReceiptStatus] = useState<'none' | 'partial' | 'full'>('none')
  const [items, setItems] = useState<PurchaseItem[]>([emptyItem()])
  const [discount, setDiscount] = useState('0')
  const [fees, setFees] = useState('0')
  const [showDiscountInput, setShowDiscountInput] = useState(false)
  const [showFeesInput, setShowFeesInput] = useState(false)
  const [recordInitialPayment, setRecordInitialPayment] = useState(false)
  const [amountPaid, setAmountPaid] = useState('0')
  const [paymentAccountId, setPaymentAccountId] = useState('')
  const [attachmentUrl, setAttachmentUrl] = useState('')
  const [taxIds, setTaxIds] = useState<string[]>([])
  const [taxMode, setTaxMode] = useState<TaxMode>('exclusive')
  const [taxCreditable, setTaxCreditable] = useState(false)
  const [countryCode, setCountryCode] = useState<string>('')
  const [openTaxPickerRow, setOpenTaxPickerRow] = useState<number | null>(null)
  const [taxHighlightIdx, setTaxHighlightIdx] = useState(0)
  const numberLocale = useMemo(
    () => getNumberLocaleForBusiness(countryCode, timezone),
    [countryCode, timezone]
  )

  const [uploadProgress, setUploadProgress] = useState('')
  const [compressing, setCompressing] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const numberInputRef = useRef<HTMLInputElement>(null)
  const hydratedPurchaseIdRef = useRef<string | null>(null)
  const hasUserEditedRef = useRef(false)
  const isSubmittingRef = useRef(false)

  const [isQuickAddSupplierOpen, setIsQuickAddSupplierOpen] = useState(false)
  const [quickAddSupplierQuery, setQuickAddSupplierQuery] = useState('')
  const [isQuickAddProductOpen, setIsQuickAddProductOpen] = useState(false)
  const [quickAddProductRowIdx, setQuickAddProductRowIdx] = useState<number | null>(null)
  const [quickAddProductQuery, setQuickAddProductQuery] = useState('')
  const [variantCreatedPrompt, setVariantCreatedPrompt] = useState<{ productName: string; variantCount: number } | null>(null)

  useModalBackHandler(showSuccess, () => setShowSuccess(false))
  useModalBackHandler(Boolean(duplicateModalMsg), () => setDuplicateModalMsg(null))
  useModalBackHandler(Boolean(variantCreatedPrompt), () => setVariantCreatedPrompt(null))

  // Close per-row tax dropdown when clicking outside
  useEffect(() => {
    if (openTaxPickerRow === null) return
    const handleOutside = (e: MouseEvent) => {
      const target = e.target as Element | null
      if (target && target.closest('[data-tax-picker-open="true"]')) return
      setOpenTaxPickerRow(null)
    }
    document.addEventListener('mousedown', handleOutside)
    return () => document.removeEventListener('mousedown', handleOutside)
  }, [openTaxPickerRow])

  useEffect(() => setMounted(true), [])

  const resetForCreate = useCallback(() => {
    setSupplierId('')
    setPurchaseNumber('')
    setSupplierReference('')
    setNotes('')
    setDate(todayStr)
    setPaymentTerm('custom')
    setDueDate('')
    setItems([emptyItem()])
    setDiscount('0')
    setFees('0')
    setShowDiscountInput(false)
    setShowFeesInput(false)
    setRecordInitialPayment(false)
    setAmountPaid('0')
    setPaymentAccountId('')
    setAttachmentUrl('')
    setTaxIds([])
    setTaxMode('exclusive')
    setTaxCreditable(false)
    setUploadProgress('')
  }, [todayStr])

  useEffect(() => {
    if (isEdit) return
    resetForCreate()
    try {
      const raw = localStorage.getItem(DUPLICATE_PURCHASE_KEY)
      if (raw) {
        localStorage.removeItem(DUPLICATE_PURCHASE_KEY)
        const dup = JSON.parse(raw) as Purchase
        const taxSum = extractPurchaseTaxSummary(dup)
        setSupplierId(dup.supplier_id || '')
        const loadedTaxIds = taxSum.taxLines.map(l => l.tax_id).filter((id): id is string => Boolean(id))
        if (Array.isArray(dup.items_json) && dup.items_json.length > 0) {
          setItems(
            dup.items_json.map(it => ({
              ...it,
              discount: Math.max(0, Number(it.discount) || 0),
              tax_ids: Array.isArray(it.tax_ids) ? it.tax_ids : loadedTaxIds
            }))
          )
        }
        setDiscount(String(dup.discount_amount || 0))
        setFees(String(dup.other_fees || 0))
        if ((dup.discount_amount || 0) > 0) setShowDiscountInput(true)
        if ((dup.other_fees || 0) > 0) setShowFeesInput(true)
        setTaxIds(loadedTaxIds)
        setTaxMode(taxSum.isInclusive ? 'inclusive' : 'exclusive')
        setTaxCreditable(taxSum.isCreditable)
      }
    } catch {
      /* ignore malformed duplicate payload */
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isEdit])

  const applyPurchaseToForm = useCallback((p: Purchase) => {
    const taxSum = extractPurchaseTaxSummary(p)
    setSupplierId(p.supplier_id || '')
    setPurchaseNumber(p.purchase_number)
    setSupplierReference(p.supplier_reference || '')
    setNotes(p.notes || '')
    setDate(p.date)
    setDueDate(p.due_date || '')
    setPaymentTerm((p.payment_terms as PaymentTerm) || 'custom')
    setExistingDocStatus(p.document_status || 'ordered')
    setExistingReceiptStatus(p.receipt_status || 'full')
    const loadedTaxIds = taxSum.taxLines.map(l => l.tax_id).filter((id): id is string => Boolean(id))
    setItems(
      Array.isArray(p.items_json) && p.items_json.length > 0
        ? p.items_json.map(it => ({
            ...it,
            discount: Math.max(0, Number(it.discount) || 0),
            tax_ids: Array.isArray(it.tax_ids) ? it.tax_ids : loadedTaxIds
          }))
        : [emptyItem()]
    )
    setDiscount(String(p.discount_amount || 0))
    setFees(String(p.other_fees || 0))
    setShowDiscountInput((p.discount_amount || 0) > 0)
    setShowFeesInput((p.other_fees || 0) > 0)
    setAmountPaid(String(p.amount_paid || 0))
    setAttachmentUrl(p.attachment_url || '')
    setTaxIds(loadedTaxIds)
    setTaxMode(taxSum.isInclusive ? 'inclusive' : 'exclusive')
    setTaxCreditable(taxSum.isCreditable)
    if (p.document_status === 'void') {
      setLockedReason('Pembelian ini sudah di-void dan tidak dapat diubah.')
    }
  }, [])

  useEffect(() => {
    if (!purchaseId) return
    let cancelled = false

    // 0ms Instant Hydration from L1/L2 purchase cache (zero spinner when navigating from list)
    const cached = activeBizId ? findCachedPurchaseById(activeBizId, purchaseId) : null
    if (cached && hydratedPurchaseIdRef.current !== purchaseId) {
      hydratedPurchaseIdRef.current = purchaseId
      applyPurchaseToForm(cached)
      setLoadingPurchase(false)
    }

    ;(async () => {
      try {
        const bizParam = activeBizId ? `&business_id=${encodeURIComponent(activeBizId)}` : ''
        const res = await fetch(`/api/purchases?id=${encodeURIComponent(purchaseId)}&slim=1${bizParam}`)
        const data = await res.json().catch(() => null)
        if (!res.ok || !data) throw new Error(data?.error || 'Pembelian tidak ditemukan')
        if (cancelled) return
        const p = data as Purchase
        const targetBizId = p.business_id || activeBizId
        if (targetBizId) setCachedPurchaseDetail(targetBizId, p)
        if (!hasUserEditedRef.current || hydratedPurchaseIdRef.current !== purchaseId) {
          hydratedPurchaseIdRef.current = purchaseId
          applyPurchaseToForm(p)
        }
      } catch (err: unknown) {
        if (!cancelled && !cached) {
          setLoadError(err instanceof Error ? err.message : 'Gagal memuat pembelian')
        }
      } finally {
        if (!cancelled) setLoadingPurchase(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [purchaseId, activeBizId, applyPurchaseToForm])

  useEffect(() => {
    if (bizLoading || !activeBizId) return
    const cached = getCachedPurchaseLookups(activeBizId)
    if (cached) {
      setSuppliers(cached.suppliers)
      setAccounts(cached.accounts)
      setAvailableTaxes(cached.taxes)
      if (cached.countryCode) setCountryCode(cached.countryCode)
      if (!isEdit) {
        if (typeof cached.isPkp === 'boolean') setTaxCreditable(cached.isPkp)
        if (typeof cached.defaultTaxInclusive === 'boolean') {
          setTaxMode(cached.defaultTaxInclusive ? 'inclusive' : 'exclusive')
        }
      }
    }
    const cachedProducts = getCachedPurchaseProducts<Product>(activeBizId)
    if (cachedProducts && cachedProducts.length > 0) {
      setProducts(cachedProducts)
    }
    const cachedAliases = getCachedProductAliases(activeBizId)
    if (cachedAliases && cachedAliases.length > 0) {
      setProductAliases(cachedAliases)
    }
    let cancelled = false
    ;(async () => {
      try {
        const [supRes, prodData, accRes, taxRes, aliasData] = await Promise.all([
          fetch(`/api/suppliers?business_id=${encodeURIComponent(activeBizId)}`),
          fetchAllBusinessProducts<Product>(supabase, activeBizId, {
            selectWithVariants:
              'id, name, sku, price, cost_price, type, stock_quantity, stock_type, product_variants(id, name, sku, price, cost_price, stock_quantity)',
            selectVariantsOnly:
              'id, name, sku, price, cost_price, type, stock_quantity, stock_type, product_variants(id, name, sku, price, cost_price, stock_quantity)',
            selectFallback: 'id, name, sku, price, cost_price, type, stock_quantity, stock_type'
          }),
          supabase.from('accounts').select('id, code, name, type').eq('business_id', activeBizId).order('code', { ascending: true }),
          fetch(`/api/taxes?business_id=${encodeURIComponent(activeBizId)}`)
            .then(r => (r.ok ? r.json() : null))
            .catch(() => null),
          fetchProductAliases(activeBizId)
        ])
        if (cancelled) return
        const nextSuppliers = supRes.ok ? await supRes.json() : cached?.suppliers || []
        const nextAccounts = accRes.data || cached?.accounts || []
        const nextTaxes = taxRes?.taxes && Array.isArray(taxRes.taxes) ? taxRes.taxes : cached?.taxes || []
        const nextCountryCode = typeof taxRes?.country_code === 'string' && taxRes.country_code ? taxRes.country_code : cached?.countryCode
        const nextIsPkp = typeof taxRes?.is_pkp === 'boolean' ? taxRes.is_pkp : cached?.isPkp
        const nextDefaultTaxInclusive =
          typeof taxRes?.default_tax_inclusive === 'boolean' ? taxRes.default_tax_inclusive : cached?.defaultTaxInclusive

        if (supRes.ok) setSuppliers(nextSuppliers)
        if (prodData) {
          setProducts(prodData)
          setCachedPurchaseProducts(activeBizId, prodData)
        }
        if (Array.isArray(aliasData)) {
          setProductAliases(aliasData)
        }
        if (accRes.data) setAccounts(nextAccounts)
        if (taxRes?.taxes && Array.isArray(taxRes.taxes)) setAvailableTaxes(nextTaxes)
        if (nextCountryCode) setCountryCode(nextCountryCode)
        if (!isEdit && taxRes) {
          if (typeof nextIsPkp === 'boolean') setTaxCreditable(nextIsPkp)
          if (typeof nextDefaultTaxInclusive === 'boolean') {
            setTaxMode(nextDefaultTaxInclusive ? 'inclusive' : 'exclusive')
          }
        }
        setCachedPurchaseLookups(activeBizId, {
          suppliers: nextSuppliers,
          accounts: nextAccounts,
          taxes: nextTaxes,
          countryCode: nextCountryCode,
          isPkp: nextIsPkp,
          defaultTaxInclusive: nextDefaultTaxInclusive
        })
      } catch (err) {
        console.error('Error fetching purchase lookups:', err)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [activeBizId, bizLoading, isEdit])

  const comboboxProducts = useMemo<ComboProduct[]>(() => {
    const list: ComboProduct[] = []
    for (const p of products) {
      if (Array.isArray(p.product_variants) && p.product_variants.length > 0) {
        for (const v of p.product_variants) {
          list.push({
            id: p.id,
            variant_id: v.id,
            name: `${p.name} - ${v.name}`,
            price: Number(v.price || p.price || 0),
            sku: v.sku || p.sku || null,
            cost_price: Number(v.cost_price) > 0 ? Number(v.cost_price) : p.cost_price ?? null,
            stock_quantity: v.stock_quantity ?? null,
            stock_type: p.stock_type || 'tracked',
            is_variant: true,
            type: p.type
          })
        }
      } else {
        list.push({
          id: p.id,
          variant_id: null,
          name: p.name,
          price: Number(p.price || 0),
          sku: p.sku || null,
          cost_price: p.cost_price ?? null,
          stock_quantity: p.stock_quantity ?? null,
          stock_type: p.stock_type || 'tracked',
          is_variant: false,
          type: p.type
        })
      }
    }
    return buildPurchaseComboboxItems(list, productAliases, supplierId) as ComboProduct[]
  }, [products, productAliases, supplierId])

  const internalProductNameMap = useMemo(() => {
    const map = new Map<string, string>()
    for (const p of products) {
      map.set(`${p.id}:`, p.name)
      if (Array.isArray(p.product_variants)) {
        for (const v of p.product_variants) {
          map.set(`${p.id}:${v.id}`, `${p.name} - ${v.name}`)
        }
      }
    }
    return map
  }, [products])

  const paymentAccounts = useMemo(() => accounts.filter(a => a.type === 'ASSET' && a.code.startsWith('101')), [accounts])

  const applyTerm = (term: PaymentTerm, baseDate: string) => {
    setPaymentTerm(term)
    const def = PAYMENT_TERMS.find(t => t.key === term)
    if (def && def.days !== null && baseDate) setDueDate(addDaysToDateString(baseDate, def.days))
  }

  const purchaseTaxOptions = useMemo(
    () => availableTaxes.filter(t => t.is_active !== false && t.applies_to !== 'sales'),
    [availableTaxes]
  )

  const subtotal = useMemo(
    () => items.reduce((s, i) => s + Math.max(0, Math.round(i.quantity * i.price) - Math.round(i.discount || 0)), 0),
    [items]
  )

  const taxCalc = useMemo(
    () =>
      calculatePurchaseTaxes({
        baseAmount: Math.max(0, subtotal - (parseFloat(discount) || 0)),
        items: items.map(i => ({
          price: i.price,
          quantity: i.quantity,
          discount: i.discount || 0,
          tax_ids: Array.isArray(i.tax_ids) ? i.tax_ids : taxIds
        })),
        availableTaxes,
        selectedTaxIds: taxIds,
        taxMode,
        taxCreditable,
        otherFees: parseFloat(fees) || 0,
        invoiceDiscount: parseFloat(discount) || 0
      }),
    [subtotal, items, discount, fees, availableTaxes, taxIds, taxMode, taxCreditable]
  )
  const grandTotal = taxCalc.grandTotal

  const updateItem = (idx: number, patch: Partial<PurchaseItem>) =>
    setItems(prev => prev.map((it, i) => (i === idx ? { ...it, ...patch } : it)))

  const toggleItemTax = (idx: number, taxId: string) => {
    setItems(prev =>
      prev.map((it, i) => {
        if (i !== idx) return it
        const cur = Array.isArray(it.tax_ids) ? it.tax_ids : []
        const exists = cur.includes(taxId)
        return {
          ...it,
          tax_ids: exists ? cur.filter(id => id !== taxId) : [...cur, taxId]
        }
      })
    )
  }

  const renderTaxPicker = (idx: number, rowTaxIds: string[], rowTaxLabels: BusinessTaxRate[], alignLeft = false) => (
    <div
      className="relative"
      data-tax-picker-open={openTaxPickerRow === idx ? 'true' : undefined}
    >
      <div className="relative flex items-center">
        <button
          type="button"
          disabled={financialDisabled}
          onClick={() => {
            if (openTaxPickerRow === idx) {
              setOpenTaxPickerRow(null)
            } else {
              setTaxHighlightIdx(0)
              setOpenTaxPickerRow(idx)
            }
          }}
          onKeyDown={e => {
            if (financialDisabled) return
            if (e.key === 'ArrowDown') {
              e.preventDefault()
              if (openTaxPickerRow !== idx) {
                setTaxHighlightIdx(0)
                setOpenTaxPickerRow(idx)
              } else if (purchaseTaxOptions.length > 0) {
                setTaxHighlightIdx(prev => (prev + 1) % purchaseTaxOptions.length)
              }
            } else if (e.key === 'ArrowUp') {
              e.preventDefault()
              if (openTaxPickerRow !== idx) {
                setTaxHighlightIdx(Math.max(0, purchaseTaxOptions.length - 1))
                setOpenTaxPickerRow(idx)
              } else if (purchaseTaxOptions.length > 0) {
                setTaxHighlightIdx(prev => (prev - 1 + purchaseTaxOptions.length) % purchaseTaxOptions.length)
              }
            } else if ((e.key === 'Enter' || e.key === ' ') && openTaxPickerRow === idx) {
              e.preventDefault()
              const targetTax = purchaseTaxOptions[taxHighlightIdx]
              if (targetTax) {
                toggleItemTax(idx, targetTax.id)
                setOpenTaxPickerRow(null)
              }
            } else if ((e.key === 'Escape' || e.key === 'Tab') && openTaxPickerRow === idx) {
              if (e.key === 'Escape') e.preventDefault()
              setOpenTaxPickerRow(null)
            }
          }}
          className={`w-full min-h-[38px] px-2.5 py-2 border rounded-md text-left text-[12px] flex items-center justify-between gap-1.5 transition cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed ${
            rowTaxLabels.length > 0 && !financialDisabled ? 'pr-11' : ''
          } ${
            rowTaxLabels.length > 0
              ? 'border-blue-300 bg-blue-50/50 text-blue-800 font-medium'
              : 'border-slate-200 bg-white text-slate-500 hover:bg-slate-50'
          }`}
        >
          <span className="truncate">
            {rowTaxLabels.length === 0
              ? 'Tanpa Pajak'
              : rowTaxLabels.map(t => t.short_code || t.name).join(', ')}
          </span>
          {!(rowTaxLabels.length > 0 && !financialDisabled) && (
            <span className="text-[10px] text-slate-400 shrink-0">▾</span>
          )}
        </button>

        {rowTaxLabels.length > 0 && !financialDisabled && (
          <div className="absolute right-1.5 flex items-center gap-0.5">
            <button
              type="button"
              onClick={e => {
                e.stopPropagation()
                updateItem(idx, { tax_ids: [] })
                if (openTaxPickerRow === idx) setOpenTaxPickerRow(null)
              }}
              className="p-1 text-[11px] text-slate-400 hover:text-red-600 font-bold transition-colors cursor-pointer"
              title="Hapus pajak baris ini"
              aria-label="Hapus pajak baris ini"
            >
              ✕
            </button>
            <button
              type="button"
              tabIndex={-1}
              onClick={() => {
                if (openTaxPickerRow === idx) {
                  setOpenTaxPickerRow(null)
                } else {
                  setTaxHighlightIdx(0)
                  setOpenTaxPickerRow(idx)
                }
              }}
              className="p-0.5 text-[10px] text-slate-400 hover:text-slate-600 cursor-pointer"
            >
              ▾
            </button>
          </div>
        )}
      </div>

      {openTaxPickerRow === idx && !financialDisabled && (
        <div
          className={`absolute ${alignLeft ? 'left-0' : 'right-0'} top-full mt-1 z-30 w-64 max-w-[calc(100vw-3rem)] bg-white border border-slate-200 rounded-lg shadow-lg p-2 space-y-1`}
        >
          <div className="flex items-center justify-between pb-1 border-b border-slate-100 px-1">
            <span className="text-[11px] font-semibold text-slate-600">Pilih Pajak Baris #{idx + 1}</span>
            {rowTaxIds.length > 0 && (
              <button
                type="button"
                onClick={() => {
                  updateItem(idx, { tax_ids: [] })
                  setOpenTaxPickerRow(null)
                }}
                className="text-[11px] font-medium text-red-500 hover:underline cursor-pointer"
              >
                Kosongkan
              </button>
            )}
          </div>
          {purchaseTaxOptions.length === 0 ? (
            <div className="text-[11px] text-slate-400 py-2 text-center">Belum ada tarif pajak aktif.</div>
          ) : (
            <div className="max-h-48 overflow-y-auto space-y-0.5">
              {purchaseTaxOptions.map((tax, tIdx) => {
                const checked = rowTaxIds.includes(tax.id)
                const highlighted = tIdx === taxHighlightIdx
                return (
                  <button
                    key={tax.id}
                    type="button"
                    onMouseEnter={() => setTaxHighlightIdx(tIdx)}
                    onClick={() => {
                      toggleItemTax(idx, tax.id)
                      setOpenTaxPickerRow(null)
                    }}
                    className={`w-full flex items-center justify-between gap-2 px-2 py-2 rounded-md text-xs cursor-pointer transition text-left ${
                      highlighted
                        ? 'bg-blue-50 text-blue-900'
                        : checked
                        ? 'bg-blue-50/50 text-blue-900'
                        : 'hover:bg-slate-50 text-slate-700'
                    }`}
                  >
                    <span className="flex items-center gap-2 min-w-0">
                      <span className="text-[11px] font-bold w-3.5 text-blue-600">{checked ? '✓' : ''}</span>
                      <span className="truncate font-medium">{tax.name}</span>
                    </span>
                    <span className="text-[11px] text-slate-500 tabular-nums shrink-0">
                      {tax.tax_type === 'withholding_tax' ? `-${tax.rate}%` : `+${tax.rate}%`}
                    </span>
                  </button>
                )
              })}
            </div>
          )}
        </div>
      )}
    </div>
  )

  const selectProduct = (idx: number, p: ComboProduct | null) => {
    if (!p) {
      updateItem(idx, { product_id: undefined, variant_id: null, name: '' })
      return
    }
    setItems(prev => {
      const next = prev.map((it, i) =>
        i === idx
          ? {
              product_id: p.id,
              variant_id: p.variant_id || null,
              name: p.name,
              quantity: it.quantity,
              price: p.cost_price || p.price || 0,
              discount: it.discount || 0,
              tax_ids: Array.isArray(it.tax_ids) ? it.tax_ids : [],
              is_physical: p.type ? p.type === 'physical' : true
            }
          : it
      )
      if (idx === prev.length - 1) next.push(emptyItem())
      return next
    })
  }

  const handleQuickAddProductSuccess = (savedProduct?: SavedProductResult) => {
    if (!savedProduct?.id) return

    const savedVariants = (savedProduct.product_variants || []).filter(v => Boolean(v?.id))
    const productType: 'physical' | 'service' = savedProduct.stock_type === 'unavailable' ? 'service' : 'physical'
    const normalizedProduct: Product = {
      id: savedProduct.id,
      name: savedProduct.name,
      sku: savedProduct.sku || null,
      price: Number(savedProduct.price || 0),
      cost_price: Number(savedProduct.cost_price ?? 0),
      type: productType,
      stock_quantity: savedProduct.stock_quantity ?? 0,
      stock_type: savedProduct.stock_type || 'tracked',
      product_variants: savedVariants
    }

    setProducts(prev => {
      const next = prev.filter(p => p.id !== normalizedProduct.id)
      const sorted = [...next, normalizedProduct].sort((a, b) => a.name.localeCompare(b.name))
      if (activeBizId) setCachedPurchaseProducts(activeBizId, sorted)
      return sorted
    })

    if (savedVariants.length > 0) {
      setVariantCreatedPrompt({
        productName: normalizedProduct.name,
        variantCount: savedVariants.length
      })
      return
    }

    if (quickAddProductRowIdx !== null) {
      selectProduct(quickAddProductRowIdx, {
        id: normalizedProduct.id,
        variant_id: null,
        name: normalizedProduct.name,
        price: normalizedProduct.price,
        sku: normalizedProduct.sku,
        cost_price: savedProduct.cost_price ?? null,
        stock_quantity: normalizedProduct.stock_quantity,
        stock_type: normalizedProduct.stock_type,
        is_variant: false,
        type: normalizedProduct.type
      })
    }
  }

  const removeItem = (idx: number) => setItems(prev => (prev.length === 1 ? prev : prev.filter((_, i) => i !== idx)))

  const compressImage = (file: File): Promise<Blob> =>
    new Promise((resolve, reject) => {
      const reader = new FileReader()
      reader.readAsDataURL(file)
      reader.onload = event => {
        const img = new Image()
        img.src = event.target?.result as string
        img.onload = () => {
          const canvas = document.createElement('canvas')
          const MAX = 1024
          let w = img.width
          let h = img.height
          if (w > h && w > MAX) {
            h *= MAX / w
            w = MAX
          } else if (h > MAX) {
            w *= MAX / h
            h = MAX
          }
          canvas.width = w
          canvas.height = h
          canvas.getContext('2d')?.drawImage(img, 0, 0, w, h)
          canvas.toBlob(b => (b ? resolve(b) : reject('Blob null')), 'image/jpeg', 0.75)
        }
      }
    })

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (!file || !activeBizId) return
    setCompressing(true)
    setUploadProgress('Mempersiapkan berkas...')
    try {
      let finalFile: Blob | File = file
      if (file.type.startsWith('image/')) {
        setUploadProgress('Mengompres nota pembelian...')
        finalFile = await compressImage(file)
      }
      setUploadProgress('Mengunggah nota...')
      const ext = file.type.startsWith('image/') ? 'jpg' : file.name.split('.').pop()
      const fileName = `${activeBizId}/${Date.now()}_purchase_receipt.${ext}`
      const { error } = await supabase.storage
        .from('attachments')
        .upload(fileName, finalFile, { contentType: file.type.startsWith('image/') ? 'image/jpeg' : file.type, upsert: true })
      if (error) throw error
      const {
        data: { publicUrl }
      } = supabase.storage.from('attachments').getPublicUrl(fileName)
      setAttachmentUrl(publicUrl)
      setUploadProgress('Nota berhasil diunggah')
    } catch (err: unknown) {
      console.error(err)
      alert('Gagal mengunggah nota: ' + (err instanceof Error ? err.message : String(err)))
      setUploadProgress('')
    } finally {
      setCompressing(false)
    }
  }

  const submitWithMode = async (docMode: SaveMode, overrideNumber?: string) => {
    if (isSubmittingRef.current || lockedReason) return

    const isMetaOnly = isEdit && existingDocStatus === 'ordered'

    if (isMetaOnly) {
      isSubmittingRef.current = true
      setSaving(true)
      try {
        const res = await fetch(`/api/purchases?id=${purchaseId}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', ...(activeBizId ? { 'x-business-id': activeBizId } : {}) },
          body: JSON.stringify({
            business_id: activeBizId || undefined,
            metadata_only: true,
            due_date: dueDate || null,
            payment_terms: paymentTerm,
            supplier_reference: supplierReference.trim() || null,
            notes: notes.trim() || null,
            attachment_url: attachmentUrl || null
          })
        })
        if (!res.ok) {
          const errData = await res.json().catch(() => null)
          throw new Error(errData?.error || 'Gagal memperbarui metadata pembelian')
        }
        const savedPurchase = await res.json().catch(() => null)
        if (activeBizId) {
          invalidateAccountingReportCache(activeBizId)
          if (savedPurchase?.id) upsertPurchaseInCache(activeBizId, savedPurchase as Purchase, true)
        }
        setShowSuccess(true)
      } catch (err: unknown) {
        alert(err instanceof Error ? err.message : 'Gagal memperbarui pembelian')
      } finally {
        isSubmittingRef.current = false
        setSaving(false)
      }
      return
    }

    const filled = items.filter(i => i.product_id || i.name.trim())
    if (filled.length === 0) {
      alert('Tambahkan minimal 1 barang pembelian.')
      return
    }
    if (filled.some(i => !i.name.trim() || i.quantity <= 0 || i.price < 0)) {
      alert('Mohon periksa baris barang: nama wajib diisi dan harga/kuantitas harus valid.')
      return
    }
    const noProduct = filled.findIndex(i => !i.product_id)
    if (noProduct !== -1) {
      alert(`Baris ke-${noProduct + 1} ("${filled[noProduct].name || 'kosong'}") belum terhubung ke produk. Pilih produk dari daftar.`)
      return
    }
    if (taxCalc.rawGrandTotalBeforeClamp < 0) {
      alert('Total potongan pajak tidak boleh melebihi total tagihan pembelian!')
      return
    }
    const paid = docMode === 'ordered_and_received' && recordInitialPayment ? parseFloat(amountPaid) || 0 : 0
    if (!isEdit && paid > 0 && !paymentAccountId) {
      alert('Pilih Kas/Bank untuk uang muka/pembayaran awal!')
      return
    }
    if (paid > grandTotal) {
      alert('Uang muka tidak boleh melebihi total tagihan!')
      return
    }

    const effectiveNumber = overrideNumber !== undefined ? overrideNumber : purchaseNumber.trim()

    setPendingSaveMode(docMode)
    isSubmittingRef.current = true
    setSaving(true)
    try {
      const payload = {
        business_id: activeBizId || undefined,
        supplier_id: supplierId || null,
        purchase_number: effectiveNumber,
        supplier_reference: supplierReference.trim() || null,
        payment_terms: paymentTerm,
        notes: notes.trim() || null,
        document_status: docMode,
        date,
        due_date: dueDate || null,
        items: filled.map(i => ({
          product_id: i.product_id,
          variant_id: i.variant_id || null,
          name: i.name.trim(),
          quantity: i.quantity,
          price: i.price,
          discount: Math.max(0, Math.round(Number(i.discount) || 0)),
          tax_ids: Array.isArray(i.tax_ids) ? i.tax_ids : [],
          is_physical: i.is_physical
        })),
        discount_amount: Math.min(Math.max(0, Math.round(parseFloat(discount) || 0)), subtotal),
        other_fees: Math.max(0, Math.round(parseFloat(fees) || 0)),
        amount_paid: paid,
        payment_method_account_id: paymentAccountId || null,
        attachment_url: attachmentUrl || null,
        tax_ids: taxIds,
        tax_mode: taxMode,
        tax_creditable: taxCreditable
      }
      const res = await fetch(isEdit ? `/api/purchases?id=${purchaseId}` : '/api/purchases', {
        method: isEdit ? 'PUT' : 'POST',
        headers: { 'Content-Type': 'application/json', ...(activeBizId ? { 'x-business-id': activeBizId } : {}) },
        body: JSON.stringify(payload)
      })
      if (!res.ok) {
        const errData = await res.json().catch(() => null)
        if (res.status === 409 || errData?.code === 'DUPLICATE_PURCHASE_NUMBER') {
          setDuplicateModalMsg(errData?.error || `Nomor pembelian "${effectiveNumber}" sudah digunakan.`)
          return
        }
        throw new Error(errData?.error || 'Gagal menyimpan pembelian')
      }
      const savedPurchase = await res.json().catch(() => null)
      if (activeBizId) {
        invalidateAccountingReportCache(activeBizId)
        if (savedPurchase?.id) upsertPurchaseInCache(activeBizId, savedPurchase as Purchase, isEdit)
      }
      setShowSuccess(true)
    } catch (err: unknown) {
      alert(err instanceof Error ? err.message : 'Gagal menyimpan pembelian')
    } finally {
      isSubmittingRef.current = false
      setSaving(false)
    }
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    const mode = isEdit && existingReceiptStatus === 'none' ? (existingDocStatus === 'draft' ? 'draft' : 'ordered') : 'ordered_and_received'
    await submitWithMode(mode)
  }

  const disabled = Boolean(lockedReason)
  const isMetadataOnlyEdit = isEdit && existingDocStatus === 'ordered'
  const financialDisabled = disabled || isMetadataOnlyEdit

  const headerTitle = (
    <span className="flex items-center gap-2 text-lg sm:text-xl font-semibold text-slate-900">
      <Link href="/purchases" className="text-slate-400 hover:text-blue-600 font-medium transition-colors">
        Pembelian
      </Link>
      <span className="text-slate-300 font-normal">/</span>
      <span>{isEdit ? purchaseNumber || 'Edit' : 'Baru'}</span>
    </span>
  )

  if (loadingPurchase) {
    return (
      <PageLayout title={headerTitle} showBackButton={false} width="lg" mobileBackFallback="/purchases">
        <div className="bg-white border border-slate-200 rounded-lg p-8 text-center text-xs text-slate-400">Memuat data pembelian...</div>
      </PageLayout>
    )
  }

  if (loadError) {
    return (
      <PageLayout title={headerTitle} showBackButton={false} width="lg" mobileBackFallback="/purchases">
        <div className="bg-red-50 border border-red-200 rounded-lg p-6 text-sm text-red-700 font-medium">
          {loadError}
          <Link href="/purchases" className="ml-3 underline">
            Kembali ke daftar
          </Link>
        </div>
      </PageLayout>
    )
  }

  return (
    <PageLayout
      title={headerTitle}
      showBackButton={false}
      width="lg"
      mobileBackFallback="/purchases"
    >
      <form
        onSubmit={handleSubmit}
        onChangeCapture={() => {
          hasUserEditedRef.current = true
        }}
        className="space-y-5 pb-24"
      >
        {lockedReason && (
          <div className="bg-amber-50 border border-amber-200 rounded-lg px-4 py-3 text-xs font-medium text-amber-800">{lockedReason}</div>
        )}
        {!lockedReason && isMetadataOnlyEdit && (
          <div className="bg-blue-50 border border-blue-200 rounded-lg px-4 py-3 text-xs font-medium text-blue-800">
            Pembelian ini sudah berjurnal. Hanya Jatuh Tempo, Termin, Ref. Pemasok, Catatan, dan Lampiran yang dapat diubah. Untuk koreksi barang atau harga, gunakan Void lalu Duplikat.
          </div>
        )}

        {/* 1. Header fields (1-column Zoho sheet) */}
        <section className="bg-white border border-slate-200 rounded-lg p-5">
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
            <div className="lg:col-span-2">
              <div className="flex justify-between items-center mb-1.5">
                <label className={labelCls + ' !mb-0'}>Pemasok</label>
                {!financialDisabled && (
                  <button
                    type="button"
                    onClick={() => {
                      setQuickAddSupplierQuery('')
                      setIsQuickAddSupplierOpen(true)
                    }}
                    className="text-xs font-medium text-blue-600 hover:text-blue-700 cursor-pointer"
                  >
                    + Pemasok Baru
                  </button>
                )}
              </div>
              <SupplierSelectCombobox
                suppliers={suppliers}
                selectedSupplierId={supplierId}
                disabled={financialDisabled}
                onSelectSupplier={id => setSupplierId(id)}
                onAddNewSupplier={q => {
                  setQuickAddSupplierQuery(q || '')
                  setIsQuickAddSupplierOpen(true)
                }}
                placeholder="Cari & pilih pemasok..."
              />
            </div>
            <div>
              <label className={labelCls}>
                No. Pembelian <span className="text-slate-400 font-normal">(opsional)</span>
              </label>
              <input
                ref={numberInputRef}
                type="text"
                disabled={financialDisabled}
                placeholder="Otomatis (PUR-DDMMYYYY-xxx)"
                className={inputCls}
                value={purchaseNumber}
                onChange={e => setPurchaseNumber(e.target.value)}
              />
            </div>
            <div>
              <label className={labelCls}>Tanggal Pembelian *</label>
              <input
                type="date"
                required
                disabled={financialDisabled}
                className={inputCls}
                value={date}
                onChange={e => {
                  setDate(e.target.value)
                  if (paymentTerm !== 'custom') applyTerm(paymentTerm, e.target.value)
                }}
              />
            </div>
            <div>
              <label className={labelCls}>Termin Pembayaran</label>
              <select disabled={disabled} className={inputCls} value={paymentTerm} onChange={e => applyTerm(e.target.value as PaymentTerm, date)}>
                {PAYMENT_TERMS.map(t => (
                  <option key={t.key} value={t.key}>
                    {t.label}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className={labelCls}>Jatuh Tempo</label>
              <input
                type="date"
                disabled={disabled}
                className={inputCls}
                value={dueDate}
                onChange={e => {
                  setDueDate(e.target.value)
                  setPaymentTerm('custom')
                }}
              />
            </div>
            <div>
              <label className={labelCls}>Ref. Pemasok (No. Faktur/SJ)</label>
              <input
                type="text"
                disabled={disabled}
                placeholder="Opsional..."
                className={inputCls}
                value={supplierReference}
                onChange={e => setSupplierReference(e.target.value)}
              />
            </div>
          </div>
        </section>

        {/* 2. Full-width Spreadsheet Item Grid */}
        <section className="bg-white border border-slate-200 rounded-lg">
          <div className="px-5 py-3 border-b border-slate-200 bg-[#f8fafc] rounded-t-lg flex justify-between items-center">
            <h3 className="text-xs font-semibold text-slate-700">Rincian Barang</h3>
            <span className="text-[11px] text-slate-400">Baris baru ditambahkan otomatis</span>
          </div>
          {/* Mobile & Tablet Jurnal-style Line-Item Cards (< lg) */}
          <div className="lg:hidden divide-y divide-slate-200">
            {items.map((item, idx) => {
              const grossLine = Math.round(item.quantity * item.price)
              const discLine = Math.max(0, Math.round(Number(item.discount) || 0))
              const netLine = Math.max(0, grossLine - discLine)
              const rowTaxIds = Array.isArray(item.tax_ids) ? item.tax_ids : []
              const rowTaxLabels = rowTaxIds
                .map(id => availableTaxes.find(t => t.id === id))
                .filter((t): t is BusinessTaxRate => Boolean(t))

              return (
                <div key={idx} className="p-4 space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-3">
                      <span className="text-xs font-semibold text-slate-400 tabular-nums">#{idx + 1}</span>
                      <label className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-600 cursor-pointer select-none">
                        <input
                          type="checkbox"
                          disabled={financialDisabled}
                          checked={item.is_physical}
                          onChange={e => updateItem(idx, { is_physical: e.target.checked })}
                          className="rounded border-slate-300 text-blue-600 focus:ring-blue-500 cursor-pointer"
                        />
                        <span>Barang Fisik</span>
                      </label>
                    </div>
                    <button
                      type="button"
                      onClick={() => removeItem(idx)}
                      disabled={financialDisabled || items.length === 1}
                      className="text-xs font-medium text-red-500 hover:text-red-700 px-2 py-1 rounded hover:bg-red-50 disabled:opacity-30 cursor-pointer"
                    >
                      Hapus
                    </button>
                  </div>

                  <div>
                    <label className={labelCls}>Produk / Jasa *</label>
                    <ProductSelectCombobox
                      products={comboboxProducts}
                      selectedProductId={item.product_id || null}
                      selectedVariantId={item.variant_id || null}
                      selectedProductName={item.name}
                      disabled={financialDisabled}
                      showCostPrice
                      placeholder="Ketik nama / SKU produk..."
                      onSelectProduct={p => selectProduct(idx, p as ComboProduct)}
                      onClearProduct={() => selectProduct(idx, null)}
                      onAddNewProduct={
                        financialDisabled
                          ? undefined
                          : query => {
                              setQuickAddProductRowIdx(idx)
                              setQuickAddProductQuery(query)
                              setIsQuickAddProductOpen(true)
                            }
                      }
                    />
                    {item.product_id && (() => {
                      const targetName =
                        internalProductNameMap.get(`${item.product_id}:${item.variant_id || ''}`) ||
                        internalProductNameMap.get(`${item.product_id}:`)
                      if (targetName && targetName.toLowerCase() !== (item.name || '').trim().toLowerCase()) {
                        return (
                          <div className="mt-1 text-[11px] text-indigo-600 font-medium">
                            Stok masuk ke: {targetName}
                          </div>
                        )
                      }
                      return null
                    })()}
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className={labelCls}>Qty</label>
                      <FormattedNumberInput
                        min={1}
                        disabled={financialDisabled}
                        locale={numberLocale}
                        className={inputCls + ' text-right tabular-nums'}
                        value={item.quantity}
                        onChangeValue={val => updateItem(idx, { quantity: val })}
                      />
                    </div>
                    <div>
                      <label className={labelCls}>Harga Satuan</label>
                      <FormattedNumberInput
                        min={0}
                        disabled={financialDisabled}
                        locale={numberLocale}
                        className={inputCls + ' text-right tabular-nums'}
                        value={item.price}
                        onChangeValue={val => updateItem(idx, { price: val })}
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className={labelCls}>Diskon (Rp)</label>
                      <FormattedNumberInput
                        min={0}
                        disabled={financialDisabled}
                        locale={numberLocale}
                        placeholder="0"
                        className={inputCls + ' text-right tabular-nums'}
                        value={item.discount || 0}
                        onChangeValue={val => updateItem(idx, { discount: val })}
                      />
                    </div>
                    <div>
                      <label className={labelCls}>Pajak</label>
                      {renderTaxPicker(idx, rowTaxIds, rowTaxLabels, false)}
                    </div>
                  </div>

                  <div className="flex items-center justify-between pt-2 border-t border-slate-100 text-[13px] tabular-nums">
                    <span className="text-slate-500 font-medium">Jumlah Baris</span>
                    <div className="text-right">
                      {discLine > 0 && (
                        <span className="text-xs text-slate-400 line-through mr-2">{formatIDR(grossLine)}</span>
                      )}
                      <span className="font-semibold text-slate-900">{formatIDR(netLine)}</span>
                    </div>
                  </div>
                </div>
              )
            })}
          </div>

          {/* Desktop Spreadsheet Table (>= lg) */}
          <div className={`hidden lg:block overflow-x-auto ${openTaxPickerRow !== null ? 'pb-52 -mb-52' : ''}`}>
            <table className="w-full text-left border-collapse min-w-[960px]">
              <thead>
                <tr className="bg-[#f8fafc] border-b border-slate-200 text-[11.5px] font-medium text-slate-500">
                  <th className="py-2.5 px-3 w-10">#</th>
                  <th className="py-2.5 px-3 min-w-[260px]">Produk</th>
                  <th className="py-2.5 px-2 w-16 text-center">Fisik</th>
                  <th className="py-2.5 px-2 w-24 text-right">Qty</th>
                  <th className="py-2.5 px-2 w-36 text-right">Harga Satuan</th>
                  <th className="py-2.5 px-2 w-32 text-right">Diskon (Rp)</th>
                  <th className="py-2.5 px-2 w-40">Pajak</th>
                  <th className="py-2.5 px-3 w-36 text-right">Jumlah</th>
                  <th className="py-2.5 px-2 w-10" />
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-[13px]">
                {items.map((item, idx) => {
                  const grossLine = Math.round(item.quantity * item.price)
                  const discLine = Math.max(0, Math.round(Number(item.discount) || 0))
                  const netLine = Math.max(0, grossLine - discLine)
                  const rowTaxIds = Array.isArray(item.tax_ids) ? item.tax_ids : []
                  const rowTaxLabels = rowTaxIds
                    .map(id => availableTaxes.find(t => t.id === id))
                    .filter((t): t is BusinessTaxRate => Boolean(t))

                  return (
                    <tr key={idx} className="align-top hover:bg-slate-50/60">
                      <td className="p-3 text-slate-400 tabular-nums">{idx + 1}</td>
                      <td className="p-2">
                        <ProductSelectCombobox
                          products={comboboxProducts}
                          selectedProductId={item.product_id || null}
                          selectedVariantId={item.variant_id || null}
                          selectedProductName={item.name}
                          disabled={financialDisabled}
                          showCostPrice
                          placeholder="Ketik nama / SKU produk..."
                          onSelectProduct={p => selectProduct(idx, p as ComboProduct)}
                          onClearProduct={() => selectProduct(idx, null)}
                          onAddNewProduct={
                            financialDisabled
                              ? undefined
                              : query => {
                                  setQuickAddProductRowIdx(idx)
                                  setQuickAddProductQuery(query)
                                  setIsQuickAddProductOpen(true)
                                }
                          }
                        />
                        {item.product_id && (() => {
                          const targetName =
                            internalProductNameMap.get(`${item.product_id}:${item.variant_id || ''}`) ||
                            internalProductNameMap.get(`${item.product_id}:`)
                          if (targetName && targetName.toLowerCase() !== (item.name || '').trim().toLowerCase()) {
                            return (
                              <div className="mt-1 text-[11px] text-indigo-600 font-medium">
                                Stok masuk ke: {targetName}
                              </div>
                            )
                          }
                          return null
                        })()}
                      </td>
                      <td className="p-2 text-center">
                        <input
                          type="checkbox"
                          disabled={financialDisabled}
                          checked={item.is_physical}
                          onChange={e => updateItem(idx, { is_physical: e.target.checked })}
                          className="rounded border-slate-300 text-blue-600 focus:ring-blue-500 cursor-pointer"
                        />
                      </td>
                      <td className="p-2">
                        <FormattedNumberInput
                          min={1}
                          disabled={financialDisabled}
                          locale={numberLocale}
                          className={inputCls + ' text-right tabular-nums'}
                          value={item.quantity}
                          onChangeValue={val => updateItem(idx, { quantity: val })}
                        />
                      </td>
                      <td className="p-2">
                        <FormattedNumberInput
                          min={0}
                          disabled={financialDisabled}
                          locale={numberLocale}
                          className={inputCls + ' text-right tabular-nums'}
                          value={item.price}
                          onChangeValue={val => updateItem(idx, { price: val })}
                        />
                      </td>
                      <td className="p-2">
                        <FormattedNumberInput
                          min={0}
                          disabled={financialDisabled}
                          locale={numberLocale}
                          placeholder="0"
                          className={inputCls + ' text-right tabular-nums'}
                          value={item.discount || 0}
                          onChangeValue={val => updateItem(idx, { discount: val })}
                        />
                      </td>
                      <td className="p-2">
                        {renderTaxPicker(idx, rowTaxIds, rowTaxLabels, false)}
                      </td>
                      <td className="p-3 text-right font-medium text-slate-900 tabular-nums whitespace-nowrap">
                        {discLine > 0 && (
                          <div className="text-[10.5px] text-slate-400 line-through font-normal">
                            {formatIDR(grossLine)}
                          </div>
                        )}
                        <div>{formatIDR(netLine)}</div>
                      </td>
                      <td className="p-2 text-center">
                        <button
                          type="button"
                          onClick={() => removeItem(idx)}
                          disabled={financialDisabled || items.length === 1}
                          className="text-red-500 hover:text-red-700 text-xs font-medium px-1.5 py-1 disabled:opacity-30 cursor-pointer"
                          aria-label="Hapus baris"
                        >
                          ✕
                        </button>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
          {!financialDisabled && (
            <div className="px-5 py-3 border-t border-slate-100 bg-[#f8fafc] rounded-b-lg">
              <button
                type="button"
                onClick={() => setItems(prev => [...prev, emptyItem()])}
                className="text-xs font-medium text-blue-600 hover:text-blue-700 cursor-pointer"
              >
                + Tambah Baris
              </button>
            </div>
          )}
        </section>

        {/* 3. Bottom 2-column split (Notes/Attachment on left, Totals & Initial Payment on right — Zoho/Wave style) */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-5 items-start">
          {/* Left: Notes & Attachment */}
          <section className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
            <div>
              <label className={labelCls}>Catatan Internal</label>
              <textarea
                rows={3}
                disabled={disabled}
                placeholder="Catatan pengiriman, syarat pembayaran, dll..."
                className={inputCls + ' resize-none'}
                value={notes}
                onChange={e => setNotes(e.target.value)}
              />
            </div>

            <div>
              <label className={labelCls + ' flex justify-between'}>
                <span>Nota Pembelian / Surat Jalan</span>
                <span className="text-[11px] text-slate-400 font-normal">(Otomatis dikompres)</span>
              </label>
              <div className="flex gap-2 items-center">
                <input type="file" accept="image/*,application/pdf" ref={fileInputRef} onChange={handleFileChange} className="hidden" />
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={compressing || disabled}
                  className="px-3.5 py-2 bg-white hover:bg-slate-50 border border-slate-200 text-slate-700 font-medium text-xs rounded-md transition-colors cursor-pointer disabled:opacity-50"
                >
                  {compressing ? 'Mengolah...' : 'Pilih Lampiran'}
                </button>
                {attachmentUrl && (
                  <a href={attachmentUrl} target="_blank" rel="noopener noreferrer" className="text-xs font-medium text-blue-600 hover:underline">
                    Lihat lampiran
                  </a>
                )}
              </div>
              {uploadProgress && <p className="text-[11px] text-slate-500 mt-1.5">{uploadProgress}</p>}
            </div>
          </section>

          {/* Right: Invoice/Wave-style Progressive Disclosure Ringkasan Tagihan */}
          <div className="space-y-4">
            <section className="bg-white border border-slate-200 rounded-lg p-5 space-y-4">
              {/* Header row with progressive disclosure pills */}
              <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-slate-200">
                <span className="text-xs font-bold uppercase tracking-wider text-slate-600">Ringkasan Tagihan</span>
                {!financialDisabled && (
                  <div className="flex flex-wrap items-center justify-end gap-1.5">
                    {!showDiscountInput && (
                      <button
                        type="button"
                        onClick={() => setShowDiscountInput(true)}
                        className="px-2.5 py-1 rounded-md bg-blue-50 hover:bg-blue-100 text-blue-700 text-xs font-semibold transition-colors cursor-pointer"
                      >
                        + Diskon
                      </button>
                    )}
                    {!showFeesInput && (
                      <button
                        type="button"
                        onClick={() => setShowFeesInput(true)}
                        className="px-2.5 py-1 rounded-md bg-blue-50 hover:bg-blue-100 text-blue-700 text-xs font-semibold transition-colors cursor-pointer"
                      >
                        + Biaya Lainnya
                      </button>
                    )}
                  </div>
                )}
              </div>

              {/* Clean rows */}
              <div className="space-y-3 text-[13px] tabular-nums">
                <div className="flex items-center justify-between text-slate-600">
                  <span>Subtotal</span>
                  <span className="font-semibold text-slate-900">{formatIDR(subtotal)}</span>
                </div>

                {showDiscountInput && (
                  <div className="flex items-center justify-between gap-3 pt-2.5 border-t border-slate-100">
                    <span className="text-slate-600">Diskon (Rp)</span>
                    <div className="flex items-center gap-2">
                      <FormattedNumberInput
                        min={0}
                        max={subtotal > 0 ? subtotal : undefined}
                        disabled={financialDisabled}
                        locale={numberLocale}
                        className="w-36 px-3 py-1.5 border border-slate-200 rounded-md text-[13px] text-right text-slate-800 outline-none focus:ring-2 focus:ring-blue-500/15 focus:border-blue-500 bg-white tabular-nums"
                        value={parseFloat(discount) || 0}
                        onChangeValue={val => setDiscount(String(val))}
                      />
                      {!financialDisabled && (
                        <button
                          type="button"
                          onClick={() => {
                            setDiscount('0')
                            setShowDiscountInput(false)
                          }}
                          className="text-slate-400 hover:text-red-500 text-sm px-1 cursor-pointer"
                          title="Hapus diskon"
                        >
                          ✕
                        </button>
                      )}
                    </div>
                  </div>
                )}

                {showFeesInput && (
                  <div className="flex items-center justify-between gap-3 pt-2.5 border-t border-slate-100">
                    <span className="text-slate-600">Ongkir / Biaya Lainnya (Rp)</span>
                    <div className="flex items-center gap-2">
                      <FormattedNumberInput
                        min={0}
                        disabled={financialDisabled}
                        locale={numberLocale}
                        className="w-36 px-3 py-1.5 border border-slate-200 rounded-md text-[13px] text-right text-slate-800 outline-none focus:ring-2 focus:ring-blue-500/15 focus:border-blue-500 bg-white tabular-nums"
                        value={parseFloat(fees) || 0}
                        onChangeValue={val => setFees(String(val))}
                      />
                      {!financialDisabled && (
                        <button
                          type="button"
                          onClick={() => {
                            setFees('0')
                            setShowFeesInput(false)
                          }}
                          className="text-slate-400 hover:text-red-500 text-sm px-1 cursor-pointer"
                          title="Hapus biaya lainnya"
                        >
                          ✕
                        </button>
                      )}
                    </div>
                  </div>
                )}

                {taxCalc.taxLines.length > 0 && (() => {
                  const primaryDpp =
                    taxCalc.taxLines.find(tl => tl.tax_type === 'sales_tax')?.taxable_amount ??
                    taxCalc.taxLines[0]?.taxable_amount ??
                    taxCalc.dppAmount
                  return (
                    <div className="flex justify-between text-xs text-slate-500 pt-2 border-t border-slate-100">
                      <span>DPP (Dasar Pengenaan Pajak)</span>
                      <span className="font-medium text-slate-700">{formatIDR(primaryDpp)}</span>
                    </div>
                  )
                })()}

                {taxCalc.taxLines.map((tl, i) => (
                  <div key={`${tl.tax_id || tl.name}-${i}`} className={`flex justify-between text-xs ${tl.tax_type === 'withholding_tax' ? 'text-amber-600' : 'text-slate-600'}`}>
                    <span>
                      {tl.name || tl.short_code}{' '}
                      <span className="text-[10.5px] text-slate-400">({tl.rate}%)</span>
                    </span>
                    <span className="font-medium">
                      {tl.tax_type === 'withholding_tax'
                        ? `-${formatIDR(tl.tax_amount)}`
                        : tl.is_inclusive
                          ? `(Inkl.) ${formatIDR(tl.tax_amount)}`
                          : `+${formatIDR(tl.tax_amount)}`}
                    </span>
                  </div>
                ))}

                <div className="flex items-center justify-between pt-3 border-t-2 border-slate-900">
                  <span className="text-[15px] font-bold text-slate-900">Total Akhir</span>
                  <span className="text-[16px] font-bold text-blue-700">{formatIDR(grandTotal)}</span>
                </div>
              </div>

              {!isEdit && (
                <div className="pt-2 border-t border-slate-100 space-y-3">
                  <label className="flex items-center gap-2 text-[13px] font-medium text-slate-700 cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={recordInitialPayment}
                      onChange={e => {
                        const checked = e.target.checked
                        setRecordInitialPayment(checked)
                        if (checked && (parseFloat(amountPaid) || 0) <= 0 && grandTotal > 0) {
                          setAmountPaid(String(grandTotal))
                        }
                      }}
                      className="rounded border-slate-300 text-blue-600 focus:ring-blue-500 cursor-pointer"
                    />
                    <span>Catat pembayaran awal / uang muka sekarang</span>
                  </label>

                  {recordInitialPayment && (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 p-3.5 bg-[#f8fafc] border border-slate-200 rounded-md">
                      <div>
                        <div className="flex justify-between items-center mb-1.5">
                          <label className={labelCls + ' !mb-0'}>Jumlah Dibayar (Rp)</label>
                          <button
                            type="button"
                            onClick={() => setAmountPaid(String(grandTotal))}
                            className="text-[11px] font-medium text-blue-600 hover:underline cursor-pointer"
                          >
                            Lunas
                          </button>
                        </div>
                        <FormattedNumberInput
                          min={0}
                          max={grandTotal}
                          locale={numberLocale}
                          className={inputCls + ' text-right tabular-nums'}
                          value={parseFloat(amountPaid) || 0}
                          onChangeValue={val => setAmountPaid(String(val))}
                        />
                      </div>
                      <div>
                        <label className={labelCls}>Dibayar dari (Kas/Bank) *</label>
                        <select className={inputCls} value={paymentAccountId} onChange={e => setPaymentAccountId(e.target.value)}>
                          <option value="">-- Pilih Kas/Bank --</option>
                          {paymentAccounts.map(a => (
                            <option key={a.id} value={a.id}>
                              {a.name}
                            </option>
                          ))}
                        </select>
                      </div>
                      <div className="sm:col-span-2 flex justify-between text-xs font-semibold text-red-600 pt-1.5 border-t border-slate-200 tabular-nums">
                        <span>Sisa Tagihan</span>
                        <span>{formatIDR(Math.max(0, grandTotal - (parseFloat(amountPaid) || 0)))}</span>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </section>
          </div>
        </div>

        {/* Sticky action bar */}
        <div className="fixed bottom-0 inset-x-0 z-30 bg-white/95 backdrop-blur border-t border-slate-200 px-4 py-3">
          <div className="flex flex-wrap justify-end gap-2 max-w-[1600px] mx-auto">
            <button
              type="button"
              onClick={() => router.push('/purchases')}
              className="px-4 py-2 border border-slate-200 text-slate-600 font-medium text-[13px] rounded-md hover:bg-slate-50 transition-colors cursor-pointer"
            >
              Batal
            </button>
            {!isEdit ? (
              <>
                <button
                  type="button"
                  onClick={() => submitWithMode('draft')}
                  disabled={saving || compressing || disabled}
                  className="px-4 py-2 border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 font-medium text-[13px] rounded-md transition-all disabled:opacity-50 cursor-pointer"
                >
                  Simpan Draft
                </button>
                <button
                  type="button"
                  onClick={() => submitWithMode('ordered')}
                  disabled={saving || compressing || disabled}
                  className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white font-medium text-[13px] rounded-md transition-all disabled:opacity-50 cursor-pointer"
                >
                  Simpan &amp; Pesan
                </button>
                <button
                  type="submit"
                  disabled={saving || compressing || disabled}
                  className="px-5 py-2 bg-[#2563eb] hover:bg-[#1d4ed8] text-white font-medium text-[13px] rounded-md shadow-xs transition-all disabled:opacity-50 cursor-pointer"
                >
                  {saving ? 'Menyimpan...' : 'Simpan & Terima Barang'}
                </button>
              </>
            ) : (
              <>
                {existingDocStatus === 'draft' && (
                  <button
                    type="button"
                    onClick={() => submitWithMode('ordered')}
                    disabled={saving || compressing || disabled}
                    className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white font-medium text-[13px] rounded-md transition-all disabled:opacity-50 cursor-pointer"
                  >
                    Simpan &amp; Pesan
                  </button>
                )}
                <button
                  type="submit"
                  disabled={saving || compressing || disabled}
                  className="px-5 py-2 bg-[#2563eb] hover:bg-[#1d4ed8] text-white font-medium text-[13px] rounded-md shadow-xs transition-all disabled:opacity-50 cursor-pointer"
                >
                  {saving ? 'Menyimpan...' : 'Simpan Perubahan'}
                </button>
              </>
            )}
          </div>
        </div>
      </form>

      <QuickAddSupplierModal
        isOpen={isQuickAddSupplierOpen}
        onClose={() => setIsQuickAddSupplierOpen(false)}
        initialName={quickAddSupplierQuery}
        onSuccess={s => {
          setSuppliers(prev => {
            const next = [...prev, s]
            if (activeBizId) {
              const prevLookups = getCachedPurchaseLookups(activeBizId)
              if (prevLookups) {
                setCachedPurchaseLookups(activeBizId, { ...prevLookups, suppliers: next })
              }
            }
            return next
          })
          setSupplierId(s.id)
        }}
      />

      {/* Duplicate Purchase Number Notification Modal */}
      {duplicateModalMsg &&
        mounted &&
        createPortal(
          <div className="fixed inset-0 bg-slate-900/40 backdrop-blur-xs flex items-center justify-center p-4 z-50">
            <div className="bg-white rounded-lg shadow-lg border border-slate-200 max-w-sm w-full p-6 space-y-4">
              <div className="flex items-start gap-3">
                <div className="w-9 h-9 rounded-full bg-amber-50 text-amber-600 flex items-center justify-center shrink-0">
                  <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v3.75m9-.75a9 9 0 1 1-18 0 9 9 0 0 1 18 0Zm-9 3.75h.008v.008H12v-.008Z" />
                  </svg>
                </div>
                <div>
                  <h2 className="text-sm font-semibold text-slate-900">Nomor Pembelian Sudah Ada</h2>
                  <p className="text-xs text-slate-600 mt-1">{duplicateModalMsg}</p>
                </div>
              </div>
              <div className="flex flex-col gap-2 pt-1">
                {!isEdit && (
                  <button
                    type="button"
                    onClick={() => {
                      setDuplicateModalMsg(null)
                      setPurchaseNumber('')
                      submitWithMode(pendingSaveMode, '')
                    }}
                    className="w-full px-4 py-2 bg-[#2563eb] hover:bg-[#1d4ed8] text-white font-medium text-[13px] rounded-md cursor-pointer"
                  >
                    Kosongkan &amp; Buat Nomor Otomatis
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    setDuplicateModalMsg(null)
                    setTimeout(() => numberInputRef.current?.focus(), 50)
                  }}
                  className="w-full px-4 py-2 border border-slate-200 text-slate-700 font-medium text-[13px] rounded-md hover:bg-slate-50 cursor-pointer"
                >
                  Ubah Nomor Manual
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}

      {showSuccess &&
        mounted &&
        createPortal(
          <div className="fixed inset-0 bg-slate-900/40 backdrop-blur-xs flex items-center justify-center p-4 z-50">
            <div className="bg-white rounded-lg shadow-lg border border-slate-200 max-w-sm w-full p-6 text-center space-y-4">
              <div className="mx-auto w-10 h-10 rounded-full bg-emerald-50 text-emerald-600 flex items-center justify-center">
                <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="m4.5 12.75 6 6 9-13.5" />
                </svg>
              </div>
              <h2 className="text-sm font-semibold text-slate-900">
                {isEdit ? 'Perubahan pembelian tersimpan' : 'Pembelian tersimpan'}
              </h2>
              <p className="text-xs text-slate-500">
                {isEdit ? 'Pembaruan data pembelian telah disinkronkan.' : 'Data pembelian berhasil dicatat ke sistem.'}
              </p>
              <div className="flex flex-col gap-2">
                {!isEdit ? (
                  <>
                    <button
                      onClick={() => {
                        setShowSuccess(false)
                        resetForCreate()
                      }}
                      className="w-full px-4 py-2 bg-[#2563eb] hover:bg-[#1d4ed8] text-white font-medium text-[13px] rounded-md cursor-pointer"
                    >
                      Buat Pembelian Lagi
                    </button>
                    <button
                      onClick={() => router.push('/purchases')}
                      className="w-full px-4 py-2 border border-slate-200 text-slate-600 font-medium text-[13px] rounded-md hover:bg-slate-50 cursor-pointer"
                    >
                      Selesai &amp; Kembali
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      onClick={() => router.push('/purchases')}
                      className="w-full px-4 py-2 bg-[#2563eb] hover:bg-[#1d4ed8] text-white font-medium text-[13px] rounded-md cursor-pointer"
                    >
                      Selesai &amp; Kembali ke Daftar
                    </button>
                    <button
                      onClick={() => setShowSuccess(false)}
                      className="w-full px-4 py-2 border border-slate-200 text-slate-600 font-medium text-[13px] rounded-md hover:bg-slate-50 cursor-pointer"
                    >
                      Tetap di Halaman Ini
                    </button>
                  </>
                )}
              </div>
            </div>
          </div>,
          document.body
        )}
      {activeBizId && isQuickAddProductOpen && (
        <ProductModal
          key={`purchase-new-product-${quickAddProductRowIdx ?? 'row'}`}
          isOpen={isQuickAddProductOpen}
          onClose={() => setIsQuickAddProductOpen(false)}
          onSave={handleQuickAddProductSuccess}
          product={null}
          businessId={activeBizId}
          initialName={quickAddProductQuery}
        />
      )}

      {variantCreatedPrompt &&
        mounted &&
        createPortal(
          <div
            className="fixed inset-0 z-[99999] bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4"
            role="dialog"
            aria-modal="true"
          >
            <div className="bg-white rounded-lg border border-slate-200 shadow-xl max-w-md w-full p-6 space-y-4">
              <div className="flex items-start gap-3">
                <div className="w-9 h-9 rounded-lg bg-blue-50 text-blue-600 flex items-center justify-center text-base shrink-0">
                  🏷️
                </div>
                <div className="space-y-1">
                  <h3 className="text-sm font-semibold text-slate-900">Produk Bervarian Berhasil Dibuat</h3>
                  <p className="text-xs text-slate-600 leading-relaxed">
                    Produk <strong>&ldquo;{variantCreatedPrompt.productName}&rdquo;</strong> berhasil disimpan dengan{' '}
                    <strong>{variantCreatedPrompt.variantCount} varian</strong>. Silakan pilih varian yang diinginkan pada kolom Produk.
                  </p>
                </div>
              </div>
              <div className="flex justify-end">
                <button
                  type="button"
                  onClick={() => setVariantCreatedPrompt(null)}
                  className="px-4 py-2 bg-[#2563eb] hover:bg-[#1d4ed8] text-white font-medium text-[13px] rounded-md cursor-pointer"
                >
                  Mengerti
                </button>
              </div>
            </div>
          </div>,
          document.body
        )}
    </PageLayout>
  )
}
