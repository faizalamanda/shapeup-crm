/**
 * Pure Tax Engine for ShapeUp CRM
 * Shared between Invoice UI, Invoice API, and Accounting Order Ledger.
 * Zero DB or React dependencies; all monetary values are rounded to integer IDR.
 */

export type TaxType = 'sales_tax' | 'withholding_tax'
export type TaxMode = 'exclusive' | 'inclusive'
export type TaxAppliesTo = 'sales' | 'purchase' | 'both'

export interface TaxPresetDef {
  name: string
  short_code: string
  rate: number
  dpp_ratio?: number
  tax_type: TaxType
  applies_to: TaxAppliesTo
  is_inclusive_default: boolean
  is_default: boolean
  is_active: boolean
  default_account_code: string
  default_purchase_account_code: string
  sort_order: number
  description: string
}

export interface BusinessTaxRate {
  id: string
  name: string
  short_code: string
  rate: number
  dpp_ratio?: number
  tax_type: TaxType
  applies_to?: TaxAppliesTo
  description?: string | null
  is_inclusive_default?: boolean
  is_default?: boolean
  is_active?: boolean
  account_id?: string | null
  sales_account_id?: string | null
  purchase_account_id?: string | null
  country_code?: string
}

export function normalizeDppRatio(rawRatio?: number | null): number {
  const num = Number(rawRatio)
  if (!Number.isFinite(num) || num <= 0 || num > 1) return 1
  // Snap 6-decimal stored 0.916667 back to exact 11/12 so Faktur Pajak DJP rounding matches to the rupiah
  if (Math.abs(num - 11 / 12) < 0.00001) return 11 / 12
  return num
}

export function getEffectiveTaxRate(rate: number, dppRatio?: number | null): number {
  const cleanRate = Math.max(0, Number(rate) || 0)
  return cleanRate * normalizeDppRatio(dppRatio)
}

export interface InvoiceTaxLineSnapshot {
  tax_id: string | null
  name: string
  short_code: string
  rate: number
  dpp_ratio?: number
  tax_type: TaxType
  is_inclusive: boolean
  taxable_amount: number
  tax_amount: number
  account_id: string | null
}

export interface InvoiceTaxableItemInput {
  price: number
  quantity: number
  discount?: number
  tax_ids?: string[]
}

export interface InvoiceTaxCalculationResult {
  grossSubtotal: number
  discountTotal: number
  netRevenueSubtotal: number
  salesTaxTotal: number
  withholdingTaxTotal: number
  netTaxTotal: number
  shippingCost: number
  otherFees: number
  grandTotal: number
  isInclusive: boolean
  taxLines: InvoiceTaxLineSnapshot[]
}

export const COUNTRY_TAX_PRESETS: Record<string, TaxPresetDef[]> = {
  ID: [
    {
      name: 'PPN 11%',
      short_code: 'PPN',
      rate: 11,
      tax_type: 'sales_tax',
      applies_to: 'both',
      is_inclusive_default: false,
      is_default: false,
      is_active: true,
      default_account_code: '201200',
      default_purchase_account_code: '105100',
      sort_order: 1,
      description: 'Pajak Pertambahan Nilai standar Indonesia (ditambahkan ke tagihan pelanggan).'
    },
    {
      name: 'PB1 / Pajak Restoran 10%',
      short_code: 'PB1',
      rate: 10,
      tax_type: 'sales_tax',
      applies_to: 'sales',
      is_inclusive_default: false,
      is_default: false,
      is_active: false,
      default_account_code: '201200',
      default_purchase_account_code: '105100',
      sort_order: 2,
      description: 'Pajak Barang dan Jasa Tertentu (F&B / Restoran / Perhotelan).'
    },
    {
      name: 'PPh 23 (Jasa) 2%',
      short_code: 'PPh 23',
      rate: 2,
      tax_type: 'withholding_tax',
      applies_to: 'both',
      is_inclusive_default: false,
      is_default: false,
      is_active: false,
      default_account_code: '105100',
      default_purchase_account_code: '201200',
      sort_order: 3,
      description: 'Pajak pemotongan B2B atas jasa (mengurangi kas diterima/dibayar).'
    }
  ],
  SG: [
    {
      name: 'GST 9%',
      short_code: 'GST',
      rate: 9,
      tax_type: 'sales_tax',
      applies_to: 'both',
      is_inclusive_default: false,
      is_default: false,
      is_active: true,
      default_account_code: '201200',
      default_purchase_account_code: '105100',
      sort_order: 1,
      description: 'Singapore Goods and Services Tax (9%).'
    }
  ],
  MY: [
    {
      name: 'SST 8%',
      short_code: 'SST',
      rate: 8,
      tax_type: 'sales_tax',
      applies_to: 'both',
      is_inclusive_default: false,
      is_default: false,
      is_active: true,
      default_account_code: '201200',
      default_purchase_account_code: '105100',
      sort_order: 1,
      description: 'Malaysia Sales and Service Tax (8%).'
    }
  ]
}

export function getCountryTaxPresets(countryCode?: string | null): TaxPresetDef[] {
  const code = String(countryCode || 'ID').trim().toUpperCase()
  return COUNTRY_TAX_PRESETS[code] || COUNTRY_TAX_PRESETS.ID
}

/**
 * Calculates invoice revenue, taxes (exclusive / inclusive / withholding), and grand total
 * using zero-decimal IDR rounding with strict sum consistency.
 */
export function calculateInvoiceTaxes(params: {
  items: InvoiceTaxableItemInput[]
  availableTaxes: BusinessTaxRate[]
  taxMode?: TaxMode
  shippingCost?: number
  otherFees?: number
  invoiceLevelTaxIds?: string[]
}): InvoiceTaxCalculationResult {
  const {
    items,
    availableTaxes,
    taxMode = 'exclusive',
    shippingCost = 0,
    otherFees = 0,
    invoiceLevelTaxIds
  } = params

  const isInclusive = taxMode === 'inclusive'
  const cleanShipping = Math.round(Number(shippingCost) || 0)
  const cleanOtherFees = Math.round(Number(otherFees) || 0)

  const taxById = new Map<string, BusinessTaxRate>()
  for (const t of availableTaxes || []) {
    if (t && t.id) taxById.set(t.id, t)
  }

  let grossSubtotal = 0
  let discountTotal = 0
  let netRevenueSubtotal = 0

  const aggregatedLines = new Map<string, InvoiceTaxLineSnapshot>()
  const exclusiveSalesBuckets = new Map<string, { tax: BusinessTaxRate; baseSum: number }>()
  const withholdingBuckets = new Map<string, { tax: BusinessTaxRate; baseSum: number }>()

  const accumulateTaxLine = (
    tax: BusinessTaxRate,
    taxableAmount: number,
    taxAmount: number
  ) => {
    const key = tax.id || `${tax.name}|${tax.rate}|${tax.tax_type}|${isInclusive}`
    const existing = aggregatedLines.get(key)
    if (existing) {
      existing.taxable_amount += taxableAmount
      existing.tax_amount += taxAmount
    } else {
      aggregatedLines.set(key, {
        tax_id: tax.id || null,
        name: tax.name,
        short_code: tax.short_code || tax.name,
        rate: Number(tax.rate) || 0,
        dpp_ratio: normalizeDppRatio(tax.dpp_ratio),
        tax_type: tax.tax_type,
        is_inclusive: tax.tax_type === 'sales_tax' ? isInclusive : false,
        taxable_amount: taxableAmount,
        tax_amount: taxAmount,
        account_id: tax.sales_account_id || tax.account_id || null
      })
    }
  }

  for (const item of items || []) {
    const price = Math.max(0, Number(item.price) || 0)
    const qty = Math.max(0, Number(item.quantity) || 0)
    const discPerUnit = Math.max(0, Number(item.discount) || 0)

    const grossLine = Math.round(price * qty)
    const discLine = Math.round(discPerUnit * qty)
    const lineBase = Math.max(0, grossLine - discLine)

    grossSubtotal += grossLine
    discountTotal += discLine

    const rawIds = item.tax_ids !== undefined ? item.tax_ids : (invoiceLevelTaxIds || [])
    const uniqueTaxIds = Array.from(new Set((rawIds || []).filter(Boolean)))
    const appliedTaxes = uniqueTaxIds
      .map(id => taxById.get(id))
      .filter((t): t is BusinessTaxRate => Boolean(t && Number(t.rate) >= 0))

    const salesTaxes = appliedTaxes.filter(t => t.tax_type === 'sales_tax')
    const withholdingTaxes = appliedTaxes.filter(t => t.tax_type === 'withholding_tax')

    let dpp = lineBase

    if (isInclusive && salesTaxes.length > 0 && lineBase > 0) {
      const totalEffectiveSalesRate = salesTaxes.reduce(
        (sum, t) => sum + getEffectiveTaxRate(t.rate, t.dpp_ratio),
        0
      )
      if (totalEffectiveSalesRate > 0) {
        dpp = Math.round(lineBase / (1 + totalEffectiveSalesRate / 100))
        const totalIncTax = Math.max(0, lineBase - dpp)

        // Allocate totalIncTax proportionally across salesTaxes, guaranteeing sum(amounts) === totalIncTax
        const allocations = salesTaxes.map(t => ({
          tax: t,
          effRate: getEffectiveTaxRate(t.rate, t.dpp_ratio),
          amount: Math.round((totalIncTax * getEffectiveTaxRate(t.rate, t.dpp_ratio)) / totalEffectiveSalesRate)
        }))
        const allocatedSum = allocations.reduce((s, a) => s + a.amount, 0)
        const remainder = totalIncTax - allocatedSum
        if (remainder !== 0 && allocations.length > 0) {
          let targetIdx = 0
          for (let i = 1; i < allocations.length; i++) {
            if (allocations[i].effRate > allocations[targetIdx].effRate) {
              targetIdx = i
            }
          }
          allocations[targetIdx].amount += remainder
        }

        for (const alloc of allocations) {
          const dppForTax = Math.round(dpp * normalizeDppRatio(alloc.tax.dpp_ratio))
          accumulateTaxLine(alloc.tax, dppForTax, alloc.amount)
        }
      }
    } else if (salesTaxes.length > 0 && lineBase > 0) {
      for (const tax of salesTaxes) {
        const bKey = tax.id || `${tax.name}|${tax.rate}`
        const prev = exclusiveSalesBuckets.get(bKey)
        if (prev) prev.baseSum += dpp
        else exclusiveSalesBuckets.set(bKey, { tax, baseSum: dpp })
      }
    }

    netRevenueSubtotal += dpp

    for (const wTax of withholdingTaxes) {
      if (lineBase <= 0) continue
      const wKey = wTax.id || `${wTax.name}|${wTax.rate}`
      const prev = withholdingBuckets.get(wKey)
      if (prev) prev.baseSum += dpp
      else withholdingBuckets.set(wKey, { tax: wTax, baseSum: dpp })
    }
  }

  // Aggregate exclusive sales & withholding taxes per tax type before rounding (DJP Coretax parity)
  for (const { tax, baseSum } of exclusiveSalesBuckets.values()) {
    if (baseSum <= 0) continue
    const dppForTax = Math.round(baseSum * normalizeDppRatio(tax.dpp_ratio))
    const taxAmt = Math.round((dppForTax * (Number(tax.rate) || 0)) / 100)
    accumulateTaxLine(tax, dppForTax, taxAmt)
  }

  for (const { tax, baseSum } of withholdingBuckets.values()) {
    if (baseSum <= 0) continue
    const dppForWht = Math.round(baseSum * normalizeDppRatio(tax.dpp_ratio))
    const wAmt = Math.round((dppForWht * (Number(tax.rate) || 0)) / 100)
    accumulateTaxLine(tax, dppForWht, wAmt)
  }

  const taxLines = Array.from(aggregatedLines.values())
  const salesTaxTotal = taxLines
    .filter(l => l.tax_type === 'sales_tax')
    .reduce((sum, l) => sum + l.tax_amount, 0)
  const withholdingTaxTotal = taxLines
    .filter(l => l.tax_type === 'withholding_tax')
    .reduce((sum, l) => sum + l.tax_amount, 0)

  const netTaxTotal = salesTaxTotal - withholdingTaxTotal
  const grandTotal = Math.max(
    0,
    Math.round(netRevenueSubtotal + salesTaxTotal - withholdingTaxTotal + cleanShipping + cleanOtherFees)
  )

  return {
    grossSubtotal,
    discountTotal,
    netRevenueSubtotal,
    salesTaxTotal,
    withholdingTaxTotal,
    netTaxTotal,
    shippingCost: cleanShipping,
    otherFees: cleanOtherFees,
    grandTotal,
    isInclusive,
    taxLines
  }
}

export interface ExtractedOrderTaxSummary {
  taxLines: InvoiceTaxLineSnapshot[]
  salesTaxTotal: number
  withholdingTaxTotal: number
  netTaxTotal: number
  isInclusive: boolean
  hasTax: boolean
}

/**
 * Safely extracts tax snapshot metadata from an orders row (or legacy order).
 */
export function extractOrderTaxSummary(order: any): ExtractedOrderTaxSummary {
  const raw = order?.raw_source_data || {}
  const rawLines = Array.isArray(raw.tax_lines) ? raw.tax_lines : []

  const taxLines: InvoiceTaxLineSnapshot[] = rawLines
    .filter((l: any) => l && (l.tax_amount !== undefined || l.total !== undefined))
    .map((l: any) => {
      const taxType: TaxType = l.tax_type === 'withholding_tax' ? 'withholding_tax' : 'sales_tax'
      const rawAmount = l.tax_amount !== undefined ? l.tax_amount : l.total
      return {
        tax_id: l.tax_id || null,
        name: String(l.name || l.label || l.rate_code || 'Pajak'),
        short_code: String(l.short_code || l.rate_code || l.label || l.name || 'TAX'),
        rate: Number(l.rate ?? l.rate_percent ?? 0) || 0,
        dpp_ratio: l.dpp_ratio !== undefined ? normalizeDppRatio(l.dpp_ratio) : 1,
        tax_type: taxType,
        is_inclusive: Boolean(l.is_inclusive),
        taxable_amount: Math.round(Number(l.taxable_amount || 0) || 0),
        tax_amount: Math.round(Number(rawAmount || 0) || 0),
        account_id: l.account_id || null
      }
    })

  if (taxLines.length > 0) {
    const salesTaxTotal = taxLines
      .filter(l => l.tax_type === 'sales_tax')
      .reduce((sum, l) => sum + l.tax_amount, 0)
    const withholdingTaxTotal = taxLines
      .filter(l => l.tax_type === 'withholding_tax')
      .reduce((sum, l) => sum + l.tax_amount, 0)
    const isInclusive = Boolean(
      raw.tax_mode === 'inclusive' || taxLines.some(l => l.tax_type === 'sales_tax' && l.is_inclusive)
    )
    return {
      taxLines,
      salesTaxTotal,
      withholdingTaxTotal,
      netTaxTotal: salesTaxTotal - withholdingTaxTotal,
      isInclusive,
      hasTax: salesTaxTotal > 0 || withholdingTaxTotal > 0 || taxLines.length > 0
    }
  }

  const fallbackTotal = Math.round(
    Number(order?.tax_total || raw.total_tax || raw.tax_total || 0) || 0
  )

  return {
    taxLines: [],
    salesTaxTotal: fallbackTotal > 0 ? fallbackTotal : 0,
    withholdingTaxTotal: 0,
    netTaxTotal: fallbackTotal > 0 ? fallbackTotal : 0,
    isInclusive: raw.tax_mode === 'inclusive',
    hasTax: fallbackTotal > 0
  }
}

/**
 * Validates that double-entry journal lines are strictly balanced in integer IDR.
 */
export function validateBalancedJournalLines(
  lines: Array<{ debit?: number | null; credit?: number | null }>
): { balanced: boolean; totalDebit: number; totalCredit: number; diff: number } {
  const totalDebit = (lines || []).reduce((sum, l) => sum + Math.round(Number(l.debit || 0)), 0)
  const totalCredit = (lines || []).reduce((sum, l) => sum + Math.round(Number(l.credit || 0)), 0)
  const diff = totalDebit - totalCredit
  return {
    balanced: diff === 0,
    totalDebit,
    totalCredit,
    diff
  }
}

export interface PurchaseTaxLineSnapshot extends InvoiceTaxLineSnapshot {
  is_creditable: boolean
}

export interface PurchaseTaxableItemInput {
  price: number
  quantity: number
  discount?: number
  tax_ids?: string[]
}

export interface PurchaseTaxCalculationResult {
  grossBase: number
  dppAmount: number
  inputVatTotal: number
  creditableInputVatTotal: number
  capitalizedInputVatTotal: number
  withholdingTaxTotal: number
  netTaxTotal: number
  otherFees: number
  costBaseTotal: number
  rawGrandTotalBeforeClamp: number
  grandTotal: number
  isInclusive: boolean
  isCreditable: boolean
  taxLines: PurchaseTaxLineSnapshot[]
}

/**
 * Pure Purchase / Vendor Bill Tax Calculator (Zero DB / React dependencies).
 * Supports both aggregate `baseAmount` (for Expenses) and line-item `items` with per-row discount & tax_ids (for Purchases).
 * Direction vs Sales Invoice:
 * - sales_tax (e.g. PPN 11% / 12% DPP 11/12): Input VAT -> Dr purchase_account_id (default 105100) if isCreditable (PKP), or capitalized into Cost/Inventory if !isCreditable (Non-PKP).
 * - withholding_tax (e.g. PPh 23 2% / PPh 4(2) 10%): We withhold from vendor -> Cr purchase_account_id (default 201200 Hutang Pajak), reducing net payable to vendor.
 */
export function calculatePurchaseTaxes(params: {
  baseAmount: number
  items?: PurchaseTaxableItemInput[]
  availableTaxes: BusinessTaxRate[]
  selectedTaxIds?: string[]
  taxMode?: TaxMode
  taxCreditable?: boolean
  otherFees?: number
  invoiceDiscount?: number
}): PurchaseTaxCalculationResult {
  const {
    baseAmount,
    items,
    availableTaxes,
    selectedTaxIds = [],
    taxMode = 'exclusive',
    taxCreditable = true,
    otherFees = 0,
    invoiceDiscount = 0
  } = params

  const cleanOtherFees = Math.max(0, Math.round(Number(otherFees) || 0))
  const cleanInvoiceDiscount = Math.max(0, Math.round(Number(invoiceDiscount) || 0))
  const isInclusive = taxMode === 'inclusive'
  const isCreditable = taxCreditable !== false

  const taxById = new Map<string, BusinessTaxRate>()
  for (const t of availableTaxes || []) {
    if (t && t.id) taxById.set(t.id, t)
  }

  // Per-item tax calculation mode (used by Purchases when items are provided)
  if (Array.isArray(items) && items.length > 0) {
    const rawLineBases = items.map(it => {
      const p = Math.max(0, Number(it.price) || 0)
      const q = Math.max(0, Number(it.quantity) || 0)
      const d = Math.max(0, Math.round(Number(it.discount) || 0))
      return Math.max(0, Math.round(p * q) - d)
    })
    const grossSum = rawLineBases.reduce((s, v) => s + v, 0)
    const effectiveInvoiceDiscount = Math.min(cleanInvoiceDiscount, grossSum)

    // Aggregate base amount per tax first, then apply dpp_ratio & rate on the total
    // (matches DJP Coretax / e-Faktur rounding: round(sum(Harga Jual) * 11/12) * 12%)
    const exclusiveSalesBuckets = new Map<string, { tax: BusinessTaxRate; baseSum: number }>()
    const withholdingBuckets = new Map<string, { tax: BusinessTaxRate; baseSum: number }>()
    const aggregatedLines = new Map<string, PurchaseTaxLineSnapshot>()
    const accumulateLine = (
      tax: BusinessTaxRate,
      taxableAmount: number,
      taxAmount: number,
      inclusiveFlag: boolean
    ) => {
      const key = tax.id || `${tax.name}|${tax.rate}|${tax.tax_type}|${inclusiveFlag}`
      const existing = aggregatedLines.get(key)
      if (existing) {
        existing.taxable_amount += taxableAmount
        existing.tax_amount += taxAmount
      } else {
        aggregatedLines.set(key, {
          tax_id: tax.id || null,
          name: tax.name,
          short_code: tax.short_code || tax.name,
          rate: Number(tax.rate) || 0,
          tax_type: tax.tax_type,
          is_inclusive: inclusiveFlag,
          is_creditable: tax.tax_type === 'sales_tax' ? isCreditable : false,
          taxable_amount: taxableAmount,
          tax_amount: taxAmount,
          account_id:
            tax.tax_type === 'withholding_tax'
              ? (tax.purchase_account_id || null)
              : (isCreditable ? (tax.purchase_account_id || null) : null)
        })
      }
    }

    // Distribute invoice-level discount pro-rata across positive-value lines using
    // the Largest Remainder (Hamilton) method with exact BigInt integer arithmetic.
    // Guarantees:
    // 1. Zero-value lines (auto-appended empty rows or Rp 0 bonus items) always receive Rp 0 discount.
    // 2. Every line satisfies 0 <= lineDiscountShare <= rawLine (never clamped or negative).
    // 3. SUM(lineDiscountShare) === effectiveInvoiceDiscount and SUM(lineBase) === grossSum - effectiveInvoiceDiscount.
    const lineDiscountShares = new Array<number>(items.length).fill(0)
    if (
      effectiveInvoiceDiscount > 0 &&
      grossSum > 0 &&
      Number.isFinite(effectiveInvoiceDiscount) &&
      Number.isFinite(grossSum)
    ) {
      const zero = BigInt(0)
      const grossBig = BigInt(grossSum)
      const discBig = BigInt(effectiveInvoiceDiscount)
      let allocatedDiscount = 0
      const remainders: Array<{ idx: number; rem: bigint; rawLine: number }> = []

      for (let idx = 0; idx < items.length; idx++) {
        const rawLine = rawLineBases[idx]
        if (rawLine <= 0 || !Number.isFinite(rawLine)) continue
        const numerator = discBig * BigInt(rawLine)
        const floorShare = Number(numerator / grossBig)
        const rem = numerator % grossBig
        lineDiscountShares[idx] = floorShare
        allocatedDiscount += floorShare
        if (rem > zero && floorShare < rawLine) {
          remainders.push({ idx, rem, rawLine })
        }
      }

      let leftover = effectiveInvoiceDiscount - allocatedDiscount
      if (leftover > 0 && remainders.length > 0) {
        remainders.sort((a, b) => {
          if (b.rem !== a.rem) return b.rem > a.rem ? 1 : -1
          if (b.rawLine !== a.rawLine) return b.rawLine - a.rawLine
          return a.idx - b.idx
        })
        for (let r = 0; r < remainders.length && leftover > 0; r++) {
          lineDiscountShares[remainders[r].idx] += 1
          leftover -= 1
        }
      }
    }

    let dppTotal = 0

    for (let idx = 0; idx < items.length; idx++) {
      const it = items[idx]
      const rawLine = rawLineBases[idx]
      const lineDiscountShare = lineDiscountShares[idx]
      const lineBase = Math.max(0, rawLine - lineDiscountShare)

      const rawIds = it.tax_ids !== undefined ? it.tax_ids : selectedTaxIds
      const uniqueIds = Array.from(new Set((rawIds || []).filter(Boolean)))
      const appliedTaxes = uniqueIds
        .map(id => taxById.get(id))
        .filter((t): t is BusinessTaxRate => Boolean(t && Number(t.rate) >= 0))

      const salesTaxes = appliedTaxes.filter(t => t.tax_type === 'sales_tax')
      const withholdingTaxes = appliedTaxes.filter(t => t.tax_type === 'withholding_tax')

      let lineDpp = lineBase
      if (isInclusive && salesTaxes.length > 0 && lineBase > 0) {
        const totalEffectiveSalesRate = salesTaxes.reduce(
          (sum, t) => sum + getEffectiveTaxRate(t.rate, t.dpp_ratio),
          0
        )
        if (totalEffectiveSalesRate > 0) {
          lineDpp = Math.round(lineBase / (1 + totalEffectiveSalesRate / 100))
          const totalIncTax = Math.max(0, lineBase - lineDpp)

          const allocations = salesTaxes.map(t => ({
            tax: t,
            effRate: getEffectiveTaxRate(t.rate, t.dpp_ratio),
            amount: Math.round((totalIncTax * getEffectiveTaxRate(t.rate, t.dpp_ratio)) / totalEffectiveSalesRate)
          }))
          const allocatedSum = allocations.reduce((s, a) => s + a.amount, 0)
          const remainder = totalIncTax - allocatedSum
          if (remainder !== 0 && allocations.length > 0) {
            let targetIdx = 0
            for (let i = 1; i < allocations.length; i++) {
              if (allocations[i].effRate > allocations[targetIdx].effRate) targetIdx = i
            }
            allocations[targetIdx].amount += remainder
          }
          for (const alloc of allocations) {
            const ratio = normalizeDppRatio(alloc.tax.dpp_ratio)
            accumulateLine(alloc.tax, Math.round(lineDpp * ratio), alloc.amount, true)
          }
        }
      } else if (salesTaxes.length > 0 && lineBase > 0) {
        for (const tax of salesTaxes) {
          const bKey = tax.id || `${tax.name}|${tax.rate}`
          const prev = exclusiveSalesBuckets.get(bKey)
          if (prev) prev.baseSum += lineDpp
          else exclusiveSalesBuckets.set(bKey, { tax, baseSum: lineDpp })
        }
      }

      dppTotal += lineDpp

      for (const wTax of withholdingTaxes) {
        if (lineBase <= 0) continue
        const wKey = wTax.id || `${wTax.name}|${wTax.rate}`
        const prev = withholdingBuckets.get(wKey)
        if (prev) prev.baseSum += lineDpp
        else withholdingBuckets.set(wKey, { tax: wTax, baseSum: lineDpp })
      }
    }

    for (const { tax, baseSum } of exclusiveSalesBuckets.values()) {
      const ratio = normalizeDppRatio(tax.dpp_ratio)
      const dppForTax = Math.round(baseSum * ratio)
      const taxAmt = Math.round((dppForTax * (Number(tax.rate) || 0)) / 100)
      accumulateLine(tax, dppForTax, taxAmt, false)
    }

    for (const { tax, baseSum } of withholdingBuckets.values()) {
      const ratio = normalizeDppRatio(tax.dpp_ratio)
      const dppForWht = Math.round(baseSum * ratio)
      const wAmt = Math.round((dppForWht * (Number(tax.rate) || 0)) / 100)
      accumulateLine(tax, dppForWht, wAmt, false)
    }

    const taxLines = Array.from(aggregatedLines.values())
    const inputVatTotal = taxLines
      .filter(l => l.tax_type === 'sales_tax')
      .reduce((sum, l) => sum + l.tax_amount, 0)
    const withholdingTaxTotal = taxLines
      .filter(l => l.tax_type === 'withholding_tax')
      .reduce((sum, l) => sum + l.tax_amount, 0)

    const creditableInputVatTotal = isCreditable ? inputVatTotal : 0
    const capitalizedInputVatTotal = isCreditable ? 0 : inputVatTotal
    const netTaxTotal = inputVatTotal - withholdingTaxTotal
    const costBaseTotal = dppTotal + capitalizedInputVatTotal + cleanOtherFees
    const rawGrandTotalBeforeClamp = dppTotal + cleanOtherFees + inputVatTotal - withholdingTaxTotal
    const grandTotal = Math.max(0, Math.round(rawGrandTotalBeforeClamp))

    return {
      grossBase: Math.max(0, grossSum - effectiveInvoiceDiscount),
      dppAmount: dppTotal,
      inputVatTotal,
      creditableInputVatTotal,
      capitalizedInputVatTotal,
      withholdingTaxTotal,
      netTaxTotal,
      otherFees: cleanOtherFees,
      costBaseTotal,
      rawGrandTotalBeforeClamp: Math.round(rawGrandTotalBeforeClamp),
      grandTotal,
      isInclusive,
      isCreditable,
      taxLines
    }
  }

  const grossBase = Math.max(0, Math.round(Number(baseAmount) || 0))

  const uniqueIds = Array.from(new Set((selectedTaxIds || []).filter(Boolean)))
  const appliedTaxes = uniqueIds
    .map(id => taxById.get(id))
    .filter((t): t is BusinessTaxRate => Boolean(t && Number(t.rate) >= 0))

  const salesTaxes = appliedTaxes.filter(t => t.tax_type === 'sales_tax')
  const withholdingTaxes = appliedTaxes.filter(t => t.tax_type === 'withholding_tax')

  const taxLines: PurchaseTaxLineSnapshot[] = []
  let dppAmount = grossBase

  if (isInclusive && salesTaxes.length > 0 && grossBase > 0) {
    const totalEffectiveSalesRate = salesTaxes.reduce(
      (sum, t) => sum + getEffectiveTaxRate(t.rate, t.dpp_ratio),
      0
    )
    if (totalEffectiveSalesRate > 0) {
      dppAmount = Math.round(grossBase / (1 + totalEffectiveSalesRate / 100))
      const totalIncTax = Math.max(0, grossBase - dppAmount)

      const allocations = salesTaxes.map(t => ({
        tax: t,
        effRate: getEffectiveTaxRate(t.rate, t.dpp_ratio),
        amount: Math.round((totalIncTax * getEffectiveTaxRate(t.rate, t.dpp_ratio)) / totalEffectiveSalesRate)
      }))
      const allocatedSum = allocations.reduce((s, a) => s + a.amount, 0)
      const remainder = totalIncTax - allocatedSum
      if (remainder !== 0 && allocations.length > 0) {
        let targetIdx = 0
        for (let i = 1; i < allocations.length; i++) {
          if (allocations[i].effRate > allocations[targetIdx].effRate) {
            targetIdx = i
          }
        }
        allocations[targetIdx].amount += remainder
      }

      for (const alloc of allocations) {
        const ratio = normalizeDppRatio(alloc.tax.dpp_ratio)
        taxLines.push({
          tax_id: alloc.tax.id || null,
          name: alloc.tax.name,
          short_code: alloc.tax.short_code || alloc.tax.name,
          rate: Number(alloc.tax.rate) || 0,
          tax_type: 'sales_tax',
          is_inclusive: true,
          is_creditable: isCreditable,
          taxable_amount: Math.round(dppAmount * ratio),
          tax_amount: alloc.amount,
          account_id: isCreditable ? (alloc.tax.purchase_account_id || null) : null
        })
      }
    }
  } else if (salesTaxes.length > 0 && grossBase > 0) {
    for (const tax of salesTaxes) {
      const ratio = normalizeDppRatio(tax.dpp_ratio)
      const dppForTax = Math.round(dppAmount * ratio)
      const taxAmt = Math.round((dppForTax * (Number(tax.rate) || 0)) / 100)
      taxLines.push({
        tax_id: tax.id || null,
        name: tax.name,
        short_code: tax.short_code || tax.name,
        rate: Number(tax.rate) || 0,
        tax_type: 'sales_tax',
        is_inclusive: false,
        is_creditable: isCreditable,
        taxable_amount: dppForTax,
        tax_amount: taxAmt,
        account_id: isCreditable ? (tax.purchase_account_id || null) : null
      })
    }
  }

  for (const wTax of withholdingTaxes) {
    const ratio = normalizeDppRatio(wTax.dpp_ratio)
    const dppForWht = Math.round(dppAmount * ratio)
    const wAmt = grossBase > 0 ? Math.round((dppForWht * (Number(wTax.rate) || 0)) / 100) : 0
    taxLines.push({
      tax_id: wTax.id || null,
      name: wTax.name,
      short_code: wTax.short_code || wTax.name,
      rate: Number(wTax.rate) || 0,
      tax_type: 'withholding_tax',
      is_inclusive: false,
      is_creditable: false,
      taxable_amount: dppForWht,
      tax_amount: wAmt,
      account_id: wTax.purchase_account_id || null
    })
  }

  const inputVatTotal = taxLines
    .filter(l => l.tax_type === 'sales_tax')
    .reduce((sum, l) => sum + l.tax_amount, 0)
  const withholdingTaxTotal = taxLines
    .filter(l => l.tax_type === 'withholding_tax')
    .reduce((sum, l) => sum + l.tax_amount, 0)

  const creditableInputVatTotal = isCreditable ? inputVatTotal : 0
  const capitalizedInputVatTotal = isCreditable ? 0 : inputVatTotal
  const netTaxTotal = inputVatTotal - withholdingTaxTotal
  const costBaseTotal = dppAmount + capitalizedInputVatTotal + cleanOtherFees
  const rawGrandTotalBeforeClamp = dppAmount + cleanOtherFees + inputVatTotal - withholdingTaxTotal
  const grandTotal = Math.max(0, Math.round(rawGrandTotalBeforeClamp))

  return {
    grossBase,
    dppAmount,
    inputVatTotal,
    creditableInputVatTotal,
    capitalizedInputVatTotal,
    withholdingTaxTotal,
    netTaxTotal,
    otherFees: cleanOtherFees,
    costBaseTotal,
    rawGrandTotalBeforeClamp: Math.round(rawGrandTotalBeforeClamp),
    grandTotal,
    isInclusive,
    isCreditable,
    taxLines
  }
}

export interface ExtractedPurchaseTaxSummary {
  taxLines: PurchaseTaxLineSnapshot[]
  inputVatTotal: number
  creditableInputVatTotal: number
  capitalizedInputVatTotal: number
  withholdingTaxTotal: number
  netTaxTotal: number
  isInclusive: boolean
  isCreditable: boolean
  hasTax: boolean
}

/**
 * Safely extracts tax metadata from a purchases or expenses row (graceful fallback on legacy rows).
 */
export function extractPurchaseTaxSummary(record: any): ExtractedPurchaseTaxSummary {
  const isCreditable = record?.tax_creditable !== false
  const isInclusive = record?.tax_mode === 'inclusive'
  const rawLines = Array.isArray(record?.tax_lines) ? record.tax_lines : []

  const taxLines: PurchaseTaxLineSnapshot[] = rawLines
    .filter((l: any) => l && (l.tax_amount !== undefined || l.total !== undefined))
    .map((l: any) => {
      const taxType: TaxType = l.tax_type === 'withholding_tax' ? 'withholding_tax' : 'sales_tax'
      const rawAmount = l.tax_amount !== undefined ? l.tax_amount : l.total
      return {
        tax_id: l.tax_id || null,
        name: String(l.name || l.label || l.rate_code || 'Pajak'),
        short_code: String(l.short_code || l.rate_code || l.label || l.name || 'TAX'),
        rate: Number(l.rate ?? l.rate_percent ?? 0) || 0,
        dpp_ratio: l.dpp_ratio !== undefined ? normalizeDppRatio(l.dpp_ratio) : 1,
        tax_type: taxType,
        is_inclusive: Boolean(l.is_inclusive ?? isInclusive),
        is_creditable: taxType === 'sales_tax' ? (l.is_creditable !== undefined ? Boolean(l.is_creditable) : isCreditable) : false,
        taxable_amount: Math.round(Number(l.taxable_amount || 0) || 0),
        tax_amount: Math.round(Number(rawAmount || 0) || 0),
        account_id: l.account_id || null
      }
    })

  if (taxLines.length > 0) {
    const inputVatTotal = taxLines
      .filter(l => l.tax_type === 'sales_tax')
      .reduce((sum, l) => sum + l.tax_amount, 0)
    const creditableInputVatTotal = taxLines
      .filter(l => l.tax_type === 'sales_tax' && l.is_creditable)
      .reduce((sum, l) => sum + l.tax_amount, 0)
    const capitalizedInputVatTotal = inputVatTotal - creditableInputVatTotal
    const withholdingTaxTotal = taxLines
      .filter(l => l.tax_type === 'withholding_tax')
      .reduce((sum, l) => sum + l.tax_amount, 0)

    return {
      taxLines,
      inputVatTotal,
      creditableInputVatTotal,
      capitalizedInputVatTotal,
      withholdingTaxTotal,
      netTaxTotal: inputVatTotal - withholdingTaxTotal,
      isInclusive,
      isCreditable,
      hasTax: inputVatTotal > 0 || withholdingTaxTotal > 0 || taxLines.length > 0
    }
  }

  return {
    taxLines: [],
    inputVatTotal: 0,
    creditableInputVatTotal: 0,
    capitalizedInputVatTotal: 0,
    withholdingTaxTotal: 0,
    netTaxTotal: 0,
    isInclusive,
    isCreditable,
    hasTax: false
  }
}

export interface PurchaseItemRowLike {
  sort_order?: number | null
  product_id?: string | null
  variant_id?: string | null
  description?: string | null
  quantity?: number | string | null
  unit_price?: number | string | null
}

export interface PurchaseJsonItemLike {
  product_id?: string | null
  variant_id?: string | null
  name?: string | null
  quantity?: number | null
  price?: number | null
  discount?: number | null
}

/**
 * Resolves the net per-unit purchase price after subtracting any per-line discount
 * stored in `purchases.items_json` (matched via `sort_order` with safe attribute fallback).
 * Returns gross `unit_price` unchanged when no per-line discount applies.
 */
export function resolvePurchaseItemNetUnitPrice(
  item: PurchaseItemRowLike,
  itemsJson?: unknown
): number {
  const qty = Math.max(0, Number(item.quantity) || 0)
  const grossUnitPrice = Math.max(0, Number(item.unit_price) || 0)
  if (qty <= 0 || !Array.isArray(itemsJson) || itemsJson.length === 0) {
    return grossUnitPrice
  }

  const list = itemsJson as PurchaseJsonItemLike[]
  let matched: PurchaseJsonItemLike | undefined

  const sortIdx = item.sort_order
  if (typeof sortIdx === 'number' && Number.isInteger(sortIdx) && sortIdx >= 0 && sortIdx < list.length) {
    const candidate = list[sortIdx]
    if (
      candidate &&
      Math.abs((Number(candidate.price) || 0) - grossUnitPrice) < 0.01 &&
      Math.abs((Number(candidate.quantity) || 0) - qty) < 1e-6
    ) {
      matched = candidate
    }
  }

  if (!matched) {
    matched = list.find(
      c =>
        c &&
        (c.product_id || null) === (item.product_id || null) &&
        (c.variant_id || null) === (item.variant_id || null) &&
        Math.abs((Number(c.price) || 0) - grossUnitPrice) < 0.01 &&
        Math.abs((Number(c.quantity) || 0) - qty) < 1e-6
    )
  }

  const lineDiscount = Math.max(0, Math.round(Number(matched?.discount) || 0))
  if (lineDiscount <= 0) return grossUnitPrice

  const netLineTotal = Math.max(0, Math.round(grossUnitPrice * qty) - lineDiscount)
  return netLineTotal / qty
}
