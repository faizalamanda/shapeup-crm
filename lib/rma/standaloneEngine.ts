/**
 * ShapeUp CRM — Pure Isomorphic Engine for Standalone Sales Returns (Retur Mandiri / Credit Note)
 *
 * ZERO database I/O. Safe to import in both React Client Components (0ms Live Impact Preview)
 * and Next.js Server Services (100% identical math & journal generation).
 *
 * Invariants enforced:
 * 1. Contra-Revenue (PSAK 115): Debit 401100 (never mutate 401000 directly).
 * 2. Cash Basis Keyword Bridge:
 *    - Recognition journal MUST contain 'Retur'.
 *    - Cross-invoice allocation journal MUST NOT contain 'Retur' | 'Refund' | 'Pembayaran' | 'Pembatalan'.
 * 3. Balanced Double-Entry: SUM(debit) === SUM(credit) for every generated journal.
 * 4. One Data Owner for Inventory Disposition: delegates to buildDispositionInventoryLines().
 * 5. Variant Cost Inheritance: variant.cost_price > 0 ? variant.cost_price : parent.cost_price.
 */

import {
  buildDispositionInventoryLines,
  type AccountIds,
  type JournalLine
} from '../pos/returns/engine'
import {
  calculateInvoiceTaxes,
  type BusinessTaxRate,
  type InvoiceTaxLineSnapshot,
  type TaxMode
} from '../taxEngine'
import {
  RMA_REASON_MAP,
  type StandaloneDisposition,
  type StandaloneSettlementInput
} from './types'

const round = (n: number): number => Math.round(Number.isFinite(n) ? n : 0)

export interface StandaloneReturnItemInput {
  productId: string | null
  variantId?: string | null
  name: string
  variantName?: string | null
  sku?: string | null
  qty: number
  unitPrice: number
  catalogPrice?: number | null
  unitCost?: number | null
  trackStock: boolean
  disposition: StandaloneDisposition
}

export interface StandaloneComputedItem extends StandaloneReturnItemInput {
  lineRefund: number
  effectiveUnitCost: number
  priceExceedsCatalog: boolean
}

export interface StandaloneTotalsResult {
  items: StandaloneComputedItem[]
  dppAmount: number
  taxTotal: number
  taxMode: TaxMode
  taxLines: InvoiceTaxLineSnapshot[]
  grossReturnAmount: number
  restockingFee: number
  restockingFeeWaived: boolean
  netCreditAmount: number
  priceWarnings: Array<{ name: string; unitPrice: number; catalogPrice: number }>
}

export interface StandaloneJournalBundle {
  recognitionJournal: {
    description: string
    lines: JournalLine[]
  }
  settlementJournal: {
    description: string
    lines: JournalLine[]
  } | null
  inventoryJournal: {
    description: string
    lines: JournalLine[]
  } | null
  storeCreditIssued: number
  allocatedAmount: number
  refundPaidAmount: number
}

export interface StandaloneImpactPreview {
  stockMainDelta: number
  stockQuarantineDelta: number
  noStockChangeQty: number
  dppAmount: number
  taxTotal: number
  taxLines: InvoiceTaxLineSnapshot[]
  grossReturnAmount: number
  restockingFee: number
  netCreditAmount: number
  financialSummary: string
  stockSummary: string
  priceWarnings: Array<{ name: string; unitPrice: number; catalogPrice: number }>
  canSubmit: boolean
  blockingReason: string | null
}

const GUEST_NAMES = new Set([
  '',
  'umum',
  'pelanggan umum',
  'walk-in',
  'walk in',
  'guest',
  'tamu',
  'customer umum'
])

export function isGuestCustomerName(name?: string | null): boolean {
  const normalized = String(name || '').trim().toLowerCase()
  return GUEST_NAMES.has(normalized)
}

/**
 * Variant Cost Price Inheritance (ShapeUp Standard):
 * If owner/admin provides an explicit positive override, use it;
 * otherwise prefer positive variant cost_price, falling back to parent product cost_price.
 */
export function resolveEffectiveUnitCost(params: {
  variantCost?: number | null
  parentCost?: number | null
  overrideCost?: number | null
}): number {
  const override = Number(params.overrideCost)
  if (Number.isFinite(override) && override > 0) return round(override)
  const vCost = Number(params.variantCost)
  if (Number.isFinite(vCost) && vCost > 0) return round(vCost)
  const pCost = Number(params.parentCost)
  if (Number.isFinite(pCost) && pCost > 0) return round(pCost)
  return 0
}

export function validateBalancedJournalLines(lines: JournalLine[], label: string): void {
  if (lines.length === 0) return
  let debit = 0
  let credit = 0
  for (const l of lines) {
    if (!l.account_id) {
      throw new Error(`JOURNAL_MISSING_ACCOUNT (${label}): account_id kosong`)
    }
    debit += Number(l.debit || 0)
    credit += Number(l.credit || 0)
  }
  if (Math.abs(debit - credit) > 0.5) {
    throw new Error(`JOURNAL_UNBALANCED (${label}): debit ${debit} !== credit ${credit}`)
  }
}

export function calculateStandaloneReturnTotals(params: {
  items: StandaloneReturnItemInput[]
  reasonCode: string
  restockingFeeInput?: number
  availableTaxes?: BusinessTaxRate[]
  selectedTaxIds?: string[]
  taxMode?: TaxMode
}): StandaloneTotalsResult {
  const {
    items,
    reasonCode,
    restockingFeeInput = 0,
    availableTaxes = [],
    selectedTaxIds = [],
    taxMode = 'exclusive'
  } = params
  const reasonMeta = RMA_REASON_MAP[reasonCode]
  const waiveFee = Boolean(reasonMeta?.waiveFee)

  let rawLineTotal = 0
  const priceWarnings: Array<{ name: string; unitPrice: number; catalogPrice: number }> = []

  const computedItems: StandaloneComputedItem[] = items
    .filter((it) => Number(it.qty) > 0)
    .map((it) => {
      const qty = Math.max(0, Number(it.qty) || 0)
      const unitPrice = Math.max(0, round(Number(it.unitPrice) || 0))
      const lineRefund = round(qty * unitPrice)
      const catalogPrice =
        it.catalogPrice !== undefined && it.catalogPrice !== null
          ? Math.max(0, round(Number(it.catalogPrice) || 0))
          : null
      const priceExceedsCatalog = catalogPrice !== null && catalogPrice > 0 && unitPrice > catalogPrice

      if (priceExceedsCatalog && catalogPrice !== null) {
        priceWarnings.push({
          name: it.variantName ? `${it.name} - ${it.variantName}` : it.name,
          unitPrice,
          catalogPrice
        })
      }

      rawLineTotal += lineRefund
      return {
        ...it,
        qty,
        unitPrice,
        lineRefund,
        effectiveUnitCost: Math.max(0, round(Number(it.unitCost) || 0)),
        priceExceedsCatalog
      }
    })

  // Optional Sales Tax (PPN) reversal via Single Pure Tax Engine (lib/taxEngine.ts)
  const salesTaxesOnly = availableTaxes.filter((t) => t.tax_type === 'sales_tax')
  const activeSelectedTaxIds = selectedTaxIds.filter((id) =>
    salesTaxesOnly.some((t) => t.id === id)
  )

  let dppAmount = rawLineTotal
  let taxTotal = 0
  let taxLines: InvoiceTaxLineSnapshot[] = []
  let grossReturnAmount = rawLineTotal

  if (computedItems.length > 0 && activeSelectedTaxIds.length > 0) {
    const taxCalc = calculateInvoiceTaxes({
      items: computedItems.map((it) => ({
        price: it.unitPrice,
        quantity: it.qty,
        discount: 0,
        tax_ids: activeSelectedTaxIds
      })),
      availableTaxes: salesTaxesOnly,
      taxMode
    })
    dppAmount = taxCalc.netRevenueSubtotal
    taxTotal = taxCalc.salesTaxTotal
    taxLines = taxCalc.taxLines.filter((l) => l.tax_type === 'sales_tax' && l.tax_amount > 0)
    grossReturnAmount = dppAmount + taxTotal
  }

  const rawFee = waiveFee ? 0 : Math.max(0, round(Number(restockingFeeInput) || 0))
  const restockingFee = Math.min(rawFee, grossReturnAmount)
  const netCreditAmount = Math.max(0, grossReturnAmount - restockingFee)

  return {
    items: computedItems,
    dppAmount,
    taxTotal,
    taxMode,
    taxLines,
    grossReturnAmount,
    restockingFee,
    restockingFeeWaived: waiveFee && Number(restockingFeeInput) > 0,
    netCreditAmount,
    priceWarnings
  }
}

export function buildStandaloneReturnJournals(params: {
  rmaNumber: string
  customerName: string
  totals: StandaloneTotalsResult
  settlement: StandaloneSettlementInput
  accounts: Pick<
    AccountIds,
    | 'salesReturns'
    | 'otherIncome'
    | 'storeCredit'
    | 'receivable'
    | 'inventory'
    | 'quarantineInventory'
    | 'returnLoss'
    | 'payable'
    | 'cogs'
  > & { salesTaxPayable?: string }
}): StandaloneJournalBundle {
  const { rmaNumber, customerName, totals, settlement, accounts } = params
  const { dppAmount, taxLines, grossReturnAmount, restockingFee, netCreditAmount } = totals

  const recognitionLines: JournalLine[] = []
  let settlementJournal: { description: string; lines: JournalLine[] } | null = null
  let storeCreditIssued = 0
  let allocatedAmount = 0
  let refundPaidAmount = 0

  if (grossReturnAmount > 0) {
    // 1. Recognition Journal (ALWAYS contains 'Retur' for Cash Basis compatibility)
    if (dppAmount > 0) {
      recognitionLines.push({
        account_id: accounts.salesReturns,
        debit: dppAmount,
        credit: 0
      })
    }

    // Reverse PPN Keluaran (201200 or validated business tax account_id) for PKP returns
    for (const tl of taxLines) {
      if (tl.tax_amount > 0) {
        const taxAccId = tl.account_id || accounts.salesTaxPayable || accounts.salesReturns
        recognitionLines.push({
          account_id: taxAccId,
          debit: round(tl.tax_amount),
          credit: 0
        })
      }
    }

    if (restockingFee > 0) {
      recognitionLines.push({
        account_id: accounts.otherIncome,
        debit: 0,
        credit: restockingFee
      })
    }

    if (settlement.method === 'refund' && settlement.isGuest) {
      // Guest / Walk-in: NEVER touch 202000 Saldo Kredit Pelanggan; credit Kas/Bank directly
      if (netCreditAmount > 0) {
        recognitionLines.push({
          account_id: settlement.refundAccountId,
          debit: 0,
          credit: netCreditAmount
        })
        refundPaidAmount = netCreditAmount
      }
    } else {
      // Registered customer: book liability to 202000 Saldo Kredit Pelanggan first (PSAK 115)
      if (netCreditAmount > 0) {
        recognitionLines.push({
          account_id: accounts.storeCredit,
          debit: 0,
          credit: netCreditAmount
        })
        storeCreditIssued = netCreditAmount
      }

      if (settlement.method === 'apply_other_invoice' && netCreditAmount > 0) {
        const maxAlloc =
          typeof settlement.targetOrderOutstanding === 'number' &&
          settlement.targetOrderOutstanding > 0
            ? Math.min(netCreditAmount, round(settlement.targetOrderOutstanding))
            : netCreditAmount

        allocatedAmount = Math.max(0, maxAlloc)
        if (allocatedAmount > 0) {
          const targetLabel = settlement.targetOrderNumber
            ? `#${settlement.targetOrderNumber}`
            : settlement.targetOrderId
          // CRITICAL Cash Basis Keyword Guard: NO 'Retur', 'Refund', 'Pembayaran', or 'Pembatalan'
          const allocLines: JournalLine[] = [
            { account_id: accounts.storeCredit, debit: allocatedAmount, credit: 0 },
            { account_id: accounts.receivable, debit: 0, credit: allocatedAmount }
          ]
          validateBalancedJournalLines(allocLines, 'StandaloneAllocation')
          settlementJournal = {
            description: `Alokasi Saldo Kredit dari ${rmaNumber} ke ${targetLabel} (${customerName})`,
            lines: allocLines
          }
        }
      } else if (settlement.method === 'refund' && netCreditAmount > 0) {
        refundPaidAmount = netCreditAmount
        const refundLines: JournalLine[] = [
          { account_id: accounts.storeCredit, debit: refundPaidAmount, credit: 0 },
          { account_id: settlement.refundAccountId, debit: 0, credit: refundPaidAmount }
        ]
        validateBalancedJournalLines(refundLines, 'StandaloneRefund')
        settlementJournal = {
          description: `Pencairan Saldo Kredit ${rmaNumber} (${customerName})`,
          lines: refundLines
        }
      }
    }
  }

  validateBalancedJournalLines(recognitionLines, 'StandaloneRecognition')

  // 2. Inventory & COGS Journal — Single Data Owner via buildDispositionInventoryLines()
  // Only tracked items with restock / quarantine / writeoff participate; 'no_return' yields 0 lines.
  const trackedPhysicalItems = totals.items
    .filter((it) => it.trackStock && it.disposition !== 'no_return' && it.effectiveUnitCost > 0)
    .map((it) => ({
      qty: it.qty,
      unitCost: it.effectiveUnitCost,
      disposition: it.disposition
    }))

  const invLines = buildDispositionInventoryLines({
    items: trackedPhysicalItems,
    accounts: {
      inventory: accounts.inventory,
      quarantineInventory: accounts.quarantineInventory,
      returnLoss: accounts.returnLoss,
      payable: accounts.payable,
      cogs: accounts.cogs
    },
    exchangeCost: 0
  })

  validateBalancedJournalLines(invLines, 'StandaloneInventory')

  return {
    recognitionJournal: {
      description: `Retur Penjualan Mandiri ${rmaNumber} (${customerName})`,
      lines: recognitionLines
    },
    settlementJournal,
    inventoryJournal:
      invLines.length > 0
        ? {
            description: `Pemulihan Persediaan Retur Mandiri ${rmaNumber}`,
            lines: invLines
          }
        : null,
    storeCreditIssued,
    allocatedAmount,
    refundPaidAmount
  }
}

export function buildStandaloneImpactPreview(params: {
  items: StandaloneReturnItemInput[]
  reasonCode: string
  reasonNote: string
  restockingFeeInput?: number
  availableTaxes?: BusinessTaxRate[]
  selectedTaxIds?: string[]
  taxMode?: TaxMode
  customerName: string
  isGuest: boolean
  settlementMethod: 'store_credit' | 'apply_other_invoice' | 'refund'
  targetOrderNumber?: string | null
  targetOrderOutstanding?: number | null
  refundAccountName?: string | null
}): StandaloneImpactPreview {
  const totals = calculateStandaloneReturnTotals({
    items: params.items,
    reasonCode: params.reasonCode,
    restockingFeeInput: params.restockingFeeInput,
    availableTaxes: params.availableTaxes,
    selectedTaxIds: params.selectedTaxIds,
    taxMode: params.taxMode
  })

  let stockMainDelta = 0
  let stockQuarantineDelta = 0
  let noStockChangeQty = 0

  for (const it of totals.items) {
    if (!it.trackStock || it.disposition === 'writeoff' || it.disposition === 'no_return') {
      noStockChangeQty += it.qty
    } else if (it.disposition === 'restock') {
      stockMainDelta += it.qty
    } else if (it.disposition === 'quarantine') {
      stockQuarantineDelta += it.qty
    }
  }

  const stockParts: string[] = []
  if (stockMainDelta > 0) stockParts.push(`+${stockMainDelta} masuk Rak Utama`)
  if (stockQuarantineDelta > 0) stockParts.push(`+${stockQuarantineDelta} masuk Karantina QC`)
  if (noStockChangeQty > 0 && stockParts.length === 0) {
    stockParts.push('0 perubahan stok gudang (rusak / tidak dikembalikan)')
  }
  const stockSummary = stockParts.length > 0 ? stockParts.join(' • ') : 'Belum ada item'

  const fmt = (n: number) =>
    new Intl.NumberFormat('id-ID', {
      style: 'currency',
      currency: 'IDR',
      maximumFractionDigits: 0
    }).format(round(n))

  let financialSummary = ''
  if (params.settlementMethod === 'store_credit') {
    financialSummary = `Saldo Belanja ${params.customerName || 'Pelanggan'} bertambah ${fmt(totals.netCreditAmount)}`
  } else if (params.settlementMethod === 'apply_other_invoice') {
    const out = Number(params.targetOrderOutstanding || 0)
    const alloc = out > 0 ? Math.min(totals.netCreditAmount, out) : totals.netCreditAmount
    const rem = Math.max(0, totals.netCreditAmount - alloc)
    financialSummary = `Potong tagihan ${params.targetOrderNumber ? `#${params.targetOrderNumber}` : 'nota lain'} sebesar ${fmt(alloc)}${rem > 0 ? ` (sisa ${fmt(rem)} jadi Saldo Pelanggan)` : ''}`
  } else {
    financialSummary = `Pengembalian dana ${fmt(totals.netCreditAmount)} dari ${params.refundAccountName || 'Kas / Bank terpilih'}`
  }
  if (totals.taxTotal > 0) {
    financialSummary += ` (termasuk PPN ${fmt(totals.taxTotal)})`
  }

  let blockingReason: string | null = null
  if (totals.items.length === 0) {
    blockingReason = 'Tambahkan minimal 1 barang yang diretur.'
  } else if (totals.grossReturnAmount <= 0) {
    blockingReason = 'Nilai retur harus lebih besar dari Rp 0.'
  } else if (params.reasonNote.trim().length < 5) {
    blockingReason = 'Catatan/alasan retur wajib diisi minimal 5 karakter untuk jejak audit.'
  } else if (params.isGuest && params.settlementMethod !== 'refund') {
    blockingReason = 'Pilih nama pelanggan terdaftar untuk menyimpan saldo atau memotong tagihan nota lain.'
  }

  return {
    stockMainDelta,
    stockQuarantineDelta,
    noStockChangeQty,
    dppAmount: totals.dppAmount,
    taxTotal: totals.taxTotal,
    taxLines: totals.taxLines,
    grossReturnAmount: totals.grossReturnAmount,
    restockingFee: totals.restockingFee,
    netCreditAmount: totals.netCreditAmount,
    financialSummary,
    stockSummary,
    priceWarnings: totals.priceWarnings,
    canSubmit: blockingReason === null,
    blockingReason
  }
}
