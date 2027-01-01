import type { SupabaseClient } from '@supabase/supabase-js'
import {
  ApprovalMode,
  ExchangeItemInput,
  RefundMethod,
  ReturnDisposition,
  ReturnError,
  ReturnPolicy,
  ReturnQuote,
  ReturnRequestItem,
  ReturnableLine,
  SettlementLine,
  RETURN_REASON_MAP
} from './types'
import {
  AccountIds,
  buildRefundLines,
  buildReturnJournal,
  computeReturnableLines,
  finalizeSettlement,
  generateReturnNumber,
  groupTenders,
  isUuid,
  PaymentRow,
  PreviousReturnItem,
  quoteReturn,
  TenderGroup
} from './engine'
import { getReturnPolicy } from './settings'
import { validatePinFormat, verifyPin } from '@/lib/priceGuard/pinCrypto'
import { getOrCreateDefaultAccounts } from '@/lib/accountHelper'
import { postJournalTransaction } from '@/lib/journalHelper'
import { recordOrderPayment } from '@/lib/paymentLedger'
import { calculateProductsHppBatch, ProductHppResult } from '@/lib/recipeHelper'
import { recordStockMovements, StockMoveInput } from '@/lib/stockLedger'
import { recordCostingInBatch, recordCostingOutBatch } from '@/lib/costing'
import { reversePointsForOrder } from '@/plugins/loyalty/helpers/loyaltyApi'

export interface QuoteReturnParams {
  businessId: string
  orderId: string
  items: ReturnRequestItem[]
  exchangeItems?: ExchangeItemInput[]
  returnMethod?: RefundMethod
  reasonCode?: string
  isStaff?: boolean
  role?: string
}

export interface ExecuteReturnParams extends QuoteReturnParams {
  cashierId: string
  cashierName: string
  currentShiftId?: string | null
  reasonCode: string
  reasonNote?: string
  approverId?: string | null
  approverPin?: string | null
  idempotencyKey?: string
  targetOrderId?: string | null
  paymentIn?: {
    method: string
    accountId?: string | null
    amount: number
    cashReceived?: number
    changeAmount?: number
  }
}

export interface OtherUnpaidOrderSummary {
  id: string
  order_number: string
  grand_total: number
  amount_paid: number
  remaining_balance: number
  payment_status: string
  order_date: string
}

export interface QuoteReturnResult {
  quote: ReturnQuote
  returnableLines: ReturnableLine[]
  policy: ReturnPolicy
  requireApproval: boolean
  approvalReason?: string
  order: any
  accounts: AccountIds
  cashAccountId: string
  exchangeCost: number
  exchangeUnitCostMap: Map<string, number>
  trackedStockProductIds: Set<string>
  tenders: TenderGroup[]
  otherUnpaidOrders: OtherUnpaidOrderSummary[]
  isGuestCustomer: boolean
}

/**
 * Validates, prices, and quotes a return / exchange request without committing mutations.
 */
export async function quoteReturnService(
  params: QuoteReturnParams,
  supabase: SupabaseClient
): Promise<QuoteReturnResult> {
  const { businessId, orderId, items, exchangeItems = [], returnMethod = 'original', reasonCode = 'other', isStaff, role } = params

  if (!isUuid(orderId)) {
    throw new ReturnError('Order ID tidak valid.', 'INVALID_ORDER_ID', 400)
  }

  // 1. Parallel Snapshot Fetch (Order, Payments, Policy, POS Returns, & Active RMAs in 1 RTT)
  const [orderRes, paymentsRes, policy, prItemsRes, rmaItemsRes] = await Promise.all([
    supabase.from('orders').select('*').eq('id', orderId).eq('business_id', businessId).single(),
    supabase.from('order_payments').select('*').eq('order_id', orderId).eq('business_id', businessId),
    getReturnPolicy(businessId, supabase),
    Promise.resolve(
      supabase
        .from('pos_return_items')
        .select('order_item_ref, qty, line_refund')
        .eq('order_id', orderId)
        .eq('business_id', businessId)
    ).catch(() => ({ data: null, error: null })),
    Promise.resolve(
      supabase
        .from('rma_items')
        .select('order_item_ref, qty, line_refund, rma_requests!inner(fulfillment_stage)')
        .eq('order_id', orderId)
        .eq('business_id', businessId)
        .not('rma_requests.fulfillment_stage', 'in', '("rejected","cancelled")')
    ).catch(() => ({ data: null, error: null }))
  ])

  const order = orderRes.data
  if (orderRes.error || !order) {
    throw new ReturnError('Pesanan tidak ditemukan.', 'ORDER_NOT_FOUND', 404)
  }

  if (order.status === 'cancelled') {
    throw new ReturnError('Pesanan sudah dibatalkan sebelumnya dan tidak dapat diretur.', 'ORDER_ALREADY_CANCELLED', 400)
  }

  const paymentRows: PaymentRow[] = (paymentsRes.data || []).map((p: any) => ({
    id: p.id,
    payment_kind: p.payment_kind || 'payment',
    amount: Number(p.amount || 0),
    payment_method: p.payment_method || 'cash',
    payment_method_account_id: p.payment_method_account_id || null,
    created_at: p.created_at
  }))
  const tenders = groupTenders(paymentRows)

  // Policy: Return Window check
  if (policy.return_window_days > 0 && order.order_date_utc) {
    const orderTime = new Date(order.order_date_utc).getTime()
    const diffDays = (Date.now() - orderTime) / (1000 * 60 * 60 * 24)
    if (diffDays > policy.return_window_days) {
      throw new ReturnError(
        `Batas waktu retur telah berakhir (${policy.return_window_days} hari sejak transaksi).`,
        'RETURN_WINDOW_EXPIRED',
        400
      )
    }
  }

  const previousReturns: PreviousReturnItem[] = []
  if (!prItemsRes.error && Array.isArray(prItemsRes.data)) {
    for (const r of prItemsRes.data) {
      previousReturns.push({
        order_item_ref: r.order_item_ref,
        qty: Number(r.qty || 0),
        line_refund: Number(r.line_refund || 0)
      })
    }
  }
  if (!rmaItemsRes.error && Array.isArray(rmaItemsRes.data)) {
    for (const rm of rmaItemsRes.data) {
      previousReturns.push({
        order_item_ref: rm.order_item_ref,
        qty: Number(rm.qty || 0),
        line_refund: Number(rm.line_refund || 0)
      })
    }
  }

  // 3. Compute returnable lines
  const { lines: returnableLines } = computeReturnableLines(order, previousReturns)

  // 4. Validate exchange items, resolve physical/tracked products & accurate unitCost (COGS)
  let exchangeCost = 0
  const validatedExchangeItems: ExchangeItemInput[] = []
  const trackedStockProductIds = new Set<string>()
  const physicalJournalProductIds = new Set<string>()
  const exchangeUnitCostMap = new Map<string, number>()

  const allProductIds = Array.from(
    new Set([
      ...returnableLines.map((l) => l.productId).filter((id): id is string => isUuid(id)),
      ...exchangeItems.map((i) => i.productId).filter((id): id is string => isUuid(id))
    ])
  )
  const allVariantIds = Array.from(
    new Set([
      ...returnableLines.map((l) => l.variantId).filter((id): id is string => isUuid(id)),
      ...exchangeItems.map((i) => i.variantId).filter((id): id is string => isUuid(id))
    ])
  )

  const [productsRes, variantsRes, orderMovesRes, hppMap] = await Promise.all([
    allProductIds.length > 0
      ? supabase
          .from('products')
          .select('id, name, type, stock_type, hpp_type, stock_quantity, cost_price')
          .in('id', allProductIds)
      : Promise.resolve({ data: [] as any[] }),
    allVariantIds.length > 0
      ? supabase
          .from('product_variants')
          .select('id, product_id, name, stock_quantity, cost_price')
          .in('id', allVariantIds)
      : Promise.resolve({ data: [] as any[] }),
    Promise.resolve(
      supabase
        .from('stock_moves')
        .select('product_id, variant_id, unit_cost')
        .eq('business_id', businessId)
        .eq('source_type', 'order')
        .eq('source_id', orderId)
        .eq('type', 'delivery')
    ).catch(() => ({ data: [] as any[] })),
    allProductIds.length > 0
      ? calculateProductsHppBatch(allProductIds, supabase).catch(() => new Map<string, ProductHppResult>())
      : Promise.resolve(new Map<string, ProductHppResult>())
  ])

  const pMap = new Map((productsRes.data || []).map((p: any) => [p.id, p]))
  const vMap = new Map((variantsRes.data || []).map((v: any) => [v.id, v]))
  const orderMoveCostMap = new Map<string, number>()
  for (const m of orderMovesRes.data || []) {
    const cost = Number(m.unit_cost || 0)
    if (cost <= 0 || !m.product_id) continue
    const exactKey = `${m.product_id}|${m.variant_id || ''}`
    if (!orderMoveCostMap.has(exactKey)) orderMoveCostMap.set(exactKey, cost)
    const fallbackKey = `${m.product_id}|`
    if (!orderMoveCostMap.has(fallbackKey)) orderMoveCostMap.set(fallbackKey, cost)
  }

  for (const [, p] of pMap) {
    if (p.stock_type === 'tracked') {
      trackedStockProductIds.add(p.id)
    }
    if ((p.type || 'physical') === 'physical') {
      physicalJournalProductIds.add(p.id)
    }
  }

  const resolveProductUnitCost = (
    productId: string | null | undefined,
    variantId: string | null | undefined,
    includeOrderMoves: boolean
  ): number => {
    if (!productId) return 0
    if (includeOrderMoves) {
      const moveCost =
        orderMoveCostMap.get(`${productId}|${variantId || ''}`) ||
        orderMoveCostMap.get(`${productId}|`) ||
        0
      if (moveCost > 0) return moveCost
    }
    if (variantId && vMap.has(variantId)) {
      const varCost = Number(vMap.get(variantId)?.cost_price || 0)
      if (varCost > 0) return varCost
    }
    const prod = pMap.get(productId)
    const recipeHpp = hppMap.get(productId)
    if (recipeHpp && recipeHpp.unitHpp > 0 && (prod?.hpp_type === 'variable' || Number(prod?.cost_price || 0) <= 0)) {
      return Number(recipeHpp.unitHpp)
    }
    const prodCost = Number(prod?.cost_price || 0)
    if (prodCost > 0) return prodCost
    return recipeHpp && recipeHpp.unitHpp > 0 ? Number(recipeHpp.unitHpp) : 0
  }

  for (const line of returnableLines) {
    if (line.unitCost <= 0 && line.productId) {
      const resolvedCost = resolveProductUnitCost(line.productId, line.variantId, true)
      if (resolvedCost > 0) {
        line.unitCost = resolvedCost
      }
    }
  }

  if (exchangeItems.length > 0) {
    for (const ex of exchangeItems) {
      const p = pMap.get(ex.productId)
      if (!p) {
        throw new ReturnError(`Produk pengganti "${ex.name}" tidak ditemukan.`, 'PRODUCT_NOT_FOUND', 400)
      }

      const qty = Math.abs(Number(ex.quantity || 1))
      if (qty <= 0) continue

      if (p.stock_type === 'tracked') {
        trackedStockProductIds.add(p.id)
        if (ex.variantId && vMap.has(ex.variantId)) {
          const v = vMap.get(ex.variantId)
          if (v.stock_quantity < qty) {
            throw new ReturnError(
              `Stok varian "${v.name || v.title || 'Varian'}" tidak mencukupi (Tersedia: ${v.stock_quantity}, Dibutuhkan: ${qty}).`,
              'INSUFFICIENT_STOCK',
              400
            )
          }
        } else if (p.stock_quantity < qty) {
          throw new ReturnError(
            `Stok produk "${p.name}" tidak mencukupi (Tersedia: ${p.stock_quantity}, Dibutuhkan: ${qty}).`,
            'INSUFFICIENT_STOCK',
            400
          )
        }
      }
      if ((p.type || 'physical') === 'physical') {
        physicalJournalProductIds.add(p.id)
      }

      const isPhysical = (p.type || 'physical') === 'physical'
      const unitCost = isPhysical ? resolveProductUnitCost(ex.productId, ex.variantId, false) : 0
      exchangeCost += unitCost * qty
      exchangeUnitCostMap.set(`${ex.productId}|${ex.variantId || ''}`, unitCost)

      validatedExchangeItems.push({
        productId: ex.productId,
        variantId: ex.variantId || null,
        name: ex.name || p.name,
        variantName: ex.variantName || null,
        quantity: qty,
        unitPrice: Math.round(Number(ex.unitPrice || 0))
      })
    }
  }

  // 5. Quote return lines
  const quote: ReturnQuote = items.length > 0
    ? quoteReturn({
        lines: returnableLines,
        request: items,
        reasonCode,
        policy,
        order: {
          grand_total: Number(order.grand_total || 0),
          amount_paid: Number(order.amount_paid || 0)
        },
        exchange: validatedExchangeItems,
        trackedProductIds: physicalJournalProductIds
      })
    : {
        items: [],
        grossRefund: 0,
        restockingFee: 0,
        creditValue: 0,
        exchangeTotal: 0,
        newGrandTotal: Number(order.grand_total || 0),
        paidBefore: Number(order.amount_paid || 0),
        dueBefore: Math.max(0, Number(order.grand_total || 0) - Number(order.amount_paid || 0)),
        refundOut: 0,
        shortfall: 0,
        dueAfter: 0,
        isFull: false,
        returnStatus: order.return_status || 'none',
        hasExchange: false
      }

  // 6. Chart of Accounts resolution
  const accountMap = await getOrCreateDefaultAccounts(businessId, supabase)
  const accounts: AccountIds = {
    salesReturns: accountMap['401100'] || accountMap['401000'],
    sales: accountMap['401000'],
    otherIncome: accountMap['403000'] || accountMap['402000'] || accountMap['401000'],
    receivable: accountMap['103000'],
    inventory: accountMap['102000'],
    quarantineInventory: accountMap['102100'] || accountMap['102000'],
    returnLoss: accountMap['502100'] || accountMap['502000'],
    cogs: accountMap['501000'],
    cashDefault: accountMap['101000'],
    bankDefault: accountMap['101200'],
    storeCredit: accountMap['202000'] || accountMap['201000']
  }

  // 7. Approval Requirement check
  let requireApproval = false
  let approvalReason = ''

  if (policy.approval_mode === 'always') {
    requireApproval = true
    approvalReason = 'Kebijakan toko mewajibkan persetujuan Manajer untuk setiap retur.'
  } else if (policy.approval_mode === 'above_amount' && quote.creditValue >= policy.approval_threshold) {
    requireApproval = true
    approvalReason = `Nilai retur (Rp ${quote.creditValue.toLocaleString('id-ID')}) melebihi batas otorisasi (Rp ${policy.approval_threshold.toLocaleString('id-ID')}).`
  } else if (policy.approval_mode === 'non_admin') {
    const isOwnerOrAdmin = role === 'admin' || !isStaff
    if (!isOwnerOrAdmin) {
      requireApproval = true
      approvalReason = 'Staf kasir memerlukan otorisasi Manajer/Admin untuk memproses retur.'
    }
  }

  // 8. Other unpaid/partial orders for same registered customer (for cross-invoice AR offset)
  let otherUnpaidOrders: OtherUnpaidOrderSummary[] = []
  let isGuestCustomer = !isUuid(order.customer_id)
  if (isUuid(order.customer_id)) {
    const [custRes, unpaidRes] = await Promise.all([
      supabase
        .from('customers')
        .select('name')
        .eq('id', order.customer_id)
        .eq('business_id', businessId)
        .maybeSingle(),
      supabase
        .from('orders')
        .select('id, order_number, grand_total, amount_paid, payment_status, order_date')
        .eq('business_id', businessId)
        .eq('customer_id', order.customer_id)
        .neq('id', orderId)
        .neq('status', 'cancelled')
        .in('payment_status', ['unpaid', 'partial'])
        .order('order_date', { ascending: true })
        .limit(20)
    ])

    const custName = String(custRes.data?.name || '').trim().toLowerCase()
    isGuestCustomer =
      !custRes.data?.name ||
      custName === 'umum' ||
      custName === 'pelanggan umum' ||
      custName.includes('walk-in') ||
      custName.includes('guest')

    if (!isGuestCustomer && !unpaidRes.error && Array.isArray(unpaidRes.data)) {
      otherUnpaidOrders = unpaidRes.data
        .map((o: {
          id: string
          order_number: string
          grand_total: number | string | null
          amount_paid: number | string | null
          payment_status: string
          order_date: string
        }) => {
          const gt = Number(o.grand_total || 0)
          const paid = Number(o.amount_paid || 0)
          return {
            id: o.id,
            order_number: o.order_number,
            grand_total: gt,
            amount_paid: paid,
            remaining_balance: Math.max(0, gt - paid),
            payment_status: o.payment_status,
            order_date: o.order_date
          }
        })
        .filter((o) => o.remaining_balance > 0.01)
    }
  }

  return {
    quote,
    returnableLines,
    policy,
    requireApproval,
    approvalReason,
    order,
    accounts,
    cashAccountId: accounts.cashDefault,
    exchangeCost,
    exchangeUnitCostMap,
    trackedStockProductIds,
    tenders,
    otherUnpaidOrders,
    isGuestCustomer
  }
}

/**
 * Executes a return or exchange transaction atomically.
 * Tries the atomic RPC `process_pos_return_v1` first.
 * If the RPC is not installed, seamlessly falls back to resilient Node.js execution.
 */
export async function executeReturnService(
  params: ExecuteReturnParams,
  supabase: SupabaseClient,
  supabaseAdmin?: SupabaseClient
): Promise<{
  success: boolean
  returnId: string
  returnNumber: string
  quote: ReturnQuote
  refundLines: SettlementLine[]
  paymentInLines: SettlementLine[]
  appliedToOrder?: { id: string; orderNumber: string; amount: number } | null
  message: string
}> {
  const {
    businessId,
    orderId,
    items,
    exchangeItems = [],
    returnMethod = 'original',
    cashierId,
    cashierName,
    currentShiftId,
    reasonCode,
    reasonNote = '',
    approverId,
    approverPin,
    idempotencyKey = crypto.randomUUID(),
    targetOrderId = null,
    paymentIn
  } = params

  const adminClient = supabaseAdmin || supabase

  if (!reasonCode) {
    throw new ReturnError('Alasan retur wajib dipilih.', 'REASON_REQUIRED', 400)
  }

  if (!items || items.length === 0) {
    throw new ReturnError('Pilih minimal 1 barang yang akan diretur.', 'NO_ITEMS', 400)
  }

  // 1. Perform Quote
  const quoteRes = await quoteReturnService(params, supabase)
  const {
    quote,
    order,
    accounts,
    policy,
    requireApproval,
    exchangeCost,
    exchangeUnitCostMap,
    trackedStockProductIds,
    tenders,
    isGuestCustomer
  } = quoteRes

  // 1b. Validate target order if cross-invoice AR offset is requested
  let targetOrderForOffset: { id: string; order_number: string; remaining_balance: number } | null = null
  if (returnMethod === 'apply_other_invoice' && quote.refundOut > 0) {
    if (!isUuid(targetOrderId) || targetOrderId === orderId) {
      throw new ReturnError('Pilih nota piutang lain milik pelanggan yang akan dipotong.', 'TARGET_ORDER_REQUIRED', 400)
    }
    if (!isUuid(order.customer_id) || isGuestCustomer) {
      throw new ReturnError('Pemotongan piutang nota lain hanya berlaku untuk pelanggan terdaftar.', 'TARGET_NEEDS_CUSTOMER', 400)
    }
    const { data: targetRow, error: targetErr } = await adminClient
      .from('orders')
      .select('id, order_number, customer_id, status, grand_total, amount_paid')
      .eq('id', targetOrderId)
      .eq('business_id', businessId)
      .maybeSingle()

    if (targetErr || !targetRow) {
      throw new ReturnError('Nota tujuan pemotongan piutang tidak ditemukan.', 'TARGET_ORDER_NOT_FOUND', 404)
    }
    if (targetRow.customer_id !== order.customer_id) {
      throw new ReturnError('Nota tujuan harus milik pelanggan yang sama.', 'TARGET_CUSTOMER_MISMATCH', 400)
    }
    if (targetRow.status === 'cancelled') {
      throw new ReturnError('Nota tujuan sudah dibatalkan.', 'TARGET_ORDER_CANCELLED', 400)
    }
    const remaining = Math.max(0, Number(targetRow.grand_total || 0) - Number(targetRow.amount_paid || 0))
    if (remaining <= 0.01) {
      throw new ReturnError('Nota tujuan sudah lunas.', 'TARGET_ORDER_PAID', 400)
    }
    targetOrderForOffset = {
      id: targetRow.id,
      order_number: targetRow.order_number,
      remaining_balance: remaining
    }
  }

  // 2. Manager Approval verification
  let approvedBy: string | null = null
  let approvalNote: string | null = null

  if (requireApproval) {
    if (!approverId || !approverPin) {
      throw new ReturnError(
        'Transaksi retur ini memerlukan otorisasi PIN Manajer.',
        'APPROVAL_REQUIRED',
        403
      )
    }

    const pinFmt = validatePinFormat(approverPin)
    if (!pinFmt.valid) {
      throw new ReturnError(pinFmt.error || 'Format PIN tidak valid.', 'INVALID_PIN_FORMAT', 400)
    }

    const { data: pinRow, error: pinFetchErr } = await adminClient
      .from('pos_approver_pins')
      .select('*')
      .eq('business_id', businessId)
      .eq('user_id', approverId)
      .maybeSingle()

    if (pinFetchErr || !pinRow || !pinRow.pin_hash) {
      throw new ReturnError('Approver yang dipilih belum mengatur PIN di Pengaturan Staf.', 'APPROVER_NO_PIN', 400)
    }

    if (pinRow.locked_until && new Date(pinRow.locked_until).getTime() > Date.now()) {
      const waitSec = Math.ceil((new Date(pinRow.locked_until).getTime() - Date.now()) / 1000)
      throw new ReturnError(`PIN Approver terkunci karena salah 5 kali. Coba lagi dalam ${waitSec} detik.`, 'PIN_LOCKED', 429)
    }

    const isMatch = verifyPin(approverPin, pinRow.pin_hash)
    if (!isMatch) {
      const newAttempts = (pinRow.failed_attempts || 0) + 1
      const lockUntil = newAttempts >= 5 ? new Date(Date.now() + 5 * 60 * 1000).toISOString() : null
      await adminClient
        .from('pos_approver_pins')
        .update({
          failed_attempts: newAttempts,
          locked_until: lockUntil,
          updated_at: new Date().toISOString()
        })
        .eq('business_id', businessId)
        .eq('user_id', approverId)

      throw new ReturnError('PIN Approver salah. Otorisasi ditolak.', 'PIN_MISMATCH', 401)
    }

    await adminClient
      .from('pos_approver_pins')
      .update({ failed_attempts: 0, locked_until: null })
      .eq('business_id', businessId)
      .eq('user_id', approverId)

    approvedBy = approverId
    approvalNote = `Diotorisasi oleh Manajer (ID: ${approverId})`
  }

  // 3. Resolve Active Cashier Shift & Cash Register Account
  let resolvedShiftId = isUuid(currentShiftId) ? currentShiftId : null
  let cashAccountId = accounts.cashDefault

  const { data: activeShift } = await supabase
    .from('pos_shifts')
    .select('id, register_id, cashier_name')
    .eq('business_id', businessId)
    .eq('user_id', cashierId)
    .eq('status', 'open')
    .order('opened_at', { ascending: false })
    .maybeSingle()

  if (activeShift) {
    resolvedShiftId = activeShift.id
    if (activeShift.register_id) {
      const { data: reg } = await supabase
        .from('pos_registers')
        .select('account_id')
        .eq('id', activeShift.register_id)
        .maybeSingle()
      if (reg?.account_id) cashAccountId = reg.account_id
    }
  }

  const isCashPayout = quote.refundOut > 0 && (returnMethod === 'cash' || returnMethod === 'original')
  const isCashPaymentIn = quote.shortfall > 0 && (!paymentIn || paymentIn.method === 'cash')

  if ((isCashPayout || isCashPaymentIn) && !resolvedShiftId) {
    throw new ReturnError(
      'Sesi kasir belum dibuka. Anda harus membuka shift kasir aktif di POS untuk memproses transaksi tunai.',
      'SHIFT_REQUIRED',
      403
    )
  }

  // 4. Build Settlement Lines (Refund out & Payment in)
  const refundLines = buildRefundLines({
    amount: quote.refundOut,
    request: { method: returnMethod },
    tenders,
    accounts,
    cashAccountId,
    allowStoreCredit: policy.allow_store_credit,
    hasNamedCustomer: Boolean(order.customer_id) && !isGuestCustomer
  })

  const paymentInLines: SettlementLine[] = []
  if (quote.shortfall > 0) {
    const payMethod = paymentIn?.method || 'cash'
    const isCashIn = payMethod === 'cash'
    const accId = paymentIn?.accountId || (isCashIn ? cashAccountId : accounts.bankDefault)
    paymentInLines.push({
      kind: isCashIn ? 'cash' : 'bank',
      method: payMethod,
      accountId: accId,
      amount: quote.shortfall,
      label: payMethod.toUpperCase()
    })
  }

  finalizeSettlement(quote, quote.shortfall)

  // 5. Build Journal Lines
  const journalLines = buildReturnJournal({
    quote,
    accounts,
    refundLines,
    paymentInLines,
    exchangeCost
  })

  // 6. Stock Move Inputs
  const returnNumber = generateReturnNumber()
  const returnDocId = crypto.randomUUID()
  const stockMoveInputs: StockMoveInput[] = []

  for (const item of quote.items) {
    if (isUuid(item.productId) && trackedStockProductIds.has(item.productId)) {
      if (item.disposition === 'restock' || item.disposition === 'quarantine') {
        stockMoveInputs.push({
          businessId,
          productId: item.productId,
          variantId: item.variantId || undefined,
          reference: returnNumber,
          qty: item.qty,
          unitCost: item.unitCost,
          type: 'receipt',
          sourceType: 'pos_return',
          sourceId: returnDocId,
          status: 'done',
          bucket: item.disposition === 'quarantine' ? 'quarantine' : 'main',
          createdAt: new Date().toISOString()
        })
      }
    }
  }

  for (const ex of exchangeItems) {
    if (isUuid(ex.productId) && trackedStockProductIds.has(ex.productId)) {
      const exUnitCost = exchangeUnitCostMap.get(`${ex.productId}|${ex.variantId || ''}`) || 0
      stockMoveInputs.push({
        businessId,
        productId: ex.productId,
        variantId: ex.variantId || undefined,
        reference: returnNumber,
        qty: Math.abs(Number(ex.quantity || 1)),
        unitCost: exUnitCost,
        type: 'delivery',
        sourceType: 'pos_return',
        sourceId: returnDocId,
        status: 'done',
        bucket: 'main',
        createdAt: new Date().toISOString()
      })
    }
  }

  // 7. Prepare RPC Payload for atomic execution
  const storeCreditRefund = refundLines.find((l: SettlementLine) => l.kind === 'store_credit')
  const storeCreditIssued = storeCreditRefund ? storeCreditRefund.amount : 0

  const isFullCancellation = Boolean(quote.isFull && !quote.hasExchange && quote.newGrandTotal <= 0.01)
  const nextOrderStatus = isFullCancellation ? 'cancelled' : order.status

  const rpcPayload = {
    business_id: businessId,
    actor_id: cashierId,
    order_id: orderId,
    idempotency_key: idempotencyKey,
    expected_grand_total: Number(order.grand_total || 0),
    expected_returned_total: Number(order.returned_total || 0),
    expected_exchanged_in_total: Number(order.exchanged_in_total || 0),
    expected_amount_paid: Number(order.amount_paid || 0),
    return: {
      return_number: returnNumber,
      return_kind: quote.hasExchange ? 'exchange' : 'return',
      is_full: quote.isFull,
      shift_id: resolvedShiftId,
      cashier_name: cashierName,
      customer_id: order.customer_id || null,
      reason_code: reasonCode,
      reason_note: reasonNote,
      gross_refund: quote.grossRefund,
      restocking_fee: quote.restockingFee,
      credit_value: quote.creditValue,
      exchange_total: quote.exchangeTotal,
      refund_total: quote.refundOut,
      payment_in_total: quote.shortfall,
      store_credit_issued: storeCreditIssued,
      approved_by: approvedBy,
      approval_note: approvalNote,
      settlement_json: {
        refund_lines: refundLines,
        payment_in_lines: paymentInLines,
        requested_method: returnMethod,
        target_order_id: targetOrderForOffset?.id || null
      },
      exchange_items: exchangeItems
    },
    items: quote.items.map((i) => ({
      order_item_ref: i.ref,
      product_id: i.productId,
      variant_id: i.variantId,
      name: i.name,
      variant_name: i.variantName,
      qty: i.qty,
      unit_net_price: i.unitNetPrice,
      line_refund: i.lineRefund,
      unit_cost: i.unitCost,
      disposition: i.disposition,
      track_stock: Boolean(isUuid(i.productId) && trackedStockProductIds.has(i.productId))
    })),
    exchange_stock: exchangeItems
      .filter((ex) => isUuid(ex.productId) && trackedStockProductIds.has(ex.productId))
      .map((ex) => ({
        product_id: ex.productId,
        variant_id: ex.variantId || null,
        qty: Math.abs(Number(ex.quantity || 1)),
        unit_cost: exchangeUnitCostMap.get(`${ex.productId}|${ex.variantId || ''}`) || 0
      })),
    journal: journalLines.length > 0 ? {
      date: new Date().toISOString(),
      description: `Retur Penjualan #${order.order_number} (${returnNumber}) - ${cashierName}`,
      lines: journalLines
    } : null,
    payments: [
      ...refundLines.map((rf) => ({
        amount: rf.amount,
        method: rf.method,
        account_id: rf.accountId,
        cash_received: rf.kind === 'cash' ? rf.amount : 0,
        change_amount: 0,
        reference_number: returnNumber,
        notes: `Refund Retur #${order.order_number} (${returnNumber})`,
        kind: 'refund'
      })),
      ...paymentInLines.map((pi) => ({
        amount: pi.amount,
        method: pi.method,
        account_id: pi.accountId,
        cash_received: paymentIn?.cashReceived || pi.amount,
        change_amount: paymentIn?.changeAmount || 0,
        reference_number: returnNumber,
        notes: `Selisih Tukar Tambah #${order.order_number} (${returnNumber})`,
        kind: 'payment'
      }))
    ],
    order_update: {
      grand_total: quote.newGrandTotal,
      returned_total: Number(order.returned_total || 0) + quote.grossRefund,
      returned_total_delta: quote.grossRefund,
      exchanged_in_total: Number(order.exchanged_in_total || 0) + quote.exchangeTotal,
      exchanged_in_total_delta: quote.exchangeTotal,
      return_status: quote.returnStatus,
      status: nextOrderStatus
    },
    store_credit: storeCreditIssued > 0 && order.customer_id && !isGuestCustomer ? {
      customer_id: order.customer_id,
      amount: storeCreditIssued,
      description: `Saldo kredit dari retur ${returnNumber}`
    } : null
  }

  let committedViaRpc = false
  let transactionId: string | null = null

  try {
    const { data: rpcRes, error: rpcErr } = await adminClient.rpc('process_pos_return_v1', {
      payload: rpcPayload
    })

    if (!rpcErr && rpcRes && rpcRes.success) {
      committedViaRpc = true
      transactionId = rpcRes.transaction_id || null
    } else if (rpcErr && rpcErr.code !== 'PGRST202') {
      console.error('[ReturnsService] process_pos_return_v1 RPC error:', rpcErr)
      throw new ReturnError(rpcErr.message || 'Gagal memproses transaksi retur di database.', 'RPC_ERROR', 500)
    }
  } catch (err: any) {
    if (err instanceof ReturnError) throw err
    console.warn('[ReturnsService] RPC not available, executing via resilient Node workflow:', err.message)
  }

  // Resilient Node fallback if RPC was not executed
  if (!committedViaRpc) {
    if (journalLines.length > 0) {
      try {
        const jRes = await postJournalTransaction(
          businessId,
          orderId,
          new Date().toISOString(),
          `Retur Penjualan #${order.order_number} (${returnNumber}) - ${cashierName}`,
          journalLines,
          adminClient,
          true
        )
        transactionId = jRes?.transactionId || null
      } catch (jErr) {
        console.warn('[ReturnsService] Journal posting warning:', jErr)
      }
    }

    if (stockMoveInputs.length > 0) {
      try {
        await recordStockMovements(stockMoveInputs, adminClient)
        const nowIso = new Date().toISOString()
        const mainInMoves = stockMoveInputs.filter(m => m.type === 'receipt' && (m.bucket || 'main') === 'main' && m.qty > 0)
        const mainOutMoves = stockMoveInputs.filter(m => m.type === 'delivery' && (m.bucket || 'main') === 'main' && m.qty > 0)

        if (mainInMoves.length > 0) {
          await recordCostingInBatch(adminClient, {
            businessId,
            sourceType: 'sales_return',
            sourceId: orderId,
            reference: returnNumber,
            receivedAt: nowIso,
            qtyAlreadyApplied: true,
            items: mainInMoves.map((m, idx) => ({
              key: `${m.productId}_${m.variantId || ''}_${idx}`,
              productId: m.productId,
              variantId: m.variantId || null,
              qty: Number(m.qty || 0),
              unitCost: Number(m.unitCost || 0),
              reference: m.reference,
              receivedAt: nowIso
            }))
          })
        }

        if (mainOutMoves.length > 0) {
          await recordCostingOutBatch(adminClient, {
            businessId,
            sourceType: 'pos_exchange',
            sourceId: orderId,
            reference: returnNumber,
            consumedAt: nowIso,
            items: mainOutMoves.map((m, idx) => ({
              key: `${m.productId}_${m.variantId || ''}_${idx}`,
              productId: m.productId,
              variantId: m.variantId || null,
              qty: Number(m.qty || 0)
            }))
          })
        }
      } catch (smErr) {
        console.warn('[ReturnsService] Stock moves warning:', smErr)
      }
    }

    const today = new Date().toISOString().split('T')[0]
    for (const rf of refundLines) {
      try {
        await adminClient.from('order_payments').insert({
          business_id: businessId,
          order_id: orderId,
          shift_id: resolvedShiftId,
          date: today,
          amount: rf.amount,
          payment_method: rf.method,
          payment_method_account_id: rf.accountId,
          cash_received: rf.kind === 'cash' ? rf.amount : 0,
          change_amount: 0,
          notes: `Refund Retur #${order.order_number} (${returnNumber})`,
          payment_kind: 'refund'
        })
      } catch (pErr) {
        console.warn('[ReturnsService] order_payments refund insert warning:', pErr)
      }
    }

    for (const pi of paymentInLines) {
      try {
        await adminClient.from('order_payments').insert({
          business_id: businessId,
          order_id: orderId,
          shift_id: resolvedShiftId,
          date: today,
          amount: pi.amount,
          payment_method: pi.method,
          payment_method_account_id: pi.accountId,
          cash_received: paymentIn?.cashReceived || pi.amount,
          change_amount: paymentIn?.changeAmount || 0,
          notes: `Selisih Tukar Tambah #${order.order_number} (${returnNumber})`,
          payment_kind: 'payment'
        })
      } catch (pErr) {
        console.warn('[ReturnsService] order_payments payment insert warning:', pErr)
      }
    }

    const paidBefore = Number(order.amount_paid || 0)
    const newPaid = Math.max(0, paidBefore - quote.refundOut + quote.shortfall)
    const newPayStatus: 'paid' | 'partial' | 'unpaid' =
      nextOrderStatus === 'cancelled' && newPaid <= 0.01
        ? 'unpaid'
        : newPaid >= quote.newGrandTotal - 0.01
        ? 'paid'
        : newPaid > 0
        ? 'partial'
        : 'unpaid'

    const orderUpdate: Record<string, any> = {
      grand_total: quote.newGrandTotal,
      amount_paid: newPaid,
      payment_status: newPayStatus,
      status: nextOrderStatus,
      return_status: quote.returnStatus,
      returned_total: Number(order.returned_total || 0) + quote.grossRefund,
      exchanged_in_total: Number(order.exchanged_in_total || 0) + quote.exchangeTotal,
      updated_at: new Date().toISOString()
    }

    try {
      const { error: prInsertErr } = await adminClient.from('pos_returns').insert({
        id: returnDocId,
        business_id: businessId,
        order_id: orderId,
        return_number: returnNumber,
        idempotency_key: idempotencyKey,
        return_kind: quote.hasExchange ? 'exchange' : 'return',
        is_full: quote.isFull,
        shift_id: resolvedShiftId,
        cashier_id: cashierId,
        cashier_name: cashierName,
        customer_id: order.customer_id || null,
        reason_code: reasonCode,
        reason_note: reasonNote,
        gross_refund: quote.grossRefund,
        restocking_fee: quote.restockingFee,
        credit_value: quote.creditValue,
        exchange_total: quote.exchangeTotal,
        refund_total: quote.refundOut,
        payment_in_total: quote.shortfall,
        store_credit_issued: refundLines
          .filter((l: SettlementLine) => l.kind === 'store_credit')
          .reduce((s: number, l: SettlementLine) => s + l.amount, 0),
        approved_by: approvedBy,
        approval_note: approvalNote,
        settlement_json: {
          refund_lines: refundLines,
          payment_in_lines: paymentInLines,
          requested_method: returnMethod,
          target_order_id: targetOrderForOffset?.id || null
        },
        exchange_items: exchangeItems,
        transaction_id: transactionId
      })

      if (!prInsertErr) {
        const rItems = quote.items.map((i) => ({
          return_id: returnDocId,
          business_id: businessId,
          order_id: orderId,
          order_item_ref: i.ref,
          product_id: i.productId,
          variant_id: i.variantId,
          name: i.name,
          variant_name: i.variantName,
          qty: i.qty,
          unit_net_price: i.unitNetPrice,
          line_refund: i.lineRefund,
          unit_cost: i.unitCost,
          disposition: i.disposition
        }))
        await adminClient.from('pos_return_items').insert(rItems)
      } else {
        const currentItems: any[] = Array.isArray(order.items_json) ? order.items_json : []
        const updatedItems = [...currentItems]
        quote.items.forEach((ri) => {
          updatedItems.push({
            id: `retur-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            product_id: ri.productId,
            name: `[RETUR] ${ri.name}`,
            variant_name: ri.variantName,
            quantity: -ri.qty,
            price: ri.unitNetPrice,
            subtotal: String(-ri.lineRefund),
            total: String(-ri.lineRefund),
            note: `Retur: ${RETURN_REASON_MAP[reasonCode]?.label || reasonCode}`
          })
        })
        exchangeItems.forEach((ex) => {
          updatedItems.push({
            id: `pengganti-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            product_id: ex.productId,
            name: `[PENGGANTI] ${ex.name}`,
            variant_name: ex.variantName,
            quantity: ex.quantity,
            price: ex.unitPrice,
            subtotal: String(ex.unitPrice * ex.quantity),
            total: String(ex.unitPrice * ex.quantity),
            note: 'Barang pengganti penukaran'
          })
        })
        orderUpdate.items_json = updatedItems
      }
    } catch {
      // Ignored
    }

    const { error: updErr } = await adminClient.from('orders').update(orderUpdate).eq('id', orderId)
    if (updErr) {
      console.warn('[ReturnsService] Order update with extended columns failed, falling back to standard columns:', updErr.message)
      await adminClient.from('orders').update({
        grand_total: quote.newGrandTotal,
        amount_paid: newPaid,
        payment_status: newPayStatus,
        status: nextOrderStatus,
        items_json: orderUpdate.items_json || order.items_json,
        updated_at: new Date().toISOString()
      }).eq('id', orderId)
    }

    if (storeCreditIssued > 0 && isUuid(order.customer_id) && !isGuestCustomer) {
      const { data: scRow } = await adminClient
        .from('customer_store_credits')
        .select('balance')
        .eq('business_id', businessId)
        .eq('customer_id', order.customer_id)
        .maybeSingle()

      const nextBal = Math.max(0, Math.round(Number(scRow?.balance || 0) + storeCreditIssued))
      await adminClient.from('customer_store_credits').upsert(
        {
          business_id: businessId,
          customer_id: order.customer_id,
          balance: nextBal,
          updated_at: new Date().toISOString()
        },
        { onConflict: 'business_id,customer_id' }
      )
      await adminClient.from('store_credit_ledger').insert({
        business_id: businessId,
        customer_id: order.customer_id,
        entry_type: 'issued',
        amount: storeCreditIssued,
        balance_after: nextBal,
        return_id: returnDocId,
        order_id: orderId,
        description: `Saldo kredit dari retur ${returnNumber}`,
        created_by: cashierId
      })
    }
  }

  // 7b. Cross-invoice AR offset when returnMethod === 'apply_other_invoice'
  let appliedToOrder: { id: string; orderNumber: string; amount: number } | null = null
  if (returnMethod === 'apply_other_invoice' && targetOrderForOffset && storeCreditIssued > 0) {
    const applyAmount = Math.min(storeCreditIssued, targetOrderForOffset.remaining_balance)
    if (applyAmount > 0.01) {
      await recordOrderPayment({
        businessId,
        orderId: targetOrderForOffset.id,
        amount: applyAmount,
        paymentMethod: 'store_credit',
        paymentMethodAccountId: accounts.storeCredit || null,
        referenceNumber: returnNumber,
        notes: `Alokasi Saldo Kredit dari Nota #${order.order_number} (${returnNumber})`,
        shiftId: resolvedShiftId,
        cashierName,
        actorId: cashierId,
        supabase: adminClient
      })
      appliedToOrder = {
        id: targetOrderForOffset.id,
        orderNumber: targetOrderForOffset.order_number,
        amount: applyAmount
      }
    }
  }

  // 8. Post-commit: Reverse loyalty points if full return
  if (order.customer_id && quote.isFull) {
    try {
      await reversePointsForOrder(adminClient, {
        businessId,
        customerId: order.customer_id,
        orderId,
        orderNumber: order.order_number,
        reverseType: 'reversed'
      })
    } catch (lErr) {
      console.warn('[ReturnsService] Loyalty points reversal warning:', lErr)
    }
  }

  let message = quote.hasExchange
    ? 'Penukaran barang berhasil diproses.'
    : 'Retur penjualan berhasil diproses.'

  if (quote.refundOut > 0) {
    if (appliedToOrder) {
      message += ` Dipotongkan ke nota #${appliedToOrder.orderNumber}: Rp ${appliedToOrder.amount.toLocaleString('id-ID')}.`
      const remainder = Math.max(0, quote.refundOut - appliedToOrder.amount)
      if (remainder > 0.5) {
        message += ` Sisa masuk Saldo Kredit Pelanggan: Rp ${remainder.toLocaleString('id-ID')}.`
      }
    } else {
      message += ` Total refund: Rp ${quote.refundOut.toLocaleString('id-ID')}.`
    }
  }
  if (quote.shortfall > 0) {
    message += ` Diterima tambahan: Rp ${quote.shortfall.toLocaleString('id-ID')}.`
  }

  return {
    success: true,
    returnId: returnDocId,
    returnNumber,
    quote,
    refundLines,
    paymentInLines,
    appliedToOrder,
    message
  }
}
