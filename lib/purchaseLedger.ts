import { SupabaseClient } from '@supabase/supabase-js'
import { ensureExpenseAccounts } from '@/lib/expenseLedger'
import {
  BusinessTaxRate,
  calculatePurchaseTaxes,
  PurchaseTaxLineSnapshot,
  resolvePurchaseItemNetUnitPrice,
  TaxMode,
  validateBalancedJournalLines
} from '@/lib/taxEngine'
import {
  filterValidBusinessAccountIds,
  getOrSeedBusinessTaxes
} from '@/lib/taxServerHelper'
import { isUuid } from '@/lib/utils'
import { getLocalDateString } from '@/lib/timeUtils'

export type PurchaseItemInput = {
  product_id?: string
  variant_id?: string | null
  name: string
  quantity: number
  price: number
  discount?: number
  tax_ids?: string[]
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
  supplier_reference?: unknown
  payment_terms?: unknown
  notes?: unknown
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
  supplier_reference: string | null
  payment_terms: string
  notes: string | null
  tax_mode: TaxMode
  tax_creditable: boolean
  tax_total: number
  tax_lines: PurchaseTaxLineSnapshot[]
  journal_lines: PurchaseJournalLine[]
  physical_items_aggregated: Array<{
    product_id: string
    variant_id: string | null
    qty: number
    net_cost: number
  }>
  cogs_account_id?: string | null
  inventory_account_id?: string | null
  payment_journal_lines: PurchaseJournalLine[]
  payment_method_account_id: string | null
  move_timestamp: string
}

/**
 * Format YYYY-MM-DD (or fallback date) into DDMMYYYY for purchase document numbering.
 */
function formatPurchaseDatePart(dateStr: string): string {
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
 * Generate the next collision-free purchase number in `PUR-DDMMYYYY-xxx` format
 * scoped to the business and document date.
 */
export async function generateNextPurchaseNumber(
  businessId: string,
  dateStr: string,
  supabase: SupabaseClient
): Promise<string> {
  const datePart = formatPurchaseDatePart(dateStr)
  const prefix = `PUR-${datePart}-`

  const { data: matches } = await supabase
    .from('purchases')
    .select('purchase_number')
    .eq('business_id', businessId)
    .like('purchase_number', `${prefix}%`)

  let maxSeq = 0
  for (const row of matches || []) {
    const numStr = String(row.purchase_number || '').trim()
    if (!numStr.startsWith(prefix)) continue
    const suffix = numStr.slice(prefix.length)
    if (!/^\d+$/.test(suffix)) continue
    const n = parseInt(suffix, 10)
    if (Number.isFinite(n) && n > maxSeq && n < 10000000) {
      maxSeq = n
    }
  }

  return `${prefix}${String(maxSeq + 1).padStart(3, '0')}`
}

/**
 * Centralized validation, tax calculation, WAC cost allocation (excluding creditable input VAT),
 * and strictly balanced journal line builder for Purchase Create & Edit Semi-Modular ACID RPCs.
 */
export async function preparePurchaseLedgerData(
  input: PurchaseLedgerInput,
  businessId: string,
  supabase: SupabaseClient,
  options?: { useInTransitAccount?: boolean }
): Promise<
  | { ok: true; data: PreparedPurchaseLedger }
  | { ok: false; error: string; status: number }
> {
  let purchaseNumber = typeof input.purchase_number === 'string' ? input.purchase_number.trim() : ''
  const dateStr = typeof input.date === 'string' ? input.date.trim() : ''
  const rawItems = Array.isArray(input.items) ? input.items : []

  if (!dateStr || rawItems.length === 0) {
    return { ok: false, error: 'Missing required fields', status: 400 }
  }

  // Auto-generate collision-free purchase number (PUR-DDMMYYYY-xxx) when left blank
  if (!purchaseNumber) {
    purchaseNumber = await generateNextPurchaseNumber(businessId, dateStr, supabase)
  }

  const sanitizedItems: PurchaseItemInput[] = rawItems.map((raw: Record<string, unknown>) => ({
    product_id: isUuid(raw?.product_id) ? (raw.product_id as string) : undefined,
    variant_id: isUuid(raw?.variant_id) ? (raw.variant_id as string) : null,
    name: typeof raw?.name === 'string' ? raw.name.trim() : '',
    quantity: Math.max(0, Number(raw?.quantity) || 0),
    price: Math.max(0, Number(raw?.price) || 0),
    discount: Math.max(0, Math.round(Number(raw?.discount) || 0)),
    ...(Array.isArray(raw?.tax_ids)
      ? { tax_ids: Array.from(new Set(raw.tax_ids.filter((id): id is string => isUuid(id)))) }
      : {}),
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
  const supplierReference = typeof input.supplier_reference === 'string' && input.supplier_reference.trim()
    ? input.supplier_reference.trim()
    : null
  const paymentTerms = typeof input.payment_terms === 'string' && input.payment_terms.trim()
    ? input.payment_terms.trim()
    : 'custom'
  const notes = typeof input.notes === 'string' && input.notes.trim()
    ? input.notes.trim()
    : null
  const paymentMethodAccountId = isUuid(input.payment_method_account_id) ? input.payment_method_account_id : null

  const selectedTaxIds = Array.isArray(input.tax_ids)
    ? Array.from(new Set(input.tax_ids.filter((id): id is string => isUuid(id))))
    : []
  const hasAnyTaxSelected =
    selectedTaxIds.length > 0 ||
    sanitizedItems.some(i => Array.isArray(i.tax_ids) && i.tax_ids.length > 0)
  const taxMode: TaxMode = input.tax_mode === 'inclusive' ? 'inclusive' : 'exclusive'
  const explicitTaxCreditable =
    typeof input.tax_creditable === 'boolean' ? input.tax_creditable : undefined

  const [accountMap, availableTaxes, bizTaxFlags] = await Promise.all([
    ensureExpenseAccounts(businessId, supabase),
    hasAnyTaxSelected
      ? getOrSeedBusinessTaxes(businessId, supabase)
      : Promise.resolve([] as BusinessTaxRate[]),
    hasAnyTaxSelected && explicitTaxCreditable === undefined
      ? supabase.from('businesses').select('is_pkp').eq('id', businessId).maybeSingle()
      : Promise.resolve({ data: null })
  ])
  const taxCreditable =
    explicitTaxCreditable !== undefined ? explicitTaxCreditable : Boolean(bizTaxFlags?.data?.is_pkp)

  const accHutang = accountMap['201000']
  const accPersediaan = options?.useInTransitAccount ? (accountMap['102200'] || accountMap['102000']) : accountMap['102000']
  const accBeban = accountMap['503000']
  const accPrepaidTax = accountMap['105100']
  const accTaxPayable = accountMap['201200']

  if (!accHutang || !accPersediaan || !accBeban) {
    return { ok: false, error: 'Required accounting accounts could not be resolved', status: 500 }
  }

  let physicalSubtotal = 0
  let serviceSubtotal = 0
  for (const item of sanitizedItems) {
    const lineTotal = Math.max(0, Math.round(item.price * item.quantity) - (item.discount || 0))
    if (item.is_physical) {
      physicalSubtotal += lineTotal
    } else {
      serviceSubtotal += lineTotal
    }
  }

  const subtotal = Math.round(physicalSubtotal + serviceSubtotal)
  const rawDiscount = Math.max(0, Math.round(Number(input.discount_amount) || 0))
  const discount = Math.min(rawDiscount, subtotal)
  const fees = Math.max(0, Math.round(Number(input.other_fees) || 0))
  const taxableBase = Math.max(0, subtotal - discount)

  const taxCalc = calculatePurchaseTaxes({
    baseAmount: taxableBase,
    items: sanitizedItems,
    availableTaxes,
    selectedTaxIds,
    taxMode,
    taxCreditable,
    otherFees: fees,
    invoiceDiscount: discount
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

  const validCustomTaxAccounts = await filterValidBusinessAccountIds(
    businessId,
    taxCalc.taxLines.map(l => l.account_id),
    supabase
  )

  const stampedTaxLines: PurchaseTaxLineSnapshot[] = taxCalc.taxLines.map(line => {
    if (line.tax_type === 'withholding_tax') {
      const targetAcc =
        line.account_id && validCustomTaxAccounts.has(line.account_id)
          ? line.account_id
          : (accTaxPayable || null)
      return { ...line, account_id: targetAcc }
    }
    const targetVatAcc =
      line.is_creditable
        ? (line.account_id && validCustomTaxAccounts.has(line.account_id)
            ? line.account_id
            : (accPrepaidTax || null))
        : null
    return {
      ...line,
      account_id: targetVatAcc
    }
  })

  const journalLines: PurchaseJournalLine[] = []
  if (netPhysicalDebit > 0) {
    journalLines.push({ account_id: accPersediaan, debit: netPhysicalDebit, credit: 0 })
  }
  if (netServiceDebit > 0) {
    journalLines.push({ account_id: accBeban, debit: netServiceDebit, credit: 0 })
  }

  // Group creditable input VAT & withholding tax by configured purchase_account_id
  const vatDebitByAccount = new Map<string, number>()
  const whtCreditByAccount = new Map<string, number>()
  for (const sLine of stampedTaxLines) {
    if (sLine.tax_amount <= 0 || !sLine.account_id) continue
    if (sLine.tax_type === 'sales_tax' && sLine.is_creditable) {
      vatDebitByAccount.set(sLine.account_id, (vatDebitByAccount.get(sLine.account_id) || 0) + sLine.tax_amount)
    } else if (sLine.tax_type === 'withholding_tax') {
      whtCreditByAccount.set(sLine.account_id, (whtCreditByAccount.get(sLine.account_id) || 0) + sLine.tax_amount)
    }
  }
  for (const [accId, amt] of vatDebitByAccount.entries()) {
    if (amt > 0) journalLines.push({ account_id: accId, debit: amt, credit: 0 })
  }
  for (const [accId, amt] of whtCreditByAccount.entries()) {
    if (amt > 0) journalLines.push({ account_id: accId, debit: 0, credit: amt })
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

  // Aggregate physical items by (product_id, variant_id) and distribute netPhysicalDebit with 1-rupiah remainder guard
  // so SUM(stock_moves net_cost) === GL 102000 debit strictly.
  const aggMap = new Map<string, { product_id: string; variant_id: string | null; totalQty: number; rawSubtotal: number }>()
  for (const item of sanitizedItems) {
    if (!item.is_physical || !item.product_id) continue
    const vId = item.variant_id || null
    const aggKey = vId ? `${item.product_id}_${vId}` : item.product_id
    const existing = aggMap.get(aggKey) || { product_id: item.product_id, variant_id: vId, totalQty: 0, rawSubtotal: 0 }
    const netLine = Math.max(0, Math.round(item.quantity * item.price) - (item.discount || 0))
    aggMap.set(aggKey, {
      product_id: item.product_id,
      variant_id: vId,
      totalQty: existing.totalQty + item.quantity,
      rawSubtotal: existing.rawSubtotal + netLine
    })
  }

  const aggEntries = Array.from(aggMap.values()).map(agg => ({
    product_id: agg.product_id,
    variant_id: agg.variant_id,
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
      supplier_reference: supplierReference,
      payment_terms: paymentTerms,
      notes,
      tax_mode: taxMode,
      tax_creditable: taxCreditable,
      tax_total: taxCalc.netTaxTotal,
      tax_lines: stampedTaxLines,
      journal_lines: journalLines,
      physical_items_aggregated: aggEntries.map(e => ({
        product_id: e.product_id,
        variant_id: e.variant_id,
        qty: e.qty,
        net_cost: e.net_cost
      })),
      cogs_account_id: accountMap['501000'] || null,
      inventory_account_id: accountMap['102000'] || null,
      payment_journal_lines: payJournalLines,
      payment_method_account_id: paymentMethodAccountId,
      move_timestamp: moveTimestamp
    }
  }
}


export type ReceiveItemInput = {
  purchase_item_id: string
  quantity: number
}

export async function preparePurchaseReceiptLedgerData(
  params: {
    purchaseId: string
    receivedDate: string
    receiptNumber?: string | null
    notes?: string | null
    attachmentUrl?: string | null
    items: ReceiveItemInput[]
  },
  businessId: string,
  supabase: SupabaseClient
): Promise<
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; error: string; status: number }
> {
  const { purchaseId, receivedDate, receiptNumber, notes, attachmentUrl, items } = params
  if (!isUuid(purchaseId) || !receivedDate || !Array.isArray(items) || items.length === 0) {
    return { ok: false, error: 'Data penerimaan barang tidak valid', status: 400 }
  }

  const [{ data: purchase, error: pErr }, { data: pItems, error: piErr }, accountMap] = await Promise.all([
    supabase
      .from('purchases')
      .select('id, transaction_id, subtotal, discount_amount, other_fees, grand_total, tax_total, document_status, items_json')
      .eq('id', purchaseId)
      .eq('business_id', businessId)
      .single(),
    supabase
      .from('purchase_items')
      .select('id, product_id, variant_id, description, quantity, unit_price, qty_received, is_physical, sort_order')
      .eq('purchase_id', purchaseId)
      .eq('business_id', businessId),
    ensureExpenseAccounts(businessId, supabase)
  ])

  if (pErr || !purchase) return { ok: false, error: 'Pembelian tidak ditemukan', status: 404 }
  if (purchase.document_status !== 'ordered') {
    return { ok: false, error: 'Hanya pembelian berstatus Dipesan yang dapat menerima barang', status: 400 }
  }
  if (piErr || !pItems) return { ok: false, error: 'Gagal memuat item pembelian', status: 500 }

  const accHutang = accountMap['201000']
  const accPersediaan = accountMap['102000']
  const accInTransit = accountMap['102200']
  const accBeban = accountMap['503000']
  if (!accHutang || !accPersediaan || !accBeban) {
    return { ok: false, error: 'Akun akuntansi wajib belum tersedia', status: 500 }
  }

  const itemMap = new Map(pItems.map(i => [i.id, i]))
  const validLines: { purchase_item_id: string; product_id: string | null; variant_id: string | null; quantity: number; unit_cost: number; line_raw: number; is_physical: boolean }[] = []
  let physRaw = 0
  let svcRaw = 0

  for (const reqItem of items) {
    if (!isUuid(reqItem.purchase_item_id)) continue
    const qty = Math.max(0, Number(reqItem.quantity) || 0)
    if (qty <= 0) continue
    const dbItem = itemMap.get(reqItem.purchase_item_id)
    if (!dbItem) return { ok: false, error: 'Item pembelian tidak ditemukan', status: 400 }
    const remaining = Math.max(0, Number(dbItem.quantity) - Number(dbItem.qty_received))
    if (qty > remaining) {
      return { ok: false, error: `Jumlah diterima melebihi sisa pesanan untuk ${dbItem.description}`, status: 400 }
    }
    const netUnitPrice = resolvePurchaseItemNetUnitPrice(dbItem, purchase.items_json)
    const lineVal = qty * netUnitPrice
    if (dbItem.is_physical) physRaw += lineVal
    else svcRaw += lineVal
    validLines.push({
      purchase_item_id: dbItem.id,
      product_id: dbItem.product_id,
      variant_id: isUuid(dbItem.variant_id) ? dbItem.variant_id : null,
      quantity: qty,
      unit_cost: Math.round(netUnitPrice),
      line_raw: lineVal,
      is_physical: Boolean(dbItem.is_physical)
    })
  }

  if (validLines.length === 0) {
    return { ok: false, error: 'Masukkan minimal 1 barang dengan jumlah > 0', status: 400 }
  }

  const journalLines: PurchaseJournalLine[] = []
  let physDebit = 0
  let svcDebit = 0

  if (purchase.transaction_id && accInTransit) {
    // Payable (201000), PPN Masukan (105100), & In-Transit (102200) were already posted on Simpan & Pesan.
    // Query exact GL debit on 102200 (or legacy 102100) from purchase.transaction_id and prior posted receipts
    // so creditable PPN NEVER leaks into 102000/WAC and 102200 clears to exact Rp 0 on final receipt.
    const accLegacyQuarantine = accountMap['102100']
    const transitAccountIds = [accInTransit, accLegacyQuarantine].filter((id): id is string => Boolean(id))

    const [{ data: mainLines }, { data: prevReceipts }] = await Promise.all([
      supabase
        .from('journal_lines')
        .select('account_id, debit')
        .eq('transaction_id', purchase.transaction_id)
        .in('account_id', transitAccountIds),
      supabase
        .from('purchase_receipts')
        .select('transaction_id')
        .eq('purchase_id', purchaseId)
        .eq('business_id', businessId)
        .eq('status', 'posted')
    ])

    let activeTransitAccId = accInTransit
    let totalInTransitDebited = 0
    for (const ml of mainLines || []) {
      const d = Number(ml.debit || 0)
      if (d > 0) {
        totalInTransitDebited += d
        activeTransitAccId = ml.account_id
      }
    }

    let alreadyReclassified = 0
    const prevTxIds = (prevReceipts || []).map(r => r.transaction_id).filter((id): id is string => Boolean(id))
    if (prevTxIds.length > 0) {
      const { data: prevLines } = await supabase
        .from('journal_lines')
        .select('credit')
        .in('transaction_id', prevTxIds)
        .eq('account_id', activeTransitAccId)
      for (const pl of prevLines || []) {
        alreadyReclassified += Number(pl.credit || 0)
      }
    }

    const remainingInTransit = Math.max(0, Math.round(totalInTransitDebited - alreadyReclassified))
    const totalOrderPhysRaw = pItems.reduce(
      (s, it) => s + (it.is_physical ? Number(it.quantity) * resolvePurchaseItemNetUnitPrice(it, purchase.items_json) : 0),
      0
    )
    const recvByItem = new Map(validLines.map(l => [l.purchase_item_id, l.quantity]))
    const isFinalPhysicalReceipt = pItems.every(
      it => !it.is_physical || Number(it.qty_received) + (recvByItem.get(it.id) || 0) >= Number(it.quantity)
    )

    if (physRaw > 0 && remainingInTransit > 0) {
      physDebit = isFinalPhysicalReceipt
        ? remainingInTransit
        : Math.min(remainingInTransit, Math.round((totalInTransitDebited * physRaw) / Math.max(1, totalOrderPhysRaw)))
    }

    if (physDebit > 0) {
      journalLines.push({ account_id: accPersediaan, debit: physDebit, credit: 0 })
      journalLines.push({ account_id: activeTransitAccId, debit: 0, credit: physDebit })
    }
  } else {
    // Legacy order without prior order journal: recognize Inventory/Expense & AP on receipt
    const orderSubtotal = Math.max(1, Number(purchase.subtotal) || (physRaw + svcRaw))
    const receivedSubtotal = physRaw + svcRaw
    const ratio = Math.min(1, receivedSubtotal / orderSubtotal)
    const receivedTotal = Math.round(Number(purchase.grand_total) * ratio)
    if (receivedSubtotal > 0) {
      physDebit = Math.round((receivedTotal * physRaw) / receivedSubtotal)
      svcDebit = receivedTotal - physDebit
    }
    if (physDebit > 0) journalLines.push({ account_id: accPersediaan, debit: physDebit, credit: 0 })
    if (svcDebit > 0) journalLines.push({ account_id: accBeban, debit: svcDebit, credit: 0 })
    if (receivedTotal > 0) journalLines.push({ account_id: accHutang, debit: 0, credit: receivedTotal })
  }

  if (journalLines.length > 0) {
    const check = validateBalancedJournalLines(journalLines)
    if (!check.balanced) {
      return { ok: false, error: `Jurnal penerimaan tidak seimbang (selisih Rp ${check.diff})`, status: 500 }
    }
  }

  const aggMap = new Map<string, { product_id: string; variant_id: string | null; qty: number; raw: number }>()
  for (const l of validLines) {
    if (!l.is_physical || !l.product_id) continue
    const vId = l.variant_id || null
    const aggKey = vId ? `${l.product_id}_${vId}` : l.product_id
    const prev = aggMap.get(aggKey) || { product_id: l.product_id, variant_id: vId, qty: 0, raw: 0 }
    aggMap.set(aggKey, { product_id: l.product_id, variant_id: vId, qty: prev.qty + l.quantity, raw: prev.raw + l.line_raw })
  }
  const aggEntries = Array.from(aggMap.values()).map(a => ({
    product_id: a.product_id,
    variant_id: a.variant_id,
    qty: a.qty,
    raw: a.raw,
    net_cost: 0
  }))
  if (aggEntries.length > 0 && physDebit > 0) {
    let allocated = 0
    let maxIdx = 0
    for (let i = 0; i < aggEntries.length; i++) {
      const share = physRaw > 0 ? Math.round((physDebit * aggEntries[i].raw) / physRaw) : Math.round(physDebit / aggEntries.length)
      aggEntries[i].net_cost = share
      allocated += share
      if (aggEntries[i].raw > aggEntries[maxIdx].raw) maxIdx = i
    }
    const rem = physDebit - allocated
    if (rem !== 0) aggEntries[maxIdx].net_cost = Math.max(0, aggEntries[maxIdx].net_cost + rem)
  }

  return {
    ok: true,
    data: {
      business_id: businessId,
      purchase_id: purchaseId,
      received_date: receivedDate,
      receipt_number: receiptNumber || null,
      notes: notes || null,
      attachment_url: attachmentUrl || null,
      items: validLines.map(l => ({ purchase_item_id: l.purchase_item_id, quantity: l.quantity, unit_cost: l.unit_cost })),
      journal_lines: journalLines,
      physical_items_aggregated: aggEntries.map(e => ({
        product_id: e.product_id,
        variant_id: e.variant_id,
        qty: e.qty,
        net_cost: e.net_cost
      })),
      cogs_account_id: accountMap['501000'] || null,
      inventory_account_id: accountMap['102000'] || null,
      move_timestamp: new Date().toISOString()
    }
  }
}
