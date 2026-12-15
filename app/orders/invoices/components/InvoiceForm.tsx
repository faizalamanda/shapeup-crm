"use client"

import { useState, useEffect, useMemo, useCallback, useRef } from 'react'
import { createPortal } from 'react-dom'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { supabase } from '@/lib/supabase'
import { PageLayout } from '@/components/ui/PageLayout'
import { useUserContext } from '@/components/UserContext'
import { isCashBankAccount, resolvePaymentAccountFromCOA } from '@/lib/coa'
import ProductModal, { SavedProductResult } from '@/components/ProductModal'
import { useModalBackHandler } from '@/hooks/useModalBackHandler'
import { QuickAddCustomerForm, NewCustomerFormData, EMPTY_CUSTOMER_FORM } from '@/components/QuickAddCustomerForm'
import { CustomerSelectCombobox } from '@/components/CustomerSelectCombobox'
import { ProductSelectCombobox, ProductComboboxItem } from '@/components/ProductSelectCombobox'
import { useCustomerDirectory, notifyCustomerDirectoryUpdate } from '@/lib/customerDirectoryStore'
import { fetchAllBusinessProducts } from '@/lib/chunkedQueryHelper'
import { WholesaleTier, isDimensionUnit, resolveWholesaleUnitPrice } from '@/lib/pricing/wholesalePricing'
import { BusinessTaxRate, calculateInvoiceTaxes, TaxMode } from '@/lib/taxEngine'
import { getLocalDateString } from '@/lib/timeUtils'
import {
  findCachedInvoiceById,
  getCachedInvoiceLookups,
  getCachedInvoiceProducts,
  setCachedInvoiceDetail,
  setCachedInvoiceLookups,
  setCachedInvoiceProducts,
  upsertInvoiceInCache
} from '../lib/invoiceCache'
import {
  COAAccount,
  formatIDR,
  InvoiceDocStatus,
  InvoiceItem,
  InvoicePayStatus,
  InvoiceRecord,
  PAYMENT_TERMS_OPTIONS,
  STANDARD_INVOICE_CHANNELS,
  STANDARD_INVOICE_COURIERS
} from '../lib/invoiceTypes'

type ProductVariant = {
  id: string
  name: string
  sku: string | null
  price: number
  wholesale_tiers?: WholesaleTier[] | null
  cost_price?: number | null
  stock_quantity?: number | null
}

type Product = {
  id: string
  name: string
  price: number
  sku: string | null
  unit?: string | null
  pricing_type?: string | null
  type?: 'physical' | 'service'
  stock_type?: string | null
  stock_quantity?: number | null
  wholesale_tiers?: WholesaleTier[] | null
  cost_price?: number | null
  product_variants?: ProductVariant[]
}

interface InvoiceFormProps {
  mode: 'create' | 'edit'
  invoiceId?: string
}

function findCaseInsensitiveMatch(value: string, list: string[]): string | undefined {
  const lower = value.trim().toLowerCase()
  if (!lower) return undefined
  return list.find(item => item.toLowerCase() === lower)
}

const inputCls =
  'w-full min-h-[38px] px-3 py-2 border border-slate-200 rounded-md text-[13px] text-slate-800 outline-none focus:ring-2 focus:ring-blue-500/15 focus:border-blue-500 bg-white disabled:bg-slate-50 disabled:text-slate-400 transition-all'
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
      onBlur={() => setFocused(false)}
      onChange={e => {
        const digitsOnly = e.target.value.replace(/[^\d]/g, '')
        setDraft(digitsOnly)
        let parsed = digitsOnly === '' ? 0 : parseInt(digitsOnly, 10)
        if (!Number.isFinite(parsed)) parsed = 0
        if (min !== undefined && parsed < min) parsed = min
        if (max !== undefined && parsed > max) parsed = max
        onChangeValue(parsed)
      }}
      onWheel={e => e.currentTarget.blur()}
    />
  )
}

function addDaysToYmd(ymd: string, days: number): string {
  if (!ymd || !days) return ymd
  const parts = ymd.split('-').map(Number)
  if (parts.length !== 3 || parts.some(isNaN)) return ymd
  const d = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]))
  d.setUTCDate(d.getUTCDate() + days)
  return d.toISOString().slice(0, 10)
}

const emptyItem = (defaultTaxIds: string[] = []): InvoiceItem => ({
  product_id: null,
  variant_id: null,
  cost_price: null,
  name: '',
  sku: '',
  description: '',
  price: 0,
  quantity: 1,
  discount: 0,
  tax_ids: [...defaultTaxIds]
})

export function InvoiceForm({ mode, invoiceId }: InvoiceFormProps) {
  const router = useRouter()
  const { activeBusiness } = useUserContext()
  const businessId = activeBusiness?.id || ''
  const isEdit = mode === 'edit'

  const numberLocale = useMemo(
    () => getNumberLocaleForBusiness((activeBusiness as any)?.country_code, activeBusiness?.timezone),
    [activeBusiness]
  )
  const localToday = useMemo(
    () => getLocalDateString(new Date(), activeBusiness?.timezone || 'Asia/Jakarta'),
    [activeBusiness?.timezone]
  )

  const hasUserEditedRef = useRef(false)
  const taxInitializedForBizRef = useRef<string | null>(null)
  const loadedInvoiceRef = useRef<string | null>(null)

  // Loading & error states
  const [loading, setLoading] = useState<boolean>(isEdit)
  const [submitting, setSubmitting] = useState<boolean>(false)
  const [errorMessage, setErrorMessage] = useState<string>('')

  // Lookups
  const [products, setProducts] = useState<Product[]>([])
  const [paymentAccounts, setPaymentAccounts] = useState<COAAccount[]>([])
  const [availableTaxes, setAvailableTaxes] = useState<BusinessTaxRate[]>([])
  const [serverCustomChannels, setServerCustomChannels] = useState<string[]>([])
  const [serverCustomCouriers, setServerCustomCouriers] = useState<string[]>([])
  const [serverCustomUtmSources, setServerCustomUtmSources] = useState<string[]>([])
  const [serverCustomUtmCampaigns, setServerCustomUtmCampaigns] = useState<string[]>([])

  // Customer directory & selection
  const { customers: directoryCustomers } = useCustomerDirectory({
    businessId: businessId || null,
    includeCustomerId: null
  })
  const [selectedCustomerId, setSelectedCustomerId] = useState<string>('')
  const [selectedCustomerObj, setSelectedCustomerObj] = useState<any>(null)
  const [isNewCustomer, setIsNewCustomer] = useState<boolean>(false)
  const [newCustForm, setNewCustForm] = useState<NewCustomerFormData>(EMPTY_CUSTOMER_FORM)

  // Document fields
  const [invoiceNumber, setInvoiceNumber] = useState<string>('')
  const [invoiceDate, setInvoiceDate] = useState<string>(localToday)
  const [paymentTerms, setPaymentTerms] = useState<string>('due_on_receipt')
  const [dueDate, setDueDate] = useState<string>(localToday)
  const [items, setItems] = useState<InvoiceItem[]>([emptyItem()])
  const [shippingCost, setShippingCost] = useState<number>(0)
  const [otherFees, setOtherFees] = useState<number>(0)
  const [notes, setNotes] = useState<string>('')

  // Tax states
  const [taxMode, setTaxMode] = useState<TaxMode>('exclusive')
  const [defaultRowTaxIds, setDefaultRowTaxIds] = useState<string[]>([])
  const [openTaxPickerRow, setOpenTaxPickerRow] = useState<number | null>(null)
  const [taxHighlightIdx, setTaxHighlightIdx] = useState<number>(0)
  const [taxPickerPos, setTaxPickerPos] = useState<{ top: number; left: number; width: number } | null>(null)
  const taxPickerTriggerRefs = useRef<Record<number, HTMLButtonElement | null>>({})

  // Decoupled Statuses & Payment
  const [invoiceDocStatus, setInvoiceDocStatus] = useState<InvoiceDocStatus>('processing')
  const [paymentSettlementStatus, setPaymentSettlementStatus] = useState<InvoicePayStatus>('unpaid')
  const [inputAmountPaid, setInputAmountPaid] = useState<number>(0)
  const [paymentMethod, setPaymentMethod] = useState<string>('Bank Transfer')
  const [paymentAccountId, setPaymentAccountId] = useState<string>('')
  const [paymentDate, setPaymentDate] = useState<string>(localToday)
  const [isFinancialsLocked, setIsFinancialsLocked] = useState<boolean>(false)

  // Omnichannel Attribution & Shipping
  const [sourcePlatform, setSourcePlatform] = useState<string>('Invoice')
  const [customSourcePlatform, setCustomSourcePlatform] = useState<string>('')
  const [isAddingCustomChannel, setIsAddingCustomChannel] = useState<boolean>(false)
  const [sourceOrderRef, setSourceOrderRef] = useState<string>('')
  const [utmSource, setUtmSource] = useState<string>('')
  const [utmCampaign, setUtmCampaign] = useState<string>('')
  const [courier, setCourier] = useState<string>('')
  const [customCourier, setCustomCourier] = useState<string>('')
  const [isAddingCustomCourier, setIsAddingCustomCourier] = useState<boolean>(false)
  const [trackingNumber, setTrackingNumber] = useState<string>('')

  // Custom Styling
  const [showCustomization, setShowCustomization] = useState<boolean>(false)
  const [customTitle, setCustomTitle] = useState<string>('INVOICE')
  const [customSubtitle, setCustomSubtitle] = useState<string>('')
  const [accentColor, setAccentColor] = useState<string>('slate')
  const [layoutStyle, setLayoutStyle] = useState<string>('modern')
  const [showSku, setShowSku] = useState<boolean>(true)
  const [showDescription, setShowDescription] = useState<boolean>(true)
  const [showNotes, setShowNotes] = useState<boolean>(true)
  const [showAddress, setShowAddress] = useState<boolean>(true)
  const [showShipping, setShowShipping] = useState<boolean>(true)

  // Quick Add Product Modal
  const [isQuickAddModalOpen, setIsQuickAddModalOpen] = useState(false)
  const [quickAddName, setQuickAddName] = useState('')
  const [quickAddRowIndex, setQuickAddRowIndex] = useState<number | null>(null)
  const [variantCreatedPrompt, setVariantCreatedPrompt] = useState<{ productName: string; variantCount: number } | null>(null)
  useModalBackHandler(Boolean(variantCreatedPrompt), () => setVariantCreatedPrompt(null))

  const openTaxPickerAtRow = useCallback((idx: number, initialHighlight = 0) => {
    const btn = taxPickerTriggerRefs.current[idx]
    if (btn && typeof window !== 'undefined') {
      const rect = btn.getBoundingClientRect()
      const menuW = 260
      const estH = 220
      const spaceBelow = window.innerHeight - rect.bottom
      const top = spaceBelow < estH && rect.top > estH ? rect.top - estH - 4 : rect.bottom + 4
      const left = Math.max(8, Math.min(window.innerWidth - menuW - 8, rect.right - menuW))
      setTaxPickerPos({ top, left, width: menuW })
    }
    setTaxHighlightIdx(initialHighlight)
    setOpenTaxPickerRow(idx)
  }, [])

  // Close per-row tax picker on outside click or scroll
  useEffect(() => {
    if (openTaxPickerRow === null) return
    const onDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null
      if (target?.closest('[data-tax-picker-open="true"]') || target?.closest('[data-tax-picker-portal="true"]')) return
      setOpenTaxPickerRow(null)
    }
    const onScrollOrResize = () => {
      const btn = taxPickerTriggerRefs.current[openTaxPickerRow]
      if (!btn) {
        setOpenTaxPickerRow(null)
        return
      }
      const rect = btn.getBoundingClientRect()
      const menuW = 260
      const left = Math.max(8, Math.min(window.innerWidth - menuW - 8, rect.right - menuW))
      setTaxPickerPos({ top: rect.bottom + 4, left, width: menuW })
    }
    document.addEventListener('mousedown', onDown, true)
    window.addEventListener('scroll', onScrollOrResize, true)
    window.addEventListener('resize', onScrollOrResize)
    return () => {
      document.removeEventListener('mousedown', onDown, true)
      window.removeEventListener('scroll', onScrollOrResize, true)
      window.removeEventListener('resize', onScrollOrResize)
    }
  }, [openTaxPickerRow])

  // Sync due date when terms or invoiceDate change
  useEffect(() => {
    if (!invoiceDate || paymentTerms === 'custom') return
    const opt = PAYMENT_TERMS_OPTIONS.find(t => t.id === paymentTerms)
    if (!opt) return
    setDueDate(addDaysToYmd(invoiceDate, opt.days))
  }, [invoiceDate, paymentTerms])

  const applyInvoiceToForm = useCallback((
    inv: InvoiceRecord,
    taxesList: BusinessTaxRate[],
    customChannels: string[] = [],
    customCouriers: string[] = []
  ) => {
    const raw = (inv.raw_source_data || {}) as Record<string, any>
    setInvoiceNumber(inv.order_number || '')
    setInvoiceDate((inv.order_date || localToday).slice(0, 10))
    setPaymentTerms(raw.payment_terms || 'due_on_receipt')
    setDueDate((raw.due_date || inv.order_date || localToday).slice(0, 10))
    setSelectedCustomerId(inv.customer_id || '')
    setSelectedCustomerObj(inv.customers || null)
    setIsNewCustomer(false)

    const fallbackTaxIds: string[] = Array.isArray(raw.invoice_tax_ids) && raw.invoice_tax_ids.length > 0
      ? raw.invoice_tax_ids
      : Array.isArray(raw.tax_lines)
        ? raw.tax_lines.map((l: any) => l?.tax_id).filter(Boolean)
        : []

    const rawItems = Array.isArray(inv.items_json) && inv.items_json.length > 0 ? inv.items_json : [emptyItem()]
    setItems(
      rawItems.map((it: any) => ({
        product_id: it.product_id || null,
        variant_id: it.variant_id || null,
        cost_price: it.cost_price ?? null,
        name: String(it.name || ''),
        sku: String(it.sku || ''),
        description: String(it.description || ''),
        price: Number(it.price || 0),
        quantity: Math.max(1, Number(it.quantity || 1)),
        discount: Math.max(0, Number(it.discount || 0)),
        tax_ids: Array.isArray(it.tax_ids) ? it.tax_ids : fallbackTaxIds,
        is_manual_price: Boolean(it.is_manual_price),
        applied_wholesale_min_qty: it.applied_wholesale_min_qty ?? null
      }))
    )

    setShippingCost(Number(inv.shipping_cost || 0))
    setOtherFees(Number(inv.other_fees || 0))
    setNotes(String(raw.notes || ''))
    setTaxMode(raw.tax_mode === 'inclusive' ? 'inclusive' : 'exclusive')

    // Merge snapshot tax lines so archived taxes remain visible
    const dbIds = new Set(taxesList.map(t => t.id))
    const snapshotTaxes: BusinessTaxRate[] = Array.isArray(raw.tax_lines)
      ? raw.tax_lines
          .filter((l: any) => l?.tax_id && !dbIds.has(l.tax_id))
          .map((l: any) => ({
            id: l.tax_id,
            name: String(l.name || 'Pajak'),
            short_code: String(l.short_code || l.name || 'TAX'),
            rate: Number(l.rate || 0),
            dpp_ratio: l.dpp_ratio ?? 1,
            tax_type: l.tax_type === 'withholding_tax' ? 'withholding_tax' : 'sales_tax',
            is_active: true,
            account_id: l.account_id || null
          }))
      : []
    if (snapshotTaxes.length > 0) {
      setAvailableTaxes([...taxesList, ...snapshotTaxes])
    }

    const docStatus = (inv.status || 'processing') as InvoiceDocStatus
    const payStatus = (inv.payment_status || 'unpaid') as InvoicePayStatus
    setInvoiceDocStatus(docStatus)
    setPaymentSettlementStatus(payStatus)
    setInputAmountPaid(Number(inv.amount_paid || 0))
    setPaymentMethod(inv.payment_method || 'Bank Transfer')
    setPaymentAccountId(inv.payment_method_account_id || '')
    setIsFinancialsLocked(docStatus === 'completed' && payStatus === 'paid')

    const srcOrder = raw.source_order || {}
    const channel = String(srcOrder.channel || inv.source_platform || 'Invoice').trim() || 'Invoice'
    const matchedChannel =
      findCaseInsensitiveMatch(channel, STANDARD_INVOICE_CHANNELS) ||
      findCaseInsensitiveMatch(channel, customChannels)
    if (matchedChannel) {
      setSourcePlatform(matchedChannel)
      setCustomSourcePlatform('')
    } else {
      setSourcePlatform('Lainnya')
      setCustomSourcePlatform(channel)
    }
    setSourceOrderRef(srcOrder.reference_no || '')
    setUtmSource(srcOrder.utm_source || '')
    setUtmCampaign(srcOrder.utm_campaign || '')

    const metaArr = Array.isArray(raw.meta_data) ? raw.meta_data : []
    const kurirVal = String(
      metaArr.find((m: any) => m?.key === 'shapeup_kurir_awb')?.value ||
      metaArr.find((m: any) => m?.key === '_kurir_awb')?.value ||
      ''
    ).trim()
    const resiVal = metaArr.find((m: any) => m?.key === 'shapeup_resi_awb')?.value || ''
    if (!kurirVal) {
      setCourier('')
      setCustomCourier('')
    } else {
      const matchedCourier =
        findCaseInsensitiveMatch(kurirVal, STANDARD_INVOICE_COURIERS) ||
        findCaseInsensitiveMatch(kurirVal, customCouriers)
      if (matchedCourier) {
        setCourier(matchedCourier)
        setCustomCourier('')
      } else {
        setCourier('Lainnya')
        setCustomCourier(kurirVal)
      }
    }
    setTrackingNumber(resiVal)

    setCustomTitle(raw.custom_title || 'INVOICE')
    setCustomSubtitle(raw.custom_subtitle || '')
    setAccentColor(raw.accent_color || 'slate')
    setLayoutStyle(raw.layout_style || 'modern')
    setShowSku(raw.show_sku !== false)
    setShowDescription(raw.show_description !== false)
    setShowNotes(raw.show_notes !== false)
    setShowAddress(raw.show_address !== false)
    setShowShipping(raw.show_shipping !== false)
  }, [localToday])

  // 0ms Instant Cache Hydration + Background SWR
  useEffect(() => {
    if (!businessId) return

    const cachedLookups = getCachedInvoiceLookups(businessId)
    if (cachedLookups) {
      setPaymentAccounts(cachedLookups.paymentAccounts)
      setAvailableTaxes(cachedLookups.businessTaxes)
      setServerCustomChannels(cachedLookups.customOptions.custom_channels || [])
      setServerCustomCouriers(cachedLookups.customOptions.custom_couriers || [])
      setServerCustomUtmSources(cachedLookups.customOptions.custom_utm_sources || [])
      setServerCustomUtmCampaigns(cachedLookups.customOptions.custom_utm_campaigns || [])

      if (!isEdit && taxInitializedForBizRef.current !== businessId) {
        taxInitializedForBizRef.current = businessId
        const defTax = cachedLookups.businessTaxes.find(
          t => t.is_active !== false && t.applies_to !== 'purchase' && t.tax_type === 'sales_tax' && t.is_default
        )
        if (defTax) {
          setDefaultRowTaxIds([defTax.id])
          setTaxMode(cachedLookups.defaultTaxInclusive || defTax.is_inclusive_default ? 'inclusive' : 'exclusive')
          setItems(prev => (prev.length === 1 && !prev[0].name ? [emptyItem([defTax.id])] : prev))
        } else {
          setTaxMode(cachedLookups.defaultTaxInclusive ? 'inclusive' : 'exclusive')
        }
      }
    }

    const cachedProds = getCachedInvoiceProducts<Product>(businessId)
    if (cachedProds && cachedProds.length > 0) {
      setProducts(cachedProds)
    }

    if (isEdit && invoiceId && loadedInvoiceRef.current !== invoiceId) {
      const cachedInv = findCachedInvoiceById(businessId, invoiceId)
      if (cachedInv && Array.isArray(cachedInv.items_json)) {
        applyInvoiceToForm(
          cachedInv,
          cachedLookups?.businessTaxes || [],
          cachedLookups?.customOptions?.custom_channels || [],
          cachedLookups?.customOptions?.custom_couriers || []
        )
        setLoading(false)
      }
    }

    let cancelled = false
    const revalidate = async () => {
      try {
        const lookupPromise = isEdit && invoiceId
          ? fetch(`/api/orders/invoices/${invoiceId}?slim=1&business_id=${encodeURIComponent(businessId)}`).then(r => r.json())
          : fetch(`/api/orders/invoices?only_accounts=true&business_id=${encodeURIComponent(businessId)}`).then(r => r.json())

        const [lookupJson, prodData] = await Promise.all([
          lookupPromise,
          fetchAllBusinessProducts<Product>(supabase, businessId)
        ])

        if (cancelled) return

        if (Array.isArray(prodData)) {
          setProducts(prodData)
          setCachedInvoiceProducts(businessId, prodData)
        }

        if (lookupJson?.success) {
          const accs: COAAccount[] = Array.isArray(lookupJson.payment_accounts) ? lookupJson.payment_accounts : []
          const taxes: BusinessTaxRate[] = Array.isArray(lookupJson.business_taxes) ? lookupJson.business_taxes : []
          const customOpts = lookupJson.custom_options || {
            custom_channels: [],
            custom_couriers: [],
            custom_utm_sources: [],
            custom_utm_campaigns: []
          }
          const defInclusive = Boolean(lookupJson.default_tax_inclusive)

          setPaymentAccounts(accs)
          setAvailableTaxes(taxes)
          setServerCustomChannels(customOpts.custom_channels || [])
          setServerCustomCouriers(customOpts.custom_couriers || [])
          setServerCustomUtmSources(customOpts.custom_utm_sources || [])
          setServerCustomUtmCampaigns(customOpts.custom_utm_campaigns || [])

          setCachedInvoiceLookups(businessId, {
            paymentAccounts: accs,
            customOptions: customOpts,
            businessTaxes: taxes,
            defaultTaxInclusive: defInclusive,
            isPkp: Boolean(lookupJson.is_pkp)
          })

          if (accs.length > 0) {
            const firstCash = accs.find(a => isCashBankAccount(a)) || accs[0]
            if (firstCash) {
              setPaymentAccountId(prev => prev || firstCash.id)
              setPaymentMethod(prev => (prev && prev !== 'Bank Transfer' ? prev : firstCash.name))
            }
          }

          if (!isEdit && taxInitializedForBizRef.current !== businessId && !hasUserEditedRef.current) {
            taxInitializedForBizRef.current = businessId
            const defTax = taxes.find(
              t => t.is_active !== false && t.applies_to !== 'purchase' && t.tax_type === 'sales_tax' && t.is_default
            )
            if (defTax) {
              setDefaultRowTaxIds([defTax.id])
              setTaxMode(defInclusive || defTax.is_inclusive_default ? 'inclusive' : 'exclusive')
              setItems(prev => (prev.length === 1 && !prev[0].name ? [emptyItem([defTax.id])] : prev))
            } else {
              setTaxMode(defInclusive ? 'inclusive' : 'exclusive')
            }
          }

          if (isEdit && invoiceId && lookupJson.invoice) {
            setCachedInvoiceDetail(businessId, lookupJson.invoice)
            loadedInvoiceRef.current = invoiceId
            if (!hasUserEditedRef.current) {
              applyInvoiceToForm(
                lookupJson.invoice,
                taxes,
                customOpts.custom_channels || [],
                customOpts.custom_couriers || []
              )
            }
          }
        } else if (isEdit && lookupJson?.error) {
          setErrorMessage(lookupJson.error)
        }
      } catch (err: any) {
        if (!cancelled && isEdit) {
          setErrorMessage(err?.message || 'Gagal memuat data invoice')
        }
      } finally {
        if (!cancelled) setLoading(false)
      }
    }

    revalidate()
    return () => {
      cancelled = true
    }
  }, [businessId, isEdit, invoiceId, applyInvoiceToForm])

  // Flatten products + variants for Zoho/Xero ProductSelectCombobox
  const comboboxProducts = useMemo<ProductComboboxItem[]>(() => {
    const flat: ProductComboboxItem[] = []
    for (const p of products) {
      if (Array.isArray(p.product_variants) && p.product_variants.length > 0) {
        for (const v of p.product_variants) {
          flat.push({
            id: p.id,
            variant_id: v.id,
            name: `${p.name} - ${v.name}`,
            sku: v.sku || p.sku || null,
            price: Number(v.price ?? p.price ?? 0),
            cost_price: Number(v.cost_price ?? p.cost_price ?? 0),
            stock_quantity: v.stock_quantity ?? p.stock_quantity ?? null
          })
        }
      } else {
        flat.push({
          id: p.id,
          variant_id: null,
          name: p.name,
          sku: p.sku || null,
          price: Number(p.price || 0),
          cost_price: Number(p.cost_price || 0),
          stock_quantity: p.stock_quantity ?? null
        })
      }
    }
    return flat
  }, [products])

  const salesTaxOptions = useMemo(
    () => availableTaxes.filter(t => t.is_active !== false && t.applies_to !== 'purchase'),
    [availableTaxes]
  )

  const resolveItemPrice = useCallback((productId: string | null | undefined, variantId: string | null | undefined, qty: number) => {
    if (!productId) return null
    const prod = products.find(p => p.id === productId)
    if (!prod) return null
    const variant = variantId ? prod.product_variants?.find(v => v.id === variantId) : undefined
    const basePrice = variant ? Number(variant.price || prod.price || 0) : Number(prod.price || 0)
    const isDim = isDimensionUnit(prod.unit) || prod.pricing_type === 'area'
    return resolveWholesaleUnitPrice({
      basePrice,
      wholesaleTiers: variant ? variant.wholesale_tiers : prod.wholesale_tiers,
      qty,
      isDimensionProduct: isDim
    })
  }, [products])

  const updateItem = (idx: number, patch: Partial<InvoiceItem>) => {
    setItems(prev => {
      const next = prev.map((it, i) => {
        if (i !== idx) return it
        const merged = { ...it, ...patch }
        if (patch.quantity !== undefined && !merged.is_manual_price && merged.product_id) {
          const res = resolveItemPrice(merged.product_id, merged.variant_id, Math.max(1, Number(patch.quantity) || 1))
          if (res) {
            merged.price = res.unitPrice
            merged.applied_wholesale_min_qty = res.appliedTier?.min_qty ?? null
          }
        }
        return merged
      })
      // Auto-append empty row when last row has product/name
      if (idx === next.length - 1 && (patch.product_id || (patch.name && patch.name.trim()))) {
        next.push(emptyItem(defaultRowTaxIds))
      }
      return next
    })
  }

  const selectProduct = (idx: number, prod: ProductComboboxItem | null) => {
    if (!prod) {
      updateItem(idx, {
        product_id: null,
        variant_id: null,
        cost_price: null,
        name: '',
        sku: '',
        price: 0,
        is_manual_price: false,
        applied_wholesale_min_qty: null
      })
      return
    }
    const curQty = Math.max(1, Number(items[idx]?.quantity || 1))
    const priceRes = resolveItemPrice(prod.id, prod.variant_id, curQty)
    updateItem(idx, {
      product_id: prod.id,
      variant_id: prod.variant_id || null,
      cost_price: prod.cost_price ?? null,
      name: prod.name,
      sku: prod.sku || '',
      price: priceRes ? priceRes.unitPrice : Number(prod.price || 0),
      is_manual_price: false,
      applied_wholesale_min_qty: priceRes?.appliedTier?.min_qty ?? null
    })
  }

  const removeItem = (idx: number) => {
    setItems(prev => {
      if (prev.length === 1) return [emptyItem(defaultRowTaxIds)]
      return prev.filter((_, i) => i !== idx)
    })
  }

  const toggleItemTax = (idx: number, taxId: string) => {
    setItems(prev =>
      prev.map((it, i) => {
        if (i !== idx) return it
        const cur = Array.isArray(it.tax_ids) ? it.tax_ids : []
        const exists = cur.includes(taxId)
        return { ...it, tax_ids: exists ? cur.filter(id => id !== taxId) : [...cur, taxId] }
      })
    )
  }

  const handleQuickProductSaved = (saved?: SavedProductResult) => {
    if (!saved) return
    const savedVariants = Array.isArray(saved.product_variants) ? saved.product_variants : []
    const normalized: Product = {
      id: saved.id,
      name: saved.name,
      sku: saved.sku || null,
      price: Number(saved.price || 0),
      cost_price: Number(saved.cost_price || 0),
      unit: saved.unit || null,
      pricing_type: saved.pricing_type || null,
      wholesale_tiers: saved.wholesale_tiers || null,
      product_variants: savedVariants.map(v => ({
        id: v.id,
        name: v.name,
        sku: v.sku || null,
        price: Number(v.price ?? saved.price ?? 0),
        cost_price: v.cost_price ?? saved.cost_price ?? null,
        stock_quantity: v.stock_quantity ?? null,
        wholesale_tiers: v.wholesale_tiers || null
      }))
    }
    setProducts(prev => {
      const next = [...prev.filter(p => p.id !== normalized.id), normalized].sort((a, b) => a.name.localeCompare(b.name))
      if (businessId) setCachedInvoiceProducts(businessId, next)
      return next
    })
    if (savedVariants.length > 0) {
      setVariantCreatedPrompt({ productName: normalized.name, variantCount: savedVariants.length })
      return
    }
    if (quickAddRowIndex !== null) {
      selectProduct(quickAddRowIndex, {
        id: normalized.id,
        variant_id: null,
        name: normalized.name,
        sku: normalized.sku,
        price: normalized.price,
        cost_price: normalized.cost_price ?? null
      })
    }
  }

  const validItems = useMemo(
    () => items.filter(it => it.name.trim() !== '' || it.product_id),
    [items]
  )

  const taxCalc = useMemo(
    () =>
      calculateInvoiceTaxes({
        items: validItems,
        availableTaxes,
        taxMode,
        shippingCost,
        otherFees
      }),
    [validItems, availableTaxes, taxMode, shippingCost, otherFees]
  )

  const customRatioLine = useMemo(
    () => taxCalc.taxLines.find(l => typeof l.dpp_ratio === 'number' && l.dpp_ratio > 0 && l.dpp_ratio < 0.9999),
    [taxCalc.taxLines]
  )
  const showDppRow = (taxCalc.isInclusive && taxCalc.salesTaxTotal > 0) || Boolean(customRatioLine)
  const primaryDpp = customRatioLine ? customRatioLine.taxable_amount : taxCalc.netRevenueSubtotal
  const dppLabelSuffix = customRatioLine
    ? Math.abs((customRatioLine.dpp_ratio ?? 1) - 11 / 12) < 0.001
      ? ' (11/12)'
      : ` (${Math.round((customRatioLine.dpp_ratio ?? 1) * 1000) / 10}%)`
    : ''

  const commitCustomOption = useCallback((
    rawValue: string,
    standardList: string[],
    existingCustomList: string[],
    setCustomList: React.Dispatch<React.SetStateAction<string[]>>,
    setSelectedValue: React.Dispatch<React.SetStateAction<string>>,
    cacheKey: 'custom_channels' | 'custom_couriers'
  ): boolean => {
    const trimmed = rawValue.trim()
    if (!trimmed) return false

    const matched =
      findCaseInsensitiveMatch(trimmed, standardList) ||
      findCaseInsensitiveMatch(trimmed, existingCustomList)
    if (matched) {
      setSelectedValue(matched)
      return true
    }

    const updated = [...existingCustomList, trimmed].sort((a, b) => a.localeCompare(b, 'id'))
    setCustomList(updated)
    setSelectedValue(trimmed)

    if (businessId) {
      const cached = getCachedInvoiceLookups(businessId)
      if (cached) {
        setCachedInvoiceLookups(businessId, {
          ...cached,
          customOptions: {
            ...cached.customOptions,
            [cacheKey]: updated
          }
        })
      }
      if (typeof window !== 'undefined') {
        try {
          const lsKey = `su_invoice_custom_opts_${businessId}`
          const existingLs = JSON.parse(localStorage.getItem(lsKey) || '{}')
          localStorage.setItem(lsKey, JSON.stringify({ ...existingLs, [cacheKey]: updated }))
        } catch {
          /* ignore */
        }
      }
    }
    return true
  }, [businessId])

  const handleConfirmCustomChannel = useCallback(() => {
    if (commitCustomOption(
      customSourcePlatform,
      STANDARD_INVOICE_CHANNELS,
      serverCustomChannels,
      setServerCustomChannels,
      setSourcePlatform,
      'custom_channels'
    )) {
      setCustomSourcePlatform('')
      setIsAddingCustomChannel(false)
    }
  }, [commitCustomOption, customSourcePlatform, serverCustomChannels])

  const handleConfirmCustomCourier = useCallback(() => {
    if (commitCustomOption(
      customCourier,
      STANDARD_INVOICE_COURIERS,
      serverCustomCouriers,
      setServerCustomCouriers,
      setCourier,
      'custom_couriers'
    )) {
      setCustomCourier('')
      setIsAddingCustomCourier(false)
    }
  }, [commitCustomOption, customCourier, serverCustomCouriers])

  const handleSubmit = async (e?: React.FormEvent, overrideStatus?: InvoiceDocStatus) => {
    e?.preventDefault()
    if (submitting) return
    setErrorMessage('')

    if (isNewCustomer && !newCustForm.name.trim()) {
      setErrorMessage('Nama customer baru wajib diisi.')
      return
    }
    if (!isNewCustomer && !selectedCustomerId) {
      setErrorMessage('Pilih customer terlebih dahulu.')
      return
    }
    if (validItems.length === 0) {
      setErrorMessage('Tambahkan minimal 1 item produk atau jasa.')
      return
    }

    const finalDocStatus = overrideStatus || invoiceDocStatus
    const finalPayStatus = paymentSettlementStatus
    let finalAmountPaid = 0
    if (finalPayStatus === 'paid') {
      finalAmountPaid = taxCalc.grandTotal
    } else if (finalPayStatus === 'partial') {
      finalAmountPaid = Math.min(taxCalc.grandTotal, Math.max(0, Number(inputAmountPaid) || 0))
      if (finalAmountPaid <= 0) {
        setErrorMessage('Nominal pembayaran sebagian (DP) harus lebih besar dari Rp 0.')
        return
      }
    }

    const resolvedChannel = sourcePlatform === 'Lainnya' ? (customSourcePlatform.trim() || 'Invoice') : sourcePlatform
    const resolvedCourier = courier === 'Lainnya' ? customCourier.trim() : courier

    const allTaxIds = Array.from(new Set(validItems.flatMap(it => it.tax_ids || []).filter(Boolean)))

    const payload: Record<string, any> = {
      customer_id: isNewCustomer ? null : selectedCustomerId,
      customer_name: isNewCustomer ? newCustForm.name.trim() : null,
      customer_phone: isNewCustomer ? (newCustForm.phone || null) : null,
      customer_email: isNewCustomer ? (newCustForm.email || null) : null,
      customer_tax_id: isNewCustomer ? (newCustForm.tax_id?.trim() || null) : null,
      customer_address: isNewCustomer ? newCustForm.address : null,
      marketplace_profiles: isNewCustomer ? (newCustForm.marketplace_profiles || null) : null,
      order_number: invoiceNumber.trim() || null,
      order_date: invoiceDate,
      due_date: dueDate,
      payment_terms: paymentTerms,
      items: validItems,
      discount_amount: taxCalc.discountTotal,
      shipping_cost: Number(shippingCost) || 0,
      other_fees: Number(otherFees) || 0,
      tax_mode: taxMode,
      invoice_tax_ids: allTaxIds,
      grand_total: taxCalc.grandTotal,
      status: finalDocStatus,
      payment_status: finalPayStatus,
      amount_paid: finalAmountPaid,
      payment_method: finalPayStatus !== 'unpaid' ? paymentMethod : null,
      payment_method_account_id: finalPayStatus !== 'unpaid' ? (paymentAccountId || null) : null,
      payment_date: finalPayStatus !== 'unpaid' ? paymentDate : null,
      source_platform: resolvedChannel,
      source_order_ref: sourceOrderRef.trim() || null,
      utm_source: utmSource.trim() || null,
      utm_campaign: utmCampaign.trim() || null,
      notes,
      custom_title: customTitle,
      custom_subtitle: customSubtitle,
      accent_color: accentColor,
      layout_style: layoutStyle,
      show_sku: showSku,
      show_description: showDescription,
      show_notes: showNotes,
      show_address: showAddress,
      show_shipping: showShipping,
      courier: resolvedCourier,
      tracking_number: trackingNumber
    }

    setSubmitting(true)
    try {
      const url = isEdit && invoiceId ? `/api/orders/invoices/${invoiceId}` : '/api/orders/invoices'
      const method = isEdit ? 'PUT' : 'POST'
      const res = await fetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) {
        throw new Error(json?.error || 'Gagal menyimpan faktur invoice.')
      }

      const savedOrder = json.order || json.invoice
      if (businessId && savedOrder?.id) {
        upsertInvoiceInCache(businessId, savedOrder)
      }
      if (isNewCustomer && businessId) {
        notifyCustomerDirectoryUpdate(businessId)
      }

      const targetId = savedOrder?.id || invoiceId
      router.push(targetId ? `/orders/invoices?selected=${encodeURIComponent(targetId)}` : '/orders/invoices')
    } catch (err: any) {
      setErrorMessage(err?.message || 'Terjadi kesalahan saat menyimpan faktur.')
    } finally {
      setSubmitting(false)
    }
  }

  // Customer marketplace quick channel helper
  const customerMarketplaceChannel = useMemo(() => {
    const mk = selectedCustomerObj?.metadata?.marketplace_profiles
    if (!mk) return null
    if (mk.shopee) return 'Shopee'
    if (mk.tokopedia) return 'Tokopedia'
    if (mk.tiktok) return 'TikTok'
    if (mk.other_platform) return String(mk.other_platform).trim()
    return null
  }, [selectedCustomerObj])

  return (
    <PageLayout
      title={isEdit ? `Edit Faktur ${invoiceNumber || ''}` : 'Buat Faktur Invoice Baru'}
    >
      <div className="mb-3">
        <Link
          href={isEdit && invoiceId ? `/orders/invoices?selected=${encodeURIComponent(invoiceId)}` : '/orders/invoices'}
          className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-500 hover:text-slate-800 transition-colors"
        >
          <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="m15 18-6-6 6-6" />
          </svg>
          Kembali
        </Link>
      </div>
      <form
        onSubmit={e => handleSubmit(e)}
        onChangeCapture={() => { hasUserEditedRef.current = true }}
        className="space-y-5 pb-16"
      >
        {errorMessage && (
          <div className="p-3.5 rounded-lg bg-rose-50 border border-rose-200 text-rose-700 text-[13px] font-medium flex items-center justify-between gap-3">
            <span>{errorMessage}</span>
            <button type="button" onClick={() => setErrorMessage('')} className="text-rose-500 hover:text-rose-700 text-xs font-semibold cursor-pointer">
              Tutup
            </button>
          </div>
        )}

        {isFinancialsLocked && (
          <div className="p-3.5 rounded-lg bg-amber-50 border border-amber-200 text-amber-800 text-[13px]">
            Faktur ini sudah berstatus <strong>Selesai & Lunas</strong>. Item, harga, dan customer dikunci; Anda tetap dapat memperbarui catatan, kurir, resi, atau tampilan dokumen.
          </div>
        )}

        {/* Card 1: Header Info & Customer */}
        <div className="bg-white rounded-lg border border-slate-200 shadow-xs p-5 space-y-5">
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
            <div className="lg:col-span-6 space-y-3">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold uppercase tracking-wider text-slate-500">Pelanggan</span>
                {!isFinancialsLocked && (
                  <button
                    type="button"
                    onClick={() => setIsNewCustomer(prev => !prev)}
                    className="text-xs font-semibold text-blue-600 hover:text-blue-700 cursor-pointer"
                  >
                    {isNewCustomer ? 'Pilih Customer Terdaftar' : '+ Customer Baru'}
                  </button>
                )}
              </div>

              {isNewCustomer ? (
                <QuickAddCustomerForm
                  value={newCustForm}
                  onChange={setNewCustForm}
                />
              ) : (
                <CustomerSelectCombobox
                  customers={directoryCustomers}
                  businessId={businessId}
                  selectedCustomerId={selectedCustomerId}
                  disabled={isFinancialsLocked || loading}
                  label=""
                  onSelectCustomer={id => setSelectedCustomerId(id)}
                  onSelectCustomerObject={obj => setSelectedCustomerObj(obj)}
                  onAddNewCustomer={q => {
                    setIsNewCustomer(true)
                    setNewCustForm({ ...EMPTY_CUSTOMER_FORM, name: q || '' })
                  }}
                />
              )}
            </div>

            <div className="lg:col-span-6 grid grid-cols-1 sm:grid-cols-2 gap-3.5">
              <div>
                <label className={labelCls}>Nomor Faktur</label>
                <input
                  type="text"
                  disabled={isFinancialsLocked}
                  placeholder="Otomatis (INV-...)"
                  value={invoiceNumber}
                  onChange={e => setInvoiceNumber(e.target.value)}
                  className={inputCls}
                />
              </div>
              <div>
                <label className={labelCls}>Tanggal Terbit</label>
                <input
                  type="date"
                  disabled={isFinancialsLocked}
                  value={invoiceDate}
                  onChange={e => setInvoiceDate(e.target.value)}
                  className={inputCls}
                />
              </div>
              <div>
                <label className={labelCls}>Termin Pembayaran</label>
                <select
                  disabled={isFinancialsLocked}
                  value={paymentTerms}
                  onChange={e => setPaymentTerms(e.target.value)}
                  className={inputCls}
                >
                  {PAYMENT_TERMS_OPTIONS.map(t => (
                    <option key={t.id} value={t.id}>{t.label}</option>
                  ))}
                </select>
              </div>
              <div>
                <label className={labelCls}>Jatuh Tempo</label>
                <input
                  type="date"
                  disabled={isFinancialsLocked}
                  value={dueDate}
                  onChange={e => {
                    setDueDate(e.target.value)
                    setPaymentTerms('custom')
                  }}
                  className={inputCls}
                />
              </div>
            </div>
          </div>
        </div>

        {/* Card 2: Rincian Barang & Jasa (Zoho/Xero Clean Table) */}
        <div className="bg-white rounded-lg border border-slate-200 shadow-xs">
          <div className="px-5 py-3 border-b border-slate-200 bg-[#f8fafc] rounded-t-lg flex flex-wrap justify-between items-center gap-3">
            <div className="flex items-center gap-3">
              <h3 className="text-xs font-semibold text-slate-700">Rincian Item Faktur</h3>
              <span className="text-[11px] text-slate-400 hidden sm:inline">Baris baru ditambahkan otomatis</span>
            </div>

            {/* Tax Mode Switch */}
            <div className="inline-flex rounded-md border border-slate-200 bg-white p-0.5 text-[11px] font-medium">
              <button
                type="button"
                disabled={isFinancialsLocked}
                onClick={() => setTaxMode('exclusive')}
                className={`px-2.5 py-1 rounded transition cursor-pointer ${
                  taxMode === 'exclusive' ? 'bg-slate-800 text-white' : 'text-slate-600 hover:bg-slate-50'
                }`}
              >
                Harga Belum Termasuk Pajak
              </button>
              <button
                type="button"
                disabled={isFinancialsLocked}
                onClick={() => setTaxMode('inclusive')}
                className={`px-2.5 py-1 rounded transition cursor-pointer ${
                  taxMode === 'inclusive' ? 'bg-slate-800 text-white' : 'text-slate-600 hover:bg-slate-50'
                }`}
              >
                Harga Sudah Termasuk Pajak
              </button>
            </div>
          </div>

          {/* Mobile / Tablet Cards (< lg) */}
          <div className="lg:hidden divide-y divide-slate-200">
            {items.map((item, idx) => {
              const grossLine = Math.round(item.price * item.quantity)
              const discLine = Math.round((item.discount || 0) * item.quantity)
              const netLine = Math.max(0, grossLine - discLine)
              const rowTaxIds = Array.isArray(item.tax_ids) ? item.tax_ids : []
              const rowTaxLabels = rowTaxIds
                .map(id => availableTaxes.find(t => t.id === id))
                .filter((t): t is BusinessTaxRate => Boolean(t))

              return (
                <div key={idx} className="p-4 space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-slate-400 tabular-nums">#{idx + 1}</span>
                    <button
                      type="button"
                      disabled={isFinancialsLocked || items.length === 1}
                      onClick={() => removeItem(idx)}
                      className="text-xs font-medium text-rose-600 hover:text-rose-700 disabled:opacity-30 cursor-pointer"
                    >
                      Hapus
                    </button>
                  </div>

                  <div>
                    <label className={labelCls}>Produk / Jasa</label>
                    <ProductSelectCombobox
                      products={comboboxProducts}
                      selectedProductId={item.product_id || null}
                      selectedVariantId={item.variant_id || null}
                      selectedProductName={item.name}
                      disabled={isFinancialsLocked}
                      placeholder="Ketik nama / SKU produk..."
                      onSelectProduct={p => selectProduct(idx, p)}
                      onClearProduct={() => selectProduct(idx, null)}
                      onAddNewProduct={isFinancialsLocked ? undefined : q => {
                        setQuickAddRowIndex(idx)
                        setQuickAddName(q || '')
                        setIsQuickAddModalOpen(true)
                      }}
                    />
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className={labelCls}>Qty</label>
                      <FormattedNumberInput
                        min={1}
                        disabled={isFinancialsLocked}
                        locale={numberLocale}
                        className={inputCls + ' text-right tabular-nums'}
                        value={item.quantity}
                        onChangeValue={val => updateItem(idx, { quantity: Math.max(1, val) })}
                      />
                    </div>
                    <div>
                      <label className={labelCls}>Harga Satuan</label>
                      <FormattedNumberInput
                        min={0}
                        disabled={isFinancialsLocked}
                        locale={numberLocale}
                        className={inputCls + ' text-right tabular-nums'}
                        value={item.price}
                        onChangeValue={val => updateItem(idx, { price: val, is_manual_price: true })}
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-2 gap-3">
                    <div>
                      <label className={labelCls}>Diskon / Unit</label>
                      <FormattedNumberInput
                        min={0}
                        disabled={isFinancialsLocked}
                        locale={numberLocale}
                        className={inputCls + ' text-right tabular-nums'}
                        value={item.discount || 0}
                        onChangeValue={val => updateItem(idx, { discount: val })}
                      />
                    </div>
                    <div>
                      <label className={labelCls}>Pajak</label>
                      <button
                        ref={el => { taxPickerTriggerRefs.current[idx] = el }}
                        type="button"
                        disabled={isFinancialsLocked}
                        onClick={() => {
                          if (openTaxPickerRow === idx) setOpenTaxPickerRow(null)
                          else openTaxPickerAtRow(idx, 0)
                        }}
                        className={`${inputCls} text-left flex items-center justify-between cursor-pointer`}
                      >
                        <span className="truncate text-xs">
                          {rowTaxLabels.length === 0 ? 'Tanpa Pajak' : rowTaxLabels.map(t => t.short_code || t.name).join(', ')}
                        </span>
                      </button>
                    </div>
                  </div>

                  <div className="flex justify-between items-center pt-2 border-t border-slate-100 text-xs">
                    <span className="text-slate-500">Jumlah Bersih</span>
                    <span className="font-semibold text-slate-800 tabular-nums">{formatIDR(netLine)}</span>
                  </div>
                </div>
              )
            })}
          </div>

          {/* Desktop Table (>= lg) */}
          <div className="hidden lg:block overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 bg-slate-50/70 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                  <th className="py-2.5 pl-5 pr-2 w-8">#</th>
                  <th className="py-2.5 px-2 min-w-[260px]">Produk / Jasa & Deskripsi</th>
                  <th className="py-2.5 px-2 w-24 text-right">Qty</th>
                  <th className="py-2.5 px-2 w-36 text-right">Harga Satuan</th>
                  <th className="py-2.5 px-2 w-32 text-right">Diskon / Unit</th>
                  <th className="py-2.5 px-2 w-40">Pajak</th>
                  <th className="py-2.5 px-3 w-36 text-right">Jumlah</th>
                  <th className="py-2.5 pr-4 pl-1 w-10"></th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {items.map((item, idx) => {
                  const grossLine = Math.round(item.price * item.quantity)
                  const discLine = Math.round((item.discount || 0) * item.quantity)
                  const netLine = Math.max(0, grossLine - discLine)
                  const rowTaxIds = Array.isArray(item.tax_ids) ? item.tax_ids : []
                  const rowTaxLabels = rowTaxIds
                    .map(id => availableTaxes.find(t => t.id === id))
                    .filter((t): t is BusinessTaxRate => Boolean(t))

                  return (
                    <tr key={idx} className="align-top hover:bg-slate-50/40">
                      <td className="py-3 pl-5 pr-2 text-xs text-slate-400 tabular-nums pt-4">{idx + 1}</td>
                      <td className="py-2.5 px-2 space-y-1.5">
                        <ProductSelectCombobox
                          products={comboboxProducts}
                          selectedProductId={item.product_id || null}
                          selectedVariantId={item.variant_id || null}
                          selectedProductName={item.name}
                          disabled={isFinancialsLocked}
                          placeholder="Ketik nama / SKU produk..."
                          onSelectProduct={p => selectProduct(idx, p)}
                          onClearProduct={() => selectProduct(idx, null)}
                          onAddNewProduct={isFinancialsLocked ? undefined : q => {
                            setQuickAddRowIndex(idx)
                            setQuickAddName(q || '')
                            setIsQuickAddModalOpen(true)
                          }}
                        />
                        <input
                          type="text"
                          disabled={isFinancialsLocked}
                          placeholder="Deskripsi tambahan (opsional)"
                          value={item.description || ''}
                          onChange={e => updateItem(idx, { description: e.target.value })}
                          className="w-full px-2.5 py-1 text-xs border border-slate-100 rounded text-slate-600 focus:border-blue-400 outline-none bg-slate-50/50"
                        />
                        {item.applied_wholesale_min_qty && (
                          <span className="inline-block text-[10px] font-medium px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 border border-emerald-200">
                            Harga Grosir (min {item.applied_wholesale_min_qty})
                          </span>
                        )}
                      </td>
                      <td className="py-2.5 px-2">
                        <FormattedNumberInput
                          min={1}
                          disabled={isFinancialsLocked}
                          locale={numberLocale}
                          className={inputCls + ' text-right tabular-nums'}
                          value={item.quantity}
                          onChangeValue={val => updateItem(idx, { quantity: Math.max(1, val) })}
                        />
                      </td>
                      <td className="py-2.5 px-2">
                        <FormattedNumberInput
                          min={0}
                          disabled={isFinancialsLocked}
                          locale={numberLocale}
                          className={inputCls + ' text-right tabular-nums'}
                          value={item.price}
                          onChangeValue={val => updateItem(idx, { price: val, is_manual_price: true })}
                        />
                      </td>
                      <td className="py-2.5 px-2">
                        <FormattedNumberInput
                          min={0}
                          disabled={isFinancialsLocked}
                          locale={numberLocale}
                          className={inputCls + ' text-right tabular-nums'}
                          value={item.discount || 0}
                          onChangeValue={val => updateItem(idx, { discount: val })}
                        />
                      </td>
                      <td className="py-2.5 px-2">
                        <div className="relative" data-tax-picker-open={openTaxPickerRow === idx ? 'true' : undefined}>
                          <div className="relative flex items-center">
                            <button
                              ref={el => { taxPickerTriggerRefs.current[idx] = el }}
                              type="button"
                              disabled={isFinancialsLocked}
                              onClick={() => {
                                if (openTaxPickerRow === idx) setOpenTaxPickerRow(null)
                                else openTaxPickerAtRow(idx, 0)
                              }}
                              onKeyDown={e => {
                                if (isFinancialsLocked) return
                                if (e.key === 'ArrowDown') {
                                  e.preventDefault()
                                  if (openTaxPickerRow !== idx) {
                                    openTaxPickerAtRow(idx, 0)
                                  } else if (salesTaxOptions.length > 0) {
                                    setTaxHighlightIdx(p => (p + 1) % salesTaxOptions.length)
                                  }
                                } else if (e.key === 'ArrowUp') {
                                  e.preventDefault()
                                  if (openTaxPickerRow !== idx) {
                                    openTaxPickerAtRow(idx, Math.max(0, salesTaxOptions.length - 1))
                                  } else if (salesTaxOptions.length > 0) {
                                    setTaxHighlightIdx(p => (p - 1 + salesTaxOptions.length) % salesTaxOptions.length)
                                  }
                                } else if ((e.key === 'Enter' || e.key === ' ') && openTaxPickerRow === idx) {
                                  e.preventDefault()
                                  const t = salesTaxOptions[taxHighlightIdx]
                                  if (t) {
                                    toggleItemTax(idx, t.id)
                                    setOpenTaxPickerRow(null)
                                  }
                                } else if ((e.key === 'Escape' || e.key === 'Tab') && openTaxPickerRow === idx) {
                                  if (e.key === 'Escape') e.preventDefault()
                                  setOpenTaxPickerRow(null)
                                }
                              }}
                              className={`w-full min-h-[38px] px-2.5 py-2 border rounded-md text-left text-[12px] flex items-center justify-between gap-1.5 transition cursor-pointer disabled:opacity-60 ${
                                rowTaxLabels.length > 0 && !isFinancialsLocked ? 'pr-10' : ''
                              } ${
                                rowTaxLabels.length > 0
                                  ? 'border-blue-300 bg-blue-50/50 text-blue-800 font-medium'
                                  : 'border-slate-200 bg-white text-slate-500 hover:bg-slate-50'
                              }`}
                            >
                              <span className="truncate">
                                {rowTaxLabels.length === 0 ? 'Tanpa Pajak' : rowTaxLabels.map(t => t.short_code || t.name).join(', ')}
                              </span>
                            </button>
                            {rowTaxLabels.length > 0 && !isFinancialsLocked && (
                              <button
                                type="button"
                                onClick={e => {
                                  e.stopPropagation()
                                  updateItem(idx, { tax_ids: [] })
                                  if (openTaxPickerRow === idx) setOpenTaxPickerRow(null)
                                }}
                                className="absolute right-2 p-1 text-slate-400 hover:text-rose-600 cursor-pointer"
                                title="Hapus pajak baris ini"
                              >
                                <svg className="w-3 h-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
                                  <path d="M18 6 6 18" /><path d="m6 6 12 12" />
                                </svg>
                              </button>
                            )}
                          </div>
                        </div>
                      </td>
                      <td className="py-2.5 px-3 text-right text-[13px] font-semibold text-slate-800 tabular-nums pt-4">
                        {formatIDR(netLine)}
                      </td>
                      <td className="py-2.5 pr-4 pl-1 pt-3.5 text-center">
                        <button
                          type="button"
                          disabled={isFinancialsLocked || items.length === 1}
                          onClick={() => removeItem(idx)}
                          className="p-1.5 text-slate-400 hover:text-rose-600 rounded hover:bg-rose-50 disabled:opacity-30 cursor-pointer"
                          title="Hapus baris"
                        >
                          <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                            <path d="M3 6h18" /><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6" /><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" />
                          </svg>
                        </button>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>

          <div className="px-5 py-3 border-t border-slate-100 flex items-center justify-between">
            <button
              type="button"
              disabled={isFinancialsLocked}
              onClick={() => setItems(prev => [...prev, emptyItem(defaultRowTaxIds)])}
              className="text-xs font-semibold text-blue-600 hover:text-blue-700 flex items-center gap-1.5 cursor-pointer disabled:opacity-40"
            >
              <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4">
                <path d="M5 12h14" /><path d="M12 5v14" />
              </svg>
              Tambah Baris Item
            </button>
          </div>
        </div>

        {/* Card 3: Summary, Tax Breakdown & Notes */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          {/* Left: Notes, Omnichannel Attribution & Status */}
          <div className="lg:col-span-7 space-y-5">
            <div className="bg-white rounded-lg border border-slate-200 shadow-xs p-5 space-y-4">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500">Status & Pembayaran</h3>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                <div>
                  <label className={labelCls}>Status Dokumen</label>
                  <select
                    value={invoiceDocStatus}
                    onChange={e => setInvoiceDocStatus(e.target.value as InvoiceDocStatus)}
                    className={inputCls}
                  >
                    <option value="pending">Draft (Belum Terbit)</option>
                    <option value="processing">Diterbitkan (Akui Piutang)</option>
                    <option value="shipped">Dikirim (Potong Stok & HPP)</option>
                    <option value="completed">Selesai</option>
                  </select>
                </div>
                <div>
                  <label className={labelCls}>Status Pembayaran</label>
                  <select
                    disabled={isEdit}
                    value={paymentSettlementStatus}
                    onChange={e => setPaymentSettlementStatus(e.target.value as InvoicePayStatus)}
                    className={inputCls}
                  >
                    <option value="unpaid">Belum Bayar (Piutang)</option>
                    <option value="partial">Sebagian / DP</option>
                    <option value="paid">Lunas Penuh</option>
                  </select>
                </div>
              </div>

              {!isEdit && paymentSettlementStatus !== 'unpaid' && (
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-2 border-t border-slate-100">
                  <div>
                    <label className={labelCls}>Akun Kas / Bank</label>
                    <select
                      value={paymentAccountId}
                      onChange={e => {
                        const acc = paymentAccounts.find(a => a.id === e.target.value)
                        setPaymentAccountId(e.target.value)
                        setPaymentMethod(acc?.name || 'Bank Transfer')
                      }}
                      className={inputCls}
                    >
                      {paymentAccounts.map(acc => (
                        <option key={acc.id} value={acc.id}>({acc.code}) {acc.name}</option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className={labelCls}>Tanggal Bayar</label>
                    <input
                      type="date"
                      value={paymentDate}
                      onChange={e => setPaymentDate(e.target.value)}
                      className={inputCls}
                    />
                  </div>
                  {paymentSettlementStatus === 'partial' && (
                    <div>
                      <label className={labelCls}>Nominal DP (Rp)</label>
                      <FormattedNumberInput
                        min={0}
                        max={taxCalc.grandTotal}
                        locale={numberLocale}
                        value={inputAmountPaid}
                        onChangeValue={setInputAmountPaid}
                        className={inputCls + ' text-right tabular-nums'}
                      />
                    </div>
                  )}
                </div>
              )}
            </div>

            <div className="bg-white rounded-lg border border-slate-200 shadow-xs p-5 space-y-4">
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500">Atribusi Omnichannel & Pengiriman</h3>
                {customerMarketplaceChannel && (
                  <button
                    type="button"
                    onClick={() => {
                      const matched =
                        findCaseInsensitiveMatch(customerMarketplaceChannel, STANDARD_INVOICE_CHANNELS) ||
                        findCaseInsensitiveMatch(customerMarketplaceChannel, serverCustomChannels)
                      if (matched) {
                        setSourcePlatform(matched)
                        setCustomSourcePlatform('')
                      } else {
                        setSourcePlatform('Lainnya')
                        setCustomSourcePlatform(customerMarketplaceChannel)
                      }
                    }}
                    className="text-[11px] font-semibold text-blue-600 hover:underline cursor-pointer"
                  >
                    Pakai Kanal Akun Customer ({customerMarketplaceChannel})
                  </button>
                )}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5">
                <div>
                  <div className="flex items-center justify-between mb-1.5">
                    <label className="text-xs font-medium text-slate-600">Kanal Penjualan</label>
                    <button
                      type="button"
                      onClick={() => {
                        if (isAddingCustomChannel || sourcePlatform === 'Lainnya') {
                          setIsAddingCustomChannel(false)
                          setCustomSourcePlatform('')
                          if (sourcePlatform === 'Lainnya') setSourcePlatform('Invoice')
                        } else {
                          setIsAddingCustomChannel(true)
                        }
                      }}
                      className="text-[11px] font-semibold text-blue-600 hover:text-blue-700 hover:underline cursor-pointer"
                    >
                      {isAddingCustomChannel || sourcePlatform === 'Lainnya' ? 'Batal' : '+ Tambah Kanal'}
                    </button>
                  </div>
                  <select
                    value={sourcePlatform}
                    onChange={e => {
                      const val = e.target.value
                      setSourcePlatform(val)
                      setIsAddingCustomChannel(val === 'Lainnya')
                    }}
                    className={inputCls}
                  >
                    <optgroup label="Kanal Standar">
                      {STANDARD_INVOICE_CHANNELS.map(ch => <option key={ch} value={ch}>{ch}</option>)}
                    </optgroup>
                    {serverCustomChannels.length > 0 && (
                      <optgroup label="Kanal Kustom Bisnis Anda">
                        {serverCustomChannels.map(ch => <option key={ch} value={ch}>{ch}</option>)}
                      </optgroup>
                    )}
                    <option value="Lainnya">+ Tambah Kanal Baru...</option>
                  </select>
                  {(isAddingCustomChannel || sourcePlatform === 'Lainnya') && (
                    <div className="flex items-center gap-2 mt-2">
                      <input
                        type="text"
                        placeholder="Nama kanal kustom (mis. Lazada)"
                        value={customSourcePlatform}
                        onChange={e => setCustomSourcePlatform(e.target.value)}
                        onKeyDown={e => {
                          if (e.key === 'Enter') {
                            e.preventDefault()
                            handleConfirmCustomChannel()
                          }
                        }}
                        className={inputCls}
                        autoFocus
                      />
                      <button
                        type="button"
                        onClick={handleConfirmCustomChannel}
                        disabled={!customSourcePlatform.trim()}
                        className="shrink-0 min-h-[38px] px-3.5 py-2 rounded-md text-xs font-semibold bg-blue-600 text-white hover:bg-blue-700 disabled:bg-slate-200 disabled:text-slate-400 transition-colors cursor-pointer disabled:cursor-not-allowed"
                      >
                        + Tambah
                      </button>
                    </div>
                  )}
                </div>
                <div>
                  <label className={labelCls}>Nomor PO / Ref Eksternal</label>
                  <input
                    type="text"
                    placeholder="Opsional (mis. PO-2026-001)"
                    value={sourceOrderRef}
                    onChange={e => setSourceOrderRef(e.target.value)}
                    className={inputCls}
                  />
                </div>
                <div>
                  <div className="flex items-center justify-between mb-1.5">
                    <label className="text-xs font-medium text-slate-600">Kurir / Pengiriman</label>
                    <button
                      type="button"
                      onClick={() => {
                        if (isAddingCustomCourier || courier === 'Lainnya') {
                          setIsAddingCustomCourier(false)
                          setCustomCourier('')
                          if (courier === 'Lainnya') setCourier('')
                        } else {
                          setIsAddingCustomCourier(true)
                        }
                      }}
                      className="text-[11px] font-semibold text-blue-600 hover:text-blue-700 hover:underline cursor-pointer"
                    >
                      {isAddingCustomCourier || courier === 'Lainnya' ? 'Batal' : '+ Tambah Kurir'}
                    </button>
                  </div>
                  <select
                    value={courier}
                    onChange={e => {
                      const val = e.target.value
                      setCourier(val)
                      setIsAddingCustomCourier(val === 'Lainnya')
                    }}
                    className={inputCls}
                  >
                    <option value="">— Pilih Kurir —</option>
                    <optgroup label="Kurir Standar">
                      {STANDARD_INVOICE_COURIERS.map(c => <option key={c} value={c}>{c}</option>)}
                    </optgroup>
                    {serverCustomCouriers.length > 0 && (
                      <optgroup label="Kurir Kustom Bisnis Anda">
                        {serverCustomCouriers.map(c => <option key={c} value={c}>{c}</option>)}
                      </optgroup>
                    )}
                    <option value="Lainnya">+ Tambah Kurir Baru...</option>
                  </select>
                  {(isAddingCustomCourier || courier === 'Lainnya') && (
                    <div className="flex items-center gap-2 mt-2">
                      <input
                        type="text"
                        placeholder="Nama kurir baru (mis. Indah Cargo)"
                        value={customCourier}
                        onChange={e => setCustomCourier(e.target.value)}
                        onKeyDown={e => {
                          if (e.key === 'Enter') {
                            e.preventDefault()
                            handleConfirmCustomCourier()
                          }
                        }}
                        className={inputCls}
                        autoFocus
                      />
                      <button
                        type="button"
                        onClick={handleConfirmCustomCourier}
                        disabled={!customCourier.trim()}
                        className="shrink-0 min-h-[38px] px-3.5 py-2 rounded-md text-xs font-semibold bg-blue-600 text-white hover:bg-blue-700 disabled:bg-slate-200 disabled:text-slate-400 transition-colors cursor-pointer disabled:cursor-not-allowed"
                      >
                        + Tambah
                      </button>
                    </div>
                  )}
                </div>
                <div>
                  <label className={labelCls}>Nomor Resi</label>
                  <input
                    type="text"
                    placeholder="Nomor resi pengiriman"
                    value={trackingNumber}
                    onChange={e => setTrackingNumber(e.target.value)}
                    className={inputCls}
                  />
                </div>
                <div>
                  <label className={labelCls}>UTM Source (Opsional)</label>
                  <input
                    type="text"
                    list="invoice-utm-sources"
                    placeholder="mis. google_ads, instagram"
                    value={utmSource}
                    onChange={e => setUtmSource(e.target.value)}
                    className={inputCls}
                  />
                  <datalist id="invoice-utm-sources">
                    {serverCustomUtmSources.map(s => <option key={s} value={s} />)}
                  </datalist>
                </div>
                <div>
                  <label className={labelCls}>UTM Campaign (Opsional)</label>
                  <input
                    type="text"
                    list="invoice-utm-campaigns"
                    placeholder="mis. promo_q4"
                    value={utmCampaign}
                    onChange={e => setUtmCampaign(e.target.value)}
                    className={inputCls}
                  />
                  <datalist id="invoice-utm-campaigns">
                    {serverCustomUtmCampaigns.map(c => <option key={c} value={c} />)}
                  </datalist>
                </div>
              </div>
            </div>

            <div className="bg-white rounded-lg border border-slate-200 shadow-xs p-5 space-y-3">
              <div className="flex items-center justify-between">
                <label className="text-xs font-semibold uppercase tracking-wider text-slate-500">Catatan & Syarat Ketentuan</label>
                <button
                  type="button"
                  onClick={() => setShowCustomization(prev => !prev)}
                  className="text-xs font-semibold text-slate-600 hover:text-blue-600 cursor-pointer"
                >
                  {showCustomization ? 'Sembunyikan Kustomisasi Tampilan' : 'Kustomisasi Tampilan Cetak'}
                </button>
              </div>
              <textarea
                rows={3}
                placeholder="Instruksi transfer bank, syarat garansi, atau catatan untuk customer..."
                value={notes}
                onChange={e => setNotes(e.target.value)}
                className="w-full p-3 text-[13px] rounded-md border border-slate-200 focus:ring-2 focus:ring-blue-500/15 focus:border-blue-500 outline-none"
              />

              {showCustomization && (
                <div className="pt-3 border-t border-slate-100 grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className={labelCls}>Judul Dokumen</label>
                    <input type="text" value={customTitle} onChange={e => setCustomTitle(e.target.value)} className={inputCls} />
                  </div>
                  <div>
                    <label className={labelCls}>Subjudul (Opsional)</label>
                    <input type="text" value={customSubtitle} onChange={e => setCustomSubtitle(e.target.value)} className={inputCls} />
                  </div>
                  <div>
                    <label className={labelCls}>Gaya Layout</label>
                    <select value={layoutStyle} onChange={e => setLayoutStyle(e.target.value)} className={inputCls}>
                      <option value="modern">Modern</option>
                      <option value="classic">Klasik</option>
                      <option value="minimal">Minimalis</option>
                    </select>
                  </div>
                  <div>
                    <label className={labelCls}>Warna Aksen</label>
                    <select value={accentColor} onChange={e => setAccentColor(e.target.value)} className={inputCls}>
                      <option value="slate">Slate (Netral)</option>
                      <option value="blue">Biru Korporat</option>
                      <option value="emerald">Hijau Emerald</option>
                      <option value="indigo">Indigo</option>
                    </select>
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* Right: Financial Summary */}
          <div className="lg:col-span-5">
            <div className="bg-white rounded-lg border border-slate-200 shadow-xs p-5 space-y-3 sticky top-[68px]">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500 pb-2 border-b border-slate-100">
                Ringkasan Tagihan
              </h3>

              <div className="space-y-2.5 text-[13px]">
                <div className="flex justify-between text-slate-600">
                  <span>Subtotal Bruto</span>
                  <span className="font-medium text-slate-800 tabular-nums">{formatIDR(taxCalc.grossSubtotal)}</span>
                </div>

                {taxCalc.discountTotal > 0 && (
                  <div className="flex justify-between text-rose-600">
                    <span>Diskon Item</span>
                    <span className="font-medium tabular-nums">-{formatIDR(taxCalc.discountTotal)}</span>
                  </div>
                )}

                <div className="flex justify-between items-center gap-3 text-slate-600">
                  <span>Ongkos Kirim</span>
                  <div className="w-36">
                    <FormattedNumberInput
                      min={0}
                      disabled={isFinancialsLocked}
                      locale={numberLocale}
                      value={shippingCost}
                      onChangeValue={setShippingCost}
                      className={inputCls + ' text-right tabular-nums'}
                    />
                  </div>
                </div>

                <div className="flex justify-between items-center gap-3 text-slate-600">
                  <span>Biaya Lainnya</span>
                  <div className="w-36">
                    <FormattedNumberInput
                      min={0}
                      disabled={isFinancialsLocked}
                      locale={numberLocale}
                      value={otherFees}
                      onChangeValue={setOtherFees}
                      className={inputCls + ' text-right tabular-nums'}
                    />
                  </div>
                </div>

                {showDppRow && primaryDpp > 0 && (
                  <div className="flex justify-between text-xs text-slate-500 pt-2 border-t border-slate-100">
                    <span>DPP (Dasar Pengenaan Pajak){dppLabelSuffix}</span>
                    <span className="font-medium text-slate-700 tabular-nums">{formatIDR(primaryDpp)}</span>
                  </div>
                )}

                {taxCalc.taxLines.map((line, i) => {
                  const isWht = line.tax_type === 'withholding_tax'
                  return (
                    <div
                      key={`${line.tax_id || line.name}-${i}`}
                      className={`flex justify-between text-xs ${isWht ? 'text-amber-700' : 'text-blue-700'}`}
                    >
                      <span>
                        {line.name} ({line.rate}%)
                        {!isWht && line.is_inclusive ? ' · Inkl.' : ''}
                      </span>
                      <span className="font-semibold tabular-nums">
                        {isWht ? `-${formatIDR(line.tax_amount)}` : line.is_inclusive ? formatIDR(line.tax_amount) : `+${formatIDR(line.tax_amount)}`}
                      </span>
                    </div>
                  )
                })}

                <div className="flex justify-between items-center pt-3 border-t-2 border-slate-800 text-base font-bold text-slate-900">
                  <span>Total Akhir</span>
                  <span className="text-blue-700 tabular-nums">{formatIDR(taxCalc.grandTotal)}</span>
                </div>
              </div>

              <div className="pt-4 space-y-2.5">
                <button
                  type="submit"
                  disabled={submitting || loading}
                  className="w-full py-2.5 px-4 rounded-md bg-blue-600 hover:bg-blue-700 text-white text-[13px] font-semibold shadow-xs transition disabled:opacity-50 cursor-pointer"
                >
                  {submitting ? 'Menyimpan Faktur...' : isEdit ? 'Simpan Perubahan Faktur' : 'Simpan & Terbitkan Faktur'}
                </button>
                {!isEdit && (
                  <button
                    type="button"
                    disabled={submitting || loading}
                    onClick={() => handleSubmit(undefined, 'pending')}
                    className="w-full py-2 px-4 rounded-md border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 text-xs font-semibold transition disabled:opacity-50 cursor-pointer"
                  >
                    Simpan sebagai Draft
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      </form>

      {openTaxPickerRow !== null && !isFinancialsLocked && taxPickerPos && typeof document !== 'undefined' && createPortal(
        <div
          data-tax-picker-portal="true"
          style={{
            position: 'fixed',
            top: taxPickerPos.top,
            left: taxPickerPos.left,
            width: taxPickerPos.width,
            zIndex: 9999
          }}
          className="bg-white border border-slate-200 rounded-lg shadow-xl p-2 space-y-1 max-h-64 overflow-y-auto"
        >
          <div className="flex items-center justify-between pb-1 border-b border-slate-100 px-1">
            <span className="text-[11px] font-semibold text-slate-600">Pajak Baris #{openTaxPickerRow + 1}</span>
            <Link href="/settings/taxes" className="text-[11px] text-blue-600 hover:underline">
              Atur Pajak
            </Link>
          </div>
          {salesTaxOptions.length === 0 ? (
            <div className="text-[11px] text-slate-400 px-2 py-2">Belum ada pajak aktif.</div>
          ) : (
            salesTaxOptions.map((tax, tIdx) => {
              const rowTaxIds = Array.isArray(items[openTaxPickerRow]?.tax_ids) ? items[openTaxPickerRow].tax_ids! : []
              const checked = rowTaxIds.includes(tax.id)
              return (
                <button
                  key={tax.id}
                  type="button"
                  onMouseEnter={() => setTaxHighlightIdx(tIdx)}
                  onMouseDown={e => {
                    e.preventDefault()
                    toggleItemTax(openTaxPickerRow, tax.id)
                    setOpenTaxPickerRow(null)
                  }}
                  className={`w-full flex items-center justify-between px-2 py-1.5 rounded text-xs cursor-pointer ${
                    tIdx === taxHighlightIdx ? 'bg-blue-50 text-blue-900' : 'hover:bg-slate-50 text-slate-700'
                  }`}
                >
                  <span className="truncate font-medium">{tax.name}</span>
                  <span className="text-[11px] text-slate-500 tabular-nums shrink-0 ml-2">
                    {tax.tax_type === 'withholding_tax' ? `-${tax.rate}%` : `+${tax.rate}%`}
                    {checked ? ' ✓' : ''}
                  </span>
                </button>
              )
            })
          )}
        </div>,
        document.body
      )}

      <ProductModal
        isOpen={isQuickAddModalOpen}
        onClose={() => setIsQuickAddModalOpen(false)}
        onSave={handleQuickProductSaved}
        product={null}
        businessId={businessId}
        initialName={quickAddName}
      />

      {variantCreatedPrompt && (
        <div className="fixed inset-0 z-[1100] bg-black/50 flex items-center justify-center p-4">
          <div className="bg-white rounded-xl max-w-sm w-full p-5 space-y-3 shadow-xl">
            <h4 className="text-sm font-bold text-slate-800">Produk Bervarian Ditambahkan</h4>
            <p className="text-xs text-slate-600">
              <strong>{variantCreatedPrompt.productName}</strong> memiliki {variantCreatedPrompt.variantCount} varian. Silakan pilih varian spesifik di kolom produk.
            </p>
            <button
              type="button"
              onClick={() => setVariantCreatedPrompt(null)}
              className="w-full py-2 rounded-md bg-blue-600 text-white text-xs font-semibold cursor-pointer"
            >
              Mengerti
            </button>
          </div>
        </div>
      )}
    </PageLayout>
  )
}
