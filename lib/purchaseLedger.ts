import { SupabaseClient } from '@supabase/supabase-js'
import { ensureExpenseAccounts } from '@/lib/expenseLedger'
import {
  BusinessTaxRate,
  calculatePurchaseTaxes,
  PurchaseTaxLineSnapshot,
  TaxMode,
  validateBalancedJournalLines
} from '@/lib/taxEngine'
import { getOrSeedBusinessTaxes } from '@/lib/taxServerHelper'
import { isUuid } from '@/lib/utils'

export type PurchaseItemInput = {
  product_id?: string
  variant_id?: string | null
  name: string
  quantity: number
  price: number
  is_physical: boolean
}

export type PurchaseLedgerInput = {
  supplier_id?: unknown
  purchase_number?: unknown
  date?: unknown
  due_date?: unknown
  items?: unknown
  discount_amount?: unknown
  other_fees?: unknown
  amount_paid?: unknown
  payment_method_account_id?: unknown
  attachment_url?: unknown
  tax_ids?: unknown
  tax_mode?: unknown
  tax_creditable?: unknown
}

export type PurchaseJournalLine = {
  account_id: string
  debit: number
  credit: number
}

export type PreparedPurchaseLedger = {
  business_id: string
  supplier_id: string | null
  purchase_number: string
  date: string
  due_date: string | null
  subtotal: number
  discount_amount: number
  other_fees: number
  grand_total: number
  amount_paid: number
  payment_status: 'unpaid' | 'partial' | 'paid'
  items_json: PurchaseItemInput[]
  attachment_url: string | null
  tax_mode: TaxMode
  tax_creditable: boolean
  tax_total: number
  tax_lines: PurchaseTaxLineSnapshot[]
  journal_lines: PurchaseJournalLine[]
  physical_items_aggregated: Array<{
    product_id: string
    qty: number
    net_cost: number
  }>
  payment_journal_lines: PurchaseJournalLine[]
  payment_method_account_id: string | null
  move_timestamp: string
}

/**
 * Centralized validation, tax calculation, WAC cost allocation (excluding creditable input VAT),
 * and strictly balanced journal line builder for Purchase Create & Edit Semi-Modular ACID RPCs.
 */
export async function preparePurchaseLedgerData(
  input: PurchaseLedgerInput,
  businessId: string,
  supabase: SupabaseClient
): Promise<
  | { ok: true; data: PreparedPurchaseLedger }
  | { ok: false; error: string; status: number }
> {
  const purchaseNumber = typeof input.purchase_number === 'string' ? input.purchase_number.trim() : ''
  const dateStr = typeof input.date === 'string' ? input.date.trim() : ''
  const rawItems = Array.isArray(input.items) ? input.items : []

  if (!purchaseNumber || !dateStr || rawItems.length === 0) {
    return { ok: false, error: 'Missing required fields', status: 400 }
  }

  const sanitizedItems: PurchaseItemInput[] = rawItems.map((raw: any) => ({
    product_id: isUuid(raw?.product_id) ? raw.product_id : undefined,
    variant_id: isUuid(raw?.variant_id) ? raw.variant_id : null,
    name: typeof raw?.name === 'string' ? raw.name.trim() : '',
    quantity: Math.max(0, Number(raw?.quantity) || 0),
    price: Math.max(0, Number(raw?.price) || 0),
    is_physical: raw?.is_physical !== false
  }))

  if (sanitizedItems.some(i => !i.name || i.quantity <= 0 || i.price < 0)) {
    return { ok: false, error: 'Item pembelian tidak valid (nama dan jumlah wajib valid)', status: 400 }
  }

  const supplierId = isUuid(input.supplier_id) ? input.supplier_id : null
  const dueDate = typeof input.due_date === 'string' && input.due_date.trim() ? input.due_date.trim() : null
  const attachmentUrl = typeof input.attachment_url === 'string' && input.attachment_url.trim()
    ? input.attachment_url.trim()
    : null
  const paymentMethodAccountId = isUuid(input.payment_method_account_id) ? input.payment_method_account_id : null

  const selectedTaxIds = Array.isArray(input.tax_ids)
    ? Array.from(new Set(input.tax_ids.filter((id): id is string => isUuid(id))))
    : []
  const taxMode: TaxMode = input.tax_mode === 'inclusive' ? 'inclusive' : 'exclusive'
  const taxCreditable = input.tax_creditable !== false

  const [accountMap, availableTaxes] = await Promise.all([
    ensureExpenseAccounts(businessId, supabase),
    selectedTaxIds.length > 0
      ? getOrSeedBusinessTaxes(businessId, supabase)
      : Promise.resolve([] as BusinessTaxRate[])
  ])

  const accHutang = accountMap['201000']
  const accPersediaan = accountMap['102000']
  const accBeban = accountMap['503000']
  const accPrepaidTax = accountMap['105100']
  const accTaxPayable = accountMap['201200']

  if (!accHutang || !accPersediaan || !accBeban) {
    return { ok: false, error: 'Required accounting accounts could not be resolved', status: 500 }
  }

  let physicalSubtotal = 0
  let serviceSubtotal = 0
  for (const item of sanitizedItems) {
    const lineTotal = item.price * item.quantity
    if (item.is_physical) {
      physicalSubtotal += lineTotal
    } else {
      serviceSubtotal += lineTotal
    }
  }

  const subtotal = Math.round(physicalSubtotal + serviceSubtotal)
  const discount = Math.max(0, Math.round(Number(input.discount_amount) || 0))
  const fees = Math.max(0, Math.round(Number(input.other_fees) || 0))
  const taxableBase = Math.max(0, subtotal - discount)

  const taxCalc = calculatePurchaseTaxes({
    baseAmount: taxableBase,
    availableTaxes,
    selectedTaxIds,
    taxMode,
    taxCreditable,
    otherFees: fees
  })

  if (taxCalc.rawGrandTotalBeforeClamp < 0) {
    return {
      ok: false,
      error: 'Total potongan pajak tidak boleh melebihi total tagihan pembelian.',
      status: 400
    }
  }

  if (taxCalc.creditableInputVatTotal > 0 && !accPrepaidTax) {
    return { ok: false, error: 'Akun Pajak Dibayar di Muka (105100) belum tersedia.', status: 500 }
  }
  if (taxCalc.withholdingTaxTotal > 0 && !accTaxPayable) {
    return { ok: false, error: 'Akun Hutang Pajak (201200) belum tersedia.', status: 500 }
  }

  const grandTotal = taxCalc.grandTotal
  const paidAmt = Math.max(0, Math.round(Number(input.amount_paid) || 0))

  if (paidAmt > 0 && !paymentMethodAccountId) {
    return { ok: false, error: 'Payment method is required for initial payment', status: 400 }
  }
  if (paidAmt > grandTotal) {
    return { ok: false, error: 'Jumlah uang muka / pembayaran awal melebihi total tagihan.', status: 400 }
  }

  const paymentStatus: 'unpaid' | 'partial' | 'paid' =
    paidAmt === 0 ? 'unpaid' : (paidAmt >= grandTotal ? 'paid' : 'partial')

  // Distribute costPool (DPP + non-creditable VAT + fees) cleanly in integer IDR.
  // Creditable PPN Masukan (105100) is NEVER added to Persediaan (102000) or WAC HPP!
  const costPool = taxCalc.costBaseTotal
  const rawTotal = physicalSubtotal + serviceSubtotal
  let netPhysicalDebit = 0
  let netServiceDebit = 0

  if (rawTotal > 0) {
    if (physicalSubtotal > 0 && serviceSubtotal > 0) {
      netPhysicalDebit = Math.round((costPool * physicalSubtotal) / rawTotal)
      netServiceDebit = costPool - netPhysicalDebit
    } else if (physicalSubtotal > 0) {
      netPhysicalDebit = costPool
      netServiceDebit = 0
    } else {
      netPhysicalDebit = 0
      netServiceDebit = costPool
    }
  } else if (costPool > 0) {
    if (sanitizedItems.some(i => i.is_physical)) {
      netPhysicalDebit = costPool
    } else {
      netServiceDebit = costPool
    }
  }

  const stampedTaxLines: PurchaseTaxLineSnapshot[] = taxCalc.taxLines.map(line => {
    if (line.tax_type === 'withholding_tax') {
      return { ...line, account_id: accTaxPayable || null }
    }
    return {
      ...line,
      account_id: line.is_creditable ? (accPrepaidTax || null) : null
    }
  })

  const journalLines: PurchaseJournalLine[] = []
  if (netPhysicalDebit > 0) {
    journalLines.push({ account_id: accPersediaan, debit: netPhysicalDebit, credit: 0 })
  }
  if (netServiceDebit > 0) {
    journalLines.push({ account_id: accBeban, debit: netServiceDebit, credit: 0 })
  }
  if (taxCalc.creditableInputVatTotal > 0 && accPrepaidTax) {
    journalLines.push({ account_id: accPrepaidTax, debit: taxCalc.creditableInputVatTotal, credit: 0 })
  }
  if (taxCalc.withholdingTaxTotal > 0 && accTaxPayable) {
    journalLines.push({ account_id: accTaxPayable, debit: 0, credit: taxCalc.withholdingTaxTotal })
  }
  if (grandTotal > 0) {
    journalLines.push({ account_id: accHutang, debit: 0, credit: grandTotal })
  }

  const balanceCheck = validateBalancedJournalLines(journalLines)
  if (!balanceCheck.balanced) {
    return {
      ok: false,
      error: `Jurnal pembelian tidak seimbang (selisih Rp ${balanceCheck.diff})`,
      status: 500
    }
  }

  // Aggregate physical items by product_id and distribute netPhysicalDebit with 1-rupiah remainder guard
  // so SUM(stock_moves net_cost) === GL 102000 debit strictly.
  const aggMap = new Map<string, { totalQty: number; rawSubtotal: number }>()
  for (const item of sanitizedItems) {
    if (!item.is_physical || !item.product_id) continue
    const existing = aggMap.get(item.product_id) || { totalQty: 0, rawSubtotal: 0 }
    aggMap.set(item.product_id, {
      totalQty: existing.totalQty + item.quantity,
      rawSubtotal: existing.rawSubtotal + (item.quantity * item.price)
    })
  }

  const aggEntries = Array.from(aggMap.entries()).map(([product_id, agg]) => ({
    product_id,
    qty: agg.totalQty,
    rawSubtotal: agg.rawSubtotal,
    net_cost: 0
  }))

  if (aggEntries.length > 0 && netPhysicalDebit > 0) {
    const totalPhysRaw = aggEntries.reduce((s, e) => s + e.rawSubtotal, 0)
    let allocatedSum = 0
    let maxIdx = 0

    for (let i = 0; i < aggEntries.length; i++) {
      const share = totalPhysRaw > 0
        ? Math.round((netPhysicalDebit * aggEntries[i].rawSubtotal) / totalPhysRaw)
        : Math.round(netPhysicalDebit / aggEntries.length)
      aggEntries[i].net_cost = share
      allocatedSum += share
      if (
        aggEntries[i].rawSubtotal > aggEntries[maxIdx].rawSubtotal ||
        (aggEntries[i].rawSubtotal === aggEntries[maxIdx].rawSubtotal && aggEntries[i].qty > aggEntries[maxIdx].qty)
      ) {
        maxIdx = i
      }
    }

    const remainder = netPhysicalDebit - allocatedSum
    if (remainder !== 0) {
      aggEntries[maxIdx].net_cost = Math.max(0, aggEntries[maxIdx].net_cost + remainder)
    }
  }

  const moveTimestamp =
    dateStr.length === 10 && dateStr === new Date().toISOString().split('T')[0]
      ? new Date().toISOString()
      : (dateStr.includes('T') ? dateStr : `${dateStr}T16:59:59.000Z`)

  const payJournalLines: PurchaseJournalLine[] =
    paidAmt > 0 && paymentMethodAccountId
      ? [
          { account_id: accHutang, debit: paidAmt, credit: 0 },
          { account_id: paymentMethodAccountId, debit: 0, credit: paidAmt }
        ]
      : []

  if (payJournalLines.length > 0) {
    const payCheck = validateBalancedJournalLines(payJournalLines)
    if (!payCheck.balanced) {
      return {
        ok: false,
        error: `Jurnal pembayaran awal tidak seimbang (selisih Rp ${payCheck.diff})`,
        status: 500
      }
    }
  }

  return {
    ok: true,
    data: {
      business_id: businessId,
      supplier_id: supplierId,
      purchase_number: purchaseNumber,
      date: dateStr,
      due_date: dueDate,
      subtotal,
      discount_amount: discount,
      other_fees: fees,
      grand_total: grandTotal,
      amount_paid: paidAmt,
      payment_status: paymentStatus,
      items_json: sanitizedItems,
      attachment_url: attachmentUrl,
      tax_mode: taxMode,
      tax_creditable: taxCreditable,
      tax_total: taxCalc.netTaxTotal,
      tax_lines: stampedTaxLines,
      journal_lines: journalLines,
      physical_items_aggregated: aggEntries.map(e => ({
        product_id: e.product_id,
        qty: e.qty,
        net_cost: e.net_cost
      })),
      payment_journal_lines: payJournalLines,
      payment_method_account_id: paymentMethodAccountId,
      move_timestamp: moveTimestamp
    }
  }
}

