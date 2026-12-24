import { SupabaseClient } from '@supabase/supabase-js'
import { ensureExpenseAccounts } from '@/lib/expenseLedger'
import { resolvePurchaseItemNetUnitPrice, validateBalancedJournalLines } from '@/lib/taxEngine'
import { getLocalDateString } from '@/lib/timeUtils'
import { isUuid } from '@/lib/utils'
import type { PurchaseJournalLine } from '@/lib/purchaseLedger'

export type PurchaseReturnSettlementMethod =
  | 'reduce_payable'
  | 'cash_refund'
  | 'supplier_credit'

export type PurchaseReturnItemInput = {
  purchase_item_id: string
  quantity: number
}

export type PurchaseReturnInput = {
  return_date?: unknown
  settlement_method?: unknown
  refund_account_id?: unknown
  include_tax?: unknown
  tax_return_number?: unknown
  reason?: unknown
  notes?: unknown
  allow_negative_stock?: unknown
  items?: unknown
}

export type PreparedPurchaseReturnLedger = {
  business_id: string
  purchase_id: string
  contact_id: string | null
  return_number: string
  tax_return_number: string | null
  return_date: string
  settlement_method: PurchaseReturnSettlementMethod
  refund_account_id: string | null
  include_tax: boolean
  subtotal: number
  tax_amount: number
  total: number
  payable_reduced_amount: number
  cash_refund_amount: number
  supplier_credit_amount: number
  reason: string | null
  notes: string | null
  allow_negative_stock: boolean
  move_timestamp: string
  items: Array<{
    purchase_item_id: string
    product_id: string | null
    variant_id: string | null
    quantity: number
    unit_cost: number
    tax_amount: number
    line_total: number
    wac_at_return: number
  }>
  physical_items_aggregated: Array<{
    product_id: string
    variant_id: string | null
    qty: number
    inventory_credit: number
  }>
  journal_lines: PurchaseJournalLine[]
}

function formatReturnDatePart(dateStr: string): string {
  const isoMatch = /^(\d{4})-(\d{2})-(\d{2})/.exec(dateStr.trim())
  if (isoMatch) {
    return `${isoMatch[3]}${isoMatch[2]}${isoMatch[1]}`
  }
  const parsed = new Date(dateStr)
  const localYmd = Number.isNaN(parsed.getTime())
    ? getLocalDateString(new Date())
    : getLocalDateString(parsed)
  const [year, month, day] = localYmd.split('-')
  return `${day}${month}${year}`
}

/**
 * Generate the next collision-free purchase return number in `PR-DDMMYYYY-xxx` format.
 */
export async function generateNextPurchaseReturnNumber(
  businessId: string,
  dateStr: string,
  supabase: SupabaseClient
): Promise<string> {
  const datePart = formatReturnDatePart(dateStr)
  const prefix = `PR-${datePart}-`

  const { data: matches } = await supabase
    .from('purchase_returns')
    .select('return_number')
    .eq('business_id', businessId)
    .like('return_number', `${prefix}%`)

  let maxSeq = 0
  for (const row of matches || []) {
    const num = String((row as { return_number?: string }).return_number || '')
    if (!num.startsWith(prefix)) continue
    const suffix = num.slice(prefix.length)
    const seq = parseInt(suffix, 10)
    if (Number.isFinite(seq) && seq > maxSeq) {
      maxSeq = seq
    }
  }

  return `${prefix}${String(maxSeq + 1).padStart(3, '0')}`
}

/**
 * Single Source of Truth for Purchase Return valuation, tax reversal (Nota Retur),
 * WAC inventory reduction, variance posting (502000), and settlement allocation.
 */
export async function preparePurchaseReturnLedgerData(
  businessId: string,
  purchaseId: string,
  input: PurchaseReturnInput,
  supabase: SupabaseClient
): Promise<
  | { ok: true; data: PreparedPurchaseReturnLedger }
  | { ok: false; error: string; status: number }
> {
  const settlementMethod = String(input.settlement_method || '').trim() as PurchaseReturnSettlementMethod
  if (!['reduce_payable', 'cash_refund', 'supplier_credit'].includes(settlementMethod)) {
    return { ok: false, error: 'Metode penyelesaian retur tidak valid.', status: 400 }
  }

  const returnDate =
    typeof input.return_date === 'string' && /^\d{4}-\d{2}-\d{2}/.test(input.return_date.trim())
      ? input.return_date.trim().slice(0, 10)
      : getLocalDateString(new Date())

  const refundAccountId = isUuid(input.refund_account_id) ? input.refund_account_id : null
  const rawItems = Array.isArray(input.items) ? input.items : []
  const requestedItems: PurchaseReturnItemInput[] = rawItems
    .map(raw => {
      const r = raw as Record<string, unknown>
      return {
        purchase_item_id: isUuid(r.purchase_item_id) ? r.purchase_item_id : '',
        quantity: Number(r.quantity) || 0
      }
    })
    .filter(i => i.purchase_item_id && i.quantity > 0)

  if (requestedItems.length === 0) {
    return { ok: false, error: 'Pilih minimal 1 barang dengan jumlah retur > 0.', status: 400 }
  }

  // Parallel reads: purchase, items, GL payable balance, accounts
  const [purchaseRes, itemsRes, glRes, accountMap] = await Promise.all([
    supabase
      .from('purchases')
      .select(
        'id, business_id, supplier_id, purchase_number, document_status, receipt_status, subtotal, discount_amount, other_fees, grand_total, amount_paid, returned_payable_amount, tax_mode, tax_creditable, tax_total, items_json'
      )
      .eq('id', purchaseId)
      .eq('business_id', businessId)
      .maybeSingle(),
    supabase
      .from('purchase_items')
      .select('id, product_id, variant_id, description, quantity, unit_price, qty_received, qty_returned, is_physical, sort_order')
      .eq('purchase_id', purchaseId)
      .eq('business_id', businessId),
    supabase
      .from('v_purchase_ledger_balances')
      .select('gl_payable_balance')
      .eq('purchase_id', purchaseId)
      .eq('business_id', businessId)
      .maybeSingle(),
    ensureExpenseAccounts(businessId, supabase)
  ])

  if (purchaseRes.error || !purchaseRes.data) {
    return { ok: false, error: 'Data pembelian tidak ditemukan.', status: 404 }
  }
  const purchase = purchaseRes.data

  if ((purchase.document_status || 'ordered') !== 'ordered') {
    return { ok: false, error: 'Hanya pembelian berstatus Pesanan (Ordered) yang dapat diretur.', status: 400 }
  }
  if ((purchase.receipt_status || 'full') === 'none') {
    return { ok: false, error: 'Belum ada barang yang diterima pada pembelian ini.', status: 400 }
  }
  if (itemsRes.error || !itemsRes.data) {
    return { ok: false, error: 'Gagal memuat item pembelian.', status: 500 }
  }

  const accHutang = accountMap['201000']
  const accPersediaan = accountMap['102000']
  const accBeban = accountMap['503000']
  const accInventoryAdj = accountMap['502000'] || accountMap['503000']
  const accPrepaidTax = accountMap['105100']
  const accSupplierCredit = accountMap['105200'] || accountMap['201000']

  if (!accHutang || !accPersediaan || !accBeban || !accInventoryAdj) {
    return { ok: false, error: 'Akun akuntansi wajib (201000/102000/502000/503000) belum tersedia.', status: 500 }
  }

  // Resolve contact_id for Phase 3 readiness & supplier_credits
  let contactId: string | null = null
  if (purchase.supplier_id) {
    const { data: contactRow } = await supabase
      .from('contacts')
      .select('id')
      .eq('business_id', businessId)
      .eq('legacy_supplier_id', purchase.supplier_id)
      .maybeSingle()
    contactId = contactRow?.id || null
  }

  const itemMap = new Map(itemsRes.data.map(it => [it.id, it]))
  const productIds = Array.from(
    new Set(
      requestedItems
        .map(r => itemMap.get(r.purchase_item_id)?.product_id)
        .filter((id): id is string => Boolean(id))
    )
  )

  const productMap = new Map<string, { stock_quantity: number; cost_price: number; name: string }>()
  if (productIds.length > 0) {
    const { data: prodRows } = await supabase
      .from('products')
      .select('id, stock_quantity, cost_price, name')
      .eq('business_id', businessId)
      .in('id', productIds)
    for (const p of prodRows || []) {
      productMap.set(p.id, {
        stock_quantity: Number(p.stock_quantity || 0),
        cost_price: Number(p.cost_price || 0),
        name: String(p.name || '')
      })
    }
  }

  // Validate requested quantities & compute discount/tax ratios
  const purchaseSubtotal = Number(purchase.subtotal || 0)
  const purchaseDiscount = Number(purchase.discount_amount || 0)
  const netGoodsBase = Math.max(0, purchaseSubtotal - purchaseDiscount)
  const discountRatio = purchaseSubtotal > 0 ? netGoodsBase / purchaseSubtotal : 1
  const purchaseTaxTotal = Number(purchase.tax_total || 0)
  const isTaxCreditable = purchase.tax_creditable !== false
  const hasCreditableTax = purchaseTaxTotal > 0 && isTaxCreditable && Boolean(accPrepaidTax)
  const includeTax = hasCreditableTax ? input.include_tax !== false : false
  const taxMode = (purchase.tax_mode || 'exclusive') as 'exclusive' | 'inclusive'

  // Tax ratio per unit of net goods base
  let taxPerDppRatio = 0
  if (includeTax && netGoodsBase > 0 && purchaseTaxTotal > 0) {
    if (taxMode === 'inclusive') {
      const dppTotal = Math.max(1, netGoodsBase - purchaseTaxTotal)
      taxPerDppRatio = purchaseTaxTotal / dppTotal
    } else {
      taxPerDppRatio = purchaseTaxTotal / netGoodsBase
    }
  }

  const allowNegativeStock = Boolean(input.allow_negative_stock)
  const preparedItems: PreparedPurchaseReturnLedger['items'] = []
  const physicalMap = new Map<string, { product_id: string; variant_id: string | null; qty: number; wac: number; stock: number }>()

  let returnSubtotal = 0
  let returnTaxTotal = 0
  let physicalReturnCost = 0
  let serviceReturnCost = 0

  for (const reqItem of requestedItems) {
    const pi = itemMap.get(reqItem.purchase_item_id)
    if (!pi) {
      return { ok: false, error: 'Item pembelian tidak ditemukan.', status: 404 }
    }
    const maxReturnable = Math.max(0, Number(pi.qty_received || 0) - Number(pi.qty_returned || 0))
    if (reqItem.quantity > maxReturnable + 1e-9) {
      return {
        ok: false,
        error: `Jumlah retur "${pi.description}" (${reqItem.quantity}) melebihi sisa yang dapat diretur (${maxReturnable}).`,
        status: 400
      }
    }

    const netUnitPrice = resolvePurchaseItemNetUnitPrice(pi, purchase.items_json)
    const grossLineNet = netUnitPrice * discountRatio * reqItem.quantity
    let itemDpp = 0
    let itemTax = 0

    if (includeTax && taxPerDppRatio > 0) {
      if (taxMode === 'inclusive') {
        itemDpp = Math.round(grossLineNet / (1 + taxPerDppRatio))
        itemTax = Math.round(grossLineNet - itemDpp)
      } else {
        itemDpp = Math.round(grossLineNet)
        itemTax = Math.round(grossLineNet * taxPerDppRatio)
      }
    } else if (!isTaxCreditable && purchaseTaxTotal > 0 && taxMode === 'exclusive' && netGoodsBase > 0) {
      // Non-creditable VAT was capitalized into item cost at purchase
      const nonCredRatio = purchaseTaxTotal / netGoodsBase
      itemDpp = Math.round(grossLineNet * (1 + nonCredRatio))
      itemTax = 0
    } else {
      itemDpp = Math.round(grossLineNet)
      itemTax = 0
    }

    const itemTotal = itemDpp + itemTax
    const unitCost = reqItem.quantity > 0 ? Math.round(itemDpp / reqItem.quantity) : 0
    returnSubtotal += itemDpp
    returnTaxTotal += itemTax

    let wacAtReturn = 0
    if (pi.is_physical && pi.product_id) {
      physicalReturnCost += itemDpp
      const prod = productMap.get(pi.product_id)
      wacAtReturn = prod ? prod.cost_price : unitCost
      const aggKey = `${pi.product_id}::${pi.variant_id || ''}`
      const existing = physicalMap.get(aggKey)
      if (existing) {
        existing.qty += reqItem.quantity
      } else {
        physicalMap.set(aggKey, {
          product_id: pi.product_id,
          variant_id: pi.variant_id || null,
          qty: reqItem.quantity,
          wac: wacAtReturn,
          stock: prod ? prod.stock_quantity : 0
        })
      }
    } else {
      serviceReturnCost += itemDpp
    }

    preparedItems.push({
      purchase_item_id: pi.id,
      product_id: pi.product_id || null,
      variant_id: pi.variant_id || null,
      quantity: reqItem.quantity,
      unit_cost: unitCost,
      tax_amount: itemTax,
      line_total: itemTotal,
      wac_at_return: wacAtReturn
    })
  }

  // Validate stock & compute inventory credit at current WAC
  const physicalItemsAggregated: PreparedPurchaseReturnLedger['physical_items_aggregated'] = []
  let totalInventoryCredit = 0

  for (const agg of physicalMap.values()) {
    if (!allowNegativeStock && agg.stock < agg.qty) {
      const prodName = productMap.get(agg.product_id)?.name || 'Produk'
      return {
        ok: false,
        error: `Stok gudang "${prodName}" tidak mencukupi untuk retur (tersedia: ${agg.stock}, diminta: ${agg.qty}).`,
        status: 400
      }
    }
    const invCredit = Math.round(agg.qty * agg.wac)
    totalInventoryCredit += invCredit
    physicalItemsAggregated.push({
      product_id: agg.product_id,
      variant_id: agg.variant_id,
      qty: agg.qty,
      inventory_credit: invCredit
    })
  }

  const returnTotal = returnSubtotal + returnTaxTotal
  if (returnTotal <= 0) {
    return { ok: false, error: 'Total nilai retur harus lebih dari Rp 0.', status: 400 }
  }

  // Settlement allocation (AP-aware)
  const glPayableBalance =
    glRes.data && glRes.data.gl_payable_balance !== null && glRes.data.gl_payable_balance !== undefined
      ? Math.max(0, Number(glRes.data.gl_payable_balance))
      : Math.max(
          0,
          Number(purchase.grand_total || 0) -
            Number(purchase.amount_paid || 0) -
            Number(purchase.returned_payable_amount || 0)
        )

  let payableReducedAmount = 0
  let cashRefundAmount = 0
  let supplierCreditAmount = 0

  if (settlementMethod === 'reduce_payable') {
    if (glPayableBalance <= 0.01) {
      return {
        ok: false,
        error: 'Tagihan pembelian sudah lunas. Pilih Refund Kas/Bank atau Kredit Pemasok.',
        status: 400
      }
    }
    payableReducedAmount = Math.min(returnTotal, Math.round(glPayableBalance))
    const excess = returnTotal - payableReducedAmount
    if (excess > 0) {
      if (refundAccountId) {
        cashRefundAmount = excess
      } else if (contactId) {
        supplierCreditAmount = excess
      } else {
        return {
          ok: false,
          error: `Nilai retur (${returnTotal.toLocaleString('id-ID')}) melebihi sisa hutang (${payableReducedAmount.toLocaleString('id-ID')}). Pilih akun kas/bank untuk selisihnya.`,
          status: 400
        }
      }
    }
  } else if (settlementMethod === 'cash_refund') {
    if (!refundAccountId) {
      return { ok: false, error: 'Pilih rekening Kas / Bank penerima dana refund.', status: 400 }
    }
    cashRefundAmount = returnTotal
  } else if (settlementMethod === 'supplier_credit') {
    if (!contactId) {
      return {
        ok: false,
        error: 'Kontak pemasok belum tersinkron di daftar Kontak. Gunakan Potong Hutang atau Refund Kas/Bank.',
        status: 400
      }
    }
    supplierCreditAmount = returnTotal
  }

  // Validate refundAccountId belongs to this business if cashRefundAmount > 0
  if (cashRefundAmount > 0 && refundAccountId) {
    const { data: accCheck } = await supabase
      .from('accounts')
      .select('id')
      .eq('id', refundAccountId)
      .eq('business_id', businessId)
      .maybeSingle()
    if (!accCheck) {
      return { ok: false, error: 'Akun Kas / Bank penerima tidak valid untuk bisnis ini.', status: 400 }
    }
  }

  // Build balanced double-entry journal lines
  const journalLines: PurchaseJournalLine[] = []
  if (payableReducedAmount > 0) {
    journalLines.push({ account_id: accHutang, debit: payableReducedAmount, credit: 0 })
  }
  if (cashRefundAmount > 0 && refundAccountId) {
    journalLines.push({ account_id: refundAccountId, debit: cashRefundAmount, credit: 0 })
  }
  if (supplierCreditAmount > 0) {
    journalLines.push({ account_id: accSupplierCredit, debit: supplierCreditAmount, credit: 0 })
  }

  if (totalInventoryCredit > 0) {
    journalLines.push({ account_id: accPersediaan, debit: 0, credit: totalInventoryCredit })
  }
  if (serviceReturnCost > 0) {
    journalLines.push({ account_id: accBeban, debit: 0, credit: serviceReturnCost })
  }
  if (returnTaxTotal > 0 && accPrepaidTax) {
    journalLines.push({ account_id: accPrepaidTax, debit: 0, credit: returnTaxTotal })
  }

  // Reconcile any difference between original purchase item cost and current WAC via 502000
  const wacVariance = totalInventoryCredit - physicalReturnCost
  if (wacVariance > 0) {
    // Inventory credited at higher WAC than original cost -> Dr 502000
    journalLines.push({ account_id: accInventoryAdj, debit: wacVariance, credit: 0 })
  } else if (wacVariance < 0) {
    // Inventory credited at lower WAC than original cost -> Cr 502000
    journalLines.push({ account_id: accInventoryAdj, debit: 0, credit: Math.abs(wacVariance) })
  }

  try {
    validateBalancedJournalLines(journalLines)
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Jurnal retur tidak seimbang.'
    return { ok: false, error: message, status: 500 }
  }

  const returnNumber = await generateNextPurchaseReturnNumber(businessId, returnDate, supabase)
  const todayLocal = getLocalDateString(new Date())
  const moveTimestamp =
    returnDate === todayLocal ? new Date().toISOString() : `${returnDate}T16:59:59.000Z`

  return {
    ok: true,
    data: {
      business_id: businessId,
      purchase_id: purchaseId,
      contact_id: contactId,
      return_number: returnNumber,
      tax_return_number:
        typeof input.tax_return_number === 'string' && input.tax_return_number.trim()
          ? input.tax_return_number.trim()
          : null,
      return_date: returnDate,
      settlement_method: settlementMethod,
      refund_account_id: refundAccountId,
      include_tax: includeTax,
      subtotal: returnSubtotal,
      tax_amount: returnTaxTotal,
      total: returnTotal,
      payable_reduced_amount: payableReducedAmount,
      cash_refund_amount: cashRefundAmount,
      supplier_credit_amount: supplierCreditAmount,
      reason: typeof input.reason === 'string' && input.reason.trim() ? input.reason.trim() : null,
      notes: typeof input.notes === 'string' && input.notes.trim() ? input.notes.trim() : null,
      allow_negative_stock: allowNegativeStock,
      move_timestamp: moveTimestamp,
      items: preparedItems,
      physical_items_aggregated: physicalItemsAggregated,
      journal_lines: journalLines
    }
  }
}

