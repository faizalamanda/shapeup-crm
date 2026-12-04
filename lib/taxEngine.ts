/**
 * Pure Tax Engine for ShapeUp CRM
 * Shared between Invoice UI, Invoice API, and Accounting Order Ledger.
 * Zero DB or React dependencies; all monetary values are rounded to integer IDR.
 */

export type TaxType = 'sales_tax' | 'withholding_tax'
export type TaxMode = 'exclusive' | 'inclusive'

export interface TaxPresetDef {
  name: string
  short_code: string
  rate: number
  tax_type: TaxType
  is_inclusive_default: boolean
  is_default: boolean
  is_active: boolean
  default_account_code: string
  sort_order: number
  description: string
}

export interface BusinessTaxRate {
  id: string
  name: string
  short_code: string
  rate: number
  tax_type: TaxType
  is_inclusive_default?: boolean
  is_default?: boolean
  is_active?: boolean
  account_id?: string | null
  country_code?: string
}

export interface InvoiceTaxLineSnapshot {
  tax_id: string | null
  name: string
  short_code: string
  rate: number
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
      is_inclusive_default: false,
      is_default: false,
      is_active: true,
      default_account_code: '201200',
      sort_order: 1,
      description: 'Pajak Pertambahan Nilai standar Indonesia (ditambahkan ke tagihan pelanggan).'
    },
    {
      name: 'PB1 / Pajak Restoran 10%',
      short_code: 'PB1',
      rate: 10,
      tax_type: 'sales_tax',
      is_inclusive_default: false,
      is_default: false,
      is_active: false,
      default_account_code: '201200',
      sort_order: 2,
      description: 'Pajak Barang dan Jasa Tertentu (F&B / Restoran / Perhotelan).'
    },
    {
      name: 'PPh 23 (Jasa) 2%',
      short_code: 'PPh 23',
      rate: 2,
      tax_type: 'withholding_tax',
      is_inclusive_default: false,
      is_default: false,
      is_active: false,
      default_account_code: '105100',
      sort_order: 3,
      description: 'Pajak pemotongan B2B atas jasa (mengurangi kas diterima, masuk ke Pajak Dibayar di Muka).'
    }
  ],
  SG: [
    {
      name: 'GST 9%',
      short_code: 'GST',
      rate: 9,
      tax_type: 'sales_tax',
      is_inclusive_default: false,
      is_default: false,
      is_active: true,
      default_account_code: '201200',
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
      is_inclusive_default: false,
      is_default: false,
      is_active: true,
      default_account_code: '201200',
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
        tax_type: tax.tax_type,
        is_inclusive: tax.tax_type === 'sales_tax' ? isInclusive : false,
        taxable_amount: taxableAmount,
        tax_amount: taxAmount,
        account_id: tax.account_id || null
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

    if (isInclusive && salesTaxes.length > 0) {
      const totalSalesRate = salesTaxes.reduce((sum, t) => sum + (Number(t.rate) || 0), 0)
      if (totalSalesRate > 0) {
        dpp = Math.round(lineBase / (1 + totalSalesRate / 100))
        const totalIncTax = Math.max(0, lineBase - dpp)

        // Allocate totalIncTax proportionally across salesTaxes, guaranteeing sum(amounts) === totalIncTax
        const allocations = salesTaxes.map(t => ({
          tax: t,
          amount: Math.round((totalIncTax * (Number(t.rate) || 0)) / totalSalesRate)
        }))
        const allocatedSum = allocations.reduce((s, a) => s + a.amount, 0)
        const remainder = totalIncTax - allocatedSum
        if (remainder !== 0 && allocations.length > 0) {
          // Put any 1-rupiah rounding remainder on the tax with the largest rate
          let targetIdx = 0
          for (let i = 1; i < allocations.length; i++) {
            if (Number(allocations[i].tax.rate) > Number(allocations[targetIdx].tax.rate)) {
              targetIdx = i
            }
          }
          allocations[targetIdx].amount += remainder
        }

        for (const alloc of allocations) {
          accumulateTaxLine(alloc.tax, dpp, alloc.amount)
        }
      }
    } else if (salesTaxes.length > 0) {
      for (const tax of salesTaxes) {
        const taxAmt = Math.round((dpp * (Number(tax.rate) || 0)) / 100)
        accumulateTaxLine(tax, dpp, taxAmt)
      }
    }

    netRevenueSubtotal += dpp

    for (const wTax of withholdingTaxes) {
      const wAmt = Math.round((dpp * (Number(wTax.rate) || 0)) / 100)
      accumulateTaxLine(wTax, dpp, wAmt)
    }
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

