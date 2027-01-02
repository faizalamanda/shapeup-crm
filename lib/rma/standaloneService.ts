import type { SupabaseClient } from '@supabase/supabase-js'
import { getActivePaymentAccounts, getOrCreateDefaultAccounts } from '@/lib/accountHelper'
import { invalidateInvoicesCache } from '@/app/api/orders/invoices/route'
import { formatLocalDateString } from '@/lib/localzone'
import { DEFAULT_TIMEZONE } from '@/lib/timeUtils'
import { validatePinFormat, verifyPin } from '@/lib/priceGuard/pinCrypto'
import { isUuid } from '@/lib/pos/returns/engine'
import { ReturnError } from '@/lib/pos/returns/types'
import {
  filterValidBusinessAccountIds,
  getOrSeedBusinessTaxes
} from '@/lib/taxServerHelper'
import type { BusinessTaxRate, TaxMode } from '@/lib/taxEngine'
import { verifyRmaAccess } from './rmaService'
import {
  buildStandaloneReturnJournals,
  calculateStandaloneReturnTotals,
  isGuestCustomerName,
  resolveEffectiveUnitCost,
  type StandaloneReturnItemInput
} from './standaloneEngine'
import type {
  RmaRequestRecord,
  StandaloneDisposition,
  StandaloneSettlementInput
} from './types'

export interface CreateStandaloneReturnParams {
  businessId: string
  actorId: string
  actorName: string
  idempotencyKey: string
  customerId?: string | null
  customerName?: string | null
  transactionDate?: string | null
  externalReferenceNo?: string | null
  reasonCode: string
  reasonNote: string
  restockingFee?: number
  taxIds?: string[]
  taxMode?: TaxMode
  items: Array<{
    productId?: string | null
    variantId?: string | null
    name: string
    variantName?: string | null
    sku?: string | null
    qty: number
    unitPrice: number
    overrideUnitCost?: number | null
    disposition: StandaloneDisposition
  }>
  settlementMethod: 'store_credit' | 'apply_other_invoice' | 'refund'
  targetOrderId?: string | null
  refundAccountId?: string | null
  shiftId?: string | null
  approverId?: string | null
  approverPin?: string | null
}

function buildEffectiveTimestamp(rawDate?: string | null, timezone: string = DEFAULT_TIMEZONE): {
  periodDate: string
  transactionDateIso: string
} {
  const todayLocal = formatLocalDateString(new Date(), timezone)
  const trimmed = String(rawDate || '').trim()
  if (!trimmed || trimmed === todayLocal) {
    return {
      periodDate: todayLocal,
      transactionDateIso: new Date().toISOString()
    }
  }
  // Date-only backdated input (YYYY-MM-DD): append end-of-day UTC offset so v_stock_moves_ledger sorts cleanly
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return {
      periodDate: trimmed,
      transactionDateIso: `${trimmed}T16:59:59.000Z`
    }
  }
  const parsed = new Date(trimmed)
  if (!Number.isNaN(parsed.getTime())) {
    return {
      periodDate: formatLocalDateString(parsed, timezone),
      transactionDateIso: parsed.toISOString()
    }
  }
  return {
    periodDate: todayLocal,
    transactionDateIso: new Date().toISOString()
  }
}

export async function getStandaloneReturnOptions(
  businessId: string,
  customerId: string | null,
  actorId: string,
  supabaseAdmin: SupabaseClient
) {
  const cleanCustomerId = isUuid(customerId) ? customerId : null

  const [paymentAccounts, ownerRes, staffRes, pinsRes, unpaidOrdersRes, allTaxes] = await Promise.all([
    getActivePaymentAccounts(businessId, supabaseAdmin),
    supabaseAdmin
      .from('businesses')
      .select('id, owner_id, timezone, default_tax_inclusive')
      .eq('id', businessId)
      .maybeSingle(),
    supabaseAdmin
      .from('business_staff')
      .select('role, permissions')
      .eq('business_id', businessId)
      .eq('profile_id', actorId)
      .maybeSingle(),
    supabaseAdmin
      .from('pos_approver_pins')
      .select('user_id, profiles(id, full_name, email)')
      .eq('business_id', businessId)
      .not('pin_hash', 'is', null),
    cleanCustomerId
      ? supabaseAdmin
          .from('orders')
          .select('id, order_number, order_date, grand_total, amount_paid, payment_status, status')
          .eq('business_id', businessId)
          .eq('customer_id', cleanCustomerId)
          .neq('status', 'cancelled')
          .or('payment_status.in.(unpaid,partial),payment_status.is.null')
          .order('created_at', { ascending: false })
          .limit(50)
      : Promise.resolve({ data: [], error: null }),
    getOrSeedBusinessTaxes(businessId, supabaseAdmin).catch(() => [] as BusinessTaxRate[])
  ])

  const isOwnerOrAdmin =
    ownerRes.data?.owner_id === actorId ||
    staffRes.data?.role === 'admin' ||
    (Array.isArray(staffRes.data?.permissions) &&
      staffRes.data.permissions.includes('full_access'))

  interface ApproverPinJoinRow {
    user_id: string
    profiles?:
      | { id: string; full_name?: string | null; email?: string | null }
      | Array<{ id: string; full_name?: string | null; email?: string | null }>
      | null
  }
  interface UnpaidOrderRow {
    id: string
    order_number: string
    order_date: string | null
    grand_total: number | string | null
    amount_paid: number | string | null
  }

  const approvers = ((pinsRes.data || []) as ApproverPinJoinRow[]).map((row) => {
    const prof = Array.isArray(row.profiles) ? row.profiles[0] : row.profiles
    return {
      id: row.user_id,
      name: prof?.full_name || prof?.email || 'Approver'
    }
  })

  const otherUnpaidOrders = ((unpaidOrdersRes.data || []) as UnpaidOrderRow[])
    .map((o) => {
      const grand = Number(o.grand_total || 0)
      const paid = Number(o.amount_paid || 0)
      const outstanding = Math.max(0, Math.round(grand - paid))
      return {
        id: o.id,
        order_number: o.order_number,
        order_date: o.order_date,
        grand_total: grand,
        amount_paid: paid,
        outstanding
      }
    })
    .filter((o) => o.outstanding > 0)

  const availableTaxes = (allTaxes || []).filter(
    (t) => t.is_active !== false && t.tax_type === 'sales_tax' && t.applies_to !== 'purchase'
  )

  return {
    paymentAccounts,
    availableTaxes,
    defaultTaxInclusive: Boolean(
      (ownerRes.data as { default_tax_inclusive?: boolean } | null)?.default_tax_inclusive
    ),
    isOwnerOrAdmin,
    requiresPinForRefund: !isOwnerOrAdmin && approvers.length > 0,
    approvers,
    otherUnpaidOrders,
    timezone: ownerRes.data?.timezone || DEFAULT_TIMEZONE
  }
}

export async function createStandaloneReturnService(
  params: CreateStandaloneReturnParams,
  supabaseAdmin: SupabaseClient
): Promise<{
  idempotent: boolean
  rmaId: string
  rmaNumber: string
  rma: RmaRequestRecord | null
  storeCreditBalance: number | null
  allocatedAmount: number
}> {
  const {
    businessId,
    actorId,
    actorName,
    idempotencyKey,
    reasonCode,
    reasonNote,
    restockingFee = 0,
    items,
    settlementMethod
  } = params

  if (!isUuid(businessId) || !isUuid(actorId)) {
    throw new ReturnError('Konteks bisnis atau pengguna tidak valid.', 'INVALID_CONTEXT', 400)
  }
  if (!idempotencyKey || idempotencyKey.trim().length < 8) {
    throw new ReturnError('idempotency_key wajib diisi.', 'INVALID_IDEMPOTENCY', 400)
  }
  if (!Array.isArray(items) || items.length === 0) {
    throw new ReturnError('Minimal 1 barang retur harus dipilih.', 'EMPTY_ITEMS', 400)
  }
  if (!reasonNote || reasonNote.trim().length < 5) {
    throw new ReturnError('Catatan/alasan retur wajib diisi minimal 5 karakter.', 'INVALID_REASON_NOTE', 400)
  }

  const cleanCustomerId = isUuid(params.customerId) ? params.customerId : null
  const cleanTargetOrderId = isUuid(params.targetOrderId) ? params.targetOrderId : null
  const cleanRefundAccountId = isUuid(params.refundAccountId) ? params.refundAccountId : null
  const cleanShiftId = isUuid(params.shiftId) ? params.shiftId : null

  const productIds = Array.from(
    new Set(items.map((i) => i.productId).filter((id): id is string => isUuid(id)))
  )
  const variantIds = Array.from(
    new Set(items.map((i) => i.variantId).filter((id): id is string => isUuid(id)))
  )

  // 1. Single Parallel Pre-Fetch Batch (~15ms, Zero N+1)
  const [
    hasAccess,
    ownerRes,
    staffRes,
    defaultAccs,
    productsRes,
    variantsRes,
    customerRes,
    targetOrderRes,
    refundAccRes
  ] = await Promise.all([
    verifyRmaAccess(businessId, actorId, supabaseAdmin),
    supabaseAdmin.from('businesses').select('id, owner_id, timezone').eq('id', businessId).maybeSingle(),
    supabaseAdmin
      .from('business_staff')
      .select('role, permissions')
      .eq('business_id', businessId)
      .eq('profile_id', actorId)
      .maybeSingle(),
    getOrCreateDefaultAccounts(businessId, supabaseAdmin),
    productIds.length > 0
      ? supabaseAdmin
          .from('products')
          .select('id, name, sku, price, cost_price, stock_type')
          .eq('business_id', businessId)
          .in('id', productIds)
      : Promise.resolve({ data: [], error: null }),
    variantIds.length > 0
      ? supabaseAdmin
          .from('product_variants')
          .select('id, product_id, name, sku, price, cost_price')
          .in('id', variantIds)
      : Promise.resolve({ data: [], error: null }),
    cleanCustomerId
      ? supabaseAdmin
          .from('customers')
          .select('id, name, phone')
          .eq('business_id', businessId)
          .eq('id', cleanCustomerId)
          .maybeSingle()
      : Promise.resolve({ data: null, error: null }),
    settlementMethod === 'apply_other_invoice' && cleanTargetOrderId
      ? supabaseAdmin
          .from('orders')
          .select('id, order_number, grand_total, amount_paid, status, customer_id')
          .eq('business_id', businessId)
          .eq('id', cleanTargetOrderId)
          .maybeSingle()
      : Promise.resolve({ data: null, error: null }),
    settlementMethod === 'refund' && cleanRefundAccountId
      ? supabaseAdmin
          .from('accounts')
          .select('id, name, code')
          .eq('business_id', businessId)
          .eq('id', cleanRefundAccountId)
          .maybeSingle()
      : Promise.resolve({ data: null, error: null })
  ])

  if (!hasAccess) {
    throw new ReturnError('Anda tidak memiliki izin untuk memproses Retur Mandiri.', 'FORBIDDEN', 403)
  }

  const isOwnerOrAdmin =
    ownerRes.data?.owner_id === actorId ||
    staffRes.data?.role === 'admin' ||
    (Array.isArray(staffRes.data?.permissions) &&
      staffRes.data.permissions.includes('full_access'))

  // 2. Guest Guard (Server-Side Enforcement)
  const resolvedCustomerName = customerRes.data?.name || params.customerName || 'Pelanggan Umum'
  const isGuest = !customerRes.data?.id || isGuestCustomerName(resolvedCustomerName)

  if (isGuest && (settlementMethod === 'store_credit' || settlementMethod === 'apply_other_invoice')) {
    throw new ReturnError(
      'Pelanggan Umum tidak dapat menerima Saldo Kredit atau memotong nota lain. Pilih pelanggan terdaftar atau gunakan Refund.',
      'GUEST_CREDIT_FORBIDDEN',
      400
    )
  }

  // 3. Role-Aware Manager PIN Gate for Cash/Bank Refund by Staff
  let approvedBy: string | null = isOwnerOrAdmin ? actorId : null
  let approvalNote: string | null = isOwnerOrAdmin ? 'Disetujui langsung oleh Owner/Admin' : null

  if (settlementMethod === 'refund' && !isOwnerOrAdmin) {
    const { count: approverCount } = await supabaseAdmin
      .from('pos_approver_pins')
      .select('user_id', { count: 'exact', head: true })
      .eq('business_id', businessId)
      .not('pin_hash', 'is', null)

    if ((approverCount ?? 0) > 0) {
      const approverId = isUuid(params.approverId) ? params.approverId : null
      const approverPin = String(params.approverPin || '')
      if (!approverId || !approverPin) {
        throw new ReturnError(
          'Otorisasi PIN Manajer/Owner wajib untuk mencairkan Refund pada Retur Mandiri.',
          'MANAGER_PIN_REQUIRED',
          403
        )
      }
      const pinFmt = validatePinFormat(approverPin)
      if (!pinFmt.valid) {
        throw new ReturnError(pinFmt.error || 'Format PIN tidak valid.', 'INVALID_PIN_FORMAT', 400)
      }

      const { data: pinRow } = await supabaseAdmin
        .from('pos_approver_pins')
        .select('*')
        .eq('business_id', businessId)
        .eq('user_id', approverId)
        .maybeSingle()

      if (!pinRow?.pin_hash) {
        throw new ReturnError('Approver terpilih belum mengatur PIN.', 'APPROVER_NO_PIN', 400)
      }
      if (pinRow.locked_until && new Date(pinRow.locked_until).getTime() > Date.now()) {
        const waitSec = Math.ceil((new Date(pinRow.locked_until).getTime() - Date.now()) / 1000)
        throw new ReturnError(
          `PIN Approver terkunci karena salah 5 kali. Coba lagi dalam ${waitSec} detik.`,
          'PIN_LOCKED',
          429
        )
      }

      if (!verifyPin(approverPin, pinRow.pin_hash)) {
        const newAttempts = (pinRow.failed_attempts || 0) + 1
        const lockUntil = newAttempts >= 5 ? new Date(Date.now() + 5 * 60 * 1000).toISOString() : null
        await supabaseAdmin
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

      await supabaseAdmin
        .from('pos_approver_pins')
        .update({ failed_attempts: 0, locked_until: null })
        .eq('business_id', businessId)
        .eq('user_id', approverId)

      approvedBy = approverId
      approvalNote = `Diotorisasi via PIN Approver (${approverId})`
    }
  }

  // 4. Construct Strictly Typed Discriminated Union Settlement
  let settlement: StandaloneSettlementInput
  if (settlementMethod === 'store_credit') {
    settlement = {
      method: 'store_credit',
      customerId: customerRes.data!.id,
      isGuest: false
    }
  } else if (settlementMethod === 'apply_other_invoice') {
    if (!targetOrderRes.data?.id) {
      throw new ReturnError('Nota tujuan yang akan dipotong tidak ditemukan.', 'TARGET_ORDER_NOT_FOUND', 400)
    }
    if (targetOrderRes.data.status === 'cancelled') {
      throw new ReturnError('Nota tujuan sudah dibatalkan.', 'TARGET_ORDER_CANCELLED', 400)
    }
    const outstanding = Math.max(
      0,
      Math.round(Number(targetOrderRes.data.grand_total || 0) - Number(targetOrderRes.data.amount_paid || 0))
    )
    if (outstanding <= 0) {
      throw new ReturnError('Nota tujuan sudah berstatus lunas.', 'TARGET_ORDER_ALREADY_PAID', 400)
    }
    settlement = {
      method: 'apply_other_invoice',
      customerId: customerRes.data!.id,
      isGuest: false,
      targetOrderId: targetOrderRes.data.id,
      targetOrderNumber: targetOrderRes.data.order_number,
      targetOrderOutstanding: outstanding
    }
  } else {
    if (!refundAccRes.data?.id) {
      throw new ReturnError('Akun Kas/Bank untuk pengembalian dana wajib dipilih.', 'REFUND_ACCOUNT_REQUIRED', 400)
    }
    settlement = {
      method: 'refund',
      refundAccountId: refundAccRes.data.id,
      refundAccountName: refundAccRes.data.name,
      shiftId: cleanShiftId,
      isGuest,
      customerId: isGuest ? null : customerRes.data!.id
    }
  }

  interface DbProductRow {
    id: string
    name: string
    sku: string | null
    price: number | string | null
    cost_price: number | string | null
    stock_type: string | null
  }
  interface DbVariantRow {
    id: string
    product_id: string
    name: string
    sku: string | null
    price: number | string | null
    cost_price: number | string | null
  }

  // 5. Authoritative Server-Side Product & Variant HPP Resolution (Zero-Knowledge Cashier)
  const productMap = new Map<string, DbProductRow>(
    ((productsRes.data || []) as DbProductRow[]).map((p) => [p.id, p])
  )
  const variantMap = new Map<string, DbVariantRow>(
    ((variantsRes.data || []) as DbVariantRow[]).map((v) => [v.id, v])
  )

  const normalizedItems: StandaloneReturnItemInput[] = items.map((raw) => {
    const prod = isUuid(raw.productId) ? productMap.get(raw.productId!) : null
    const variant = isUuid(raw.variantId) ? variantMap.get(raw.variantId!) : null
    const effectiveUnitCost = resolveEffectiveUnitCost({
      variantCost: variant?.cost_price !== undefined && variant?.cost_price !== null ? Number(variant.cost_price) : null,
      parentCost: prod?.cost_price !== undefined && prod?.cost_price !== null ? Number(prod.cost_price) : null,
      overrideCost: isOwnerOrAdmin ? raw.overrideUnitCost : null
    })
    const catalogPrice =
      variant && Number(variant.price) > 0
        ? Number(variant.price)
        : prod && Number(prod.price) > 0
        ? Number(prod.price)
        : null

    return {
      productId: prod?.id || null,
      variantId: variant?.id || null,
      name: prod?.name || raw.name,
      variantName: variant?.name || raw.variantName || null,
      sku: variant?.sku || prod?.sku || raw.sku || null,
      qty: Number(raw.qty) || 0,
      unitPrice: Number(raw.unitPrice) || 0,
      catalogPrice,
      unitCost: effectiveUnitCost,
      trackStock: prod?.stock_type === 'tracked',
      disposition: raw.disposition
    }
  })

  // 6. Pure Domain Engine Computation & Balanced Journal Generation (with optional PKP PPN)
  const selectedTaxIds = Array.isArray(params.taxIds) ? params.taxIds.filter((id) => isUuid(id)) : []
  let availableTaxes: BusinessTaxRate[] = []
  if (selectedTaxIds.length > 0) {
    const rawTaxes = await getOrSeedBusinessTaxes(businessId, supabaseAdmin).catch(
      () => [] as BusinessTaxRate[]
    )
    const candidateAccIds = rawTaxes
      .map((t) => t.sales_account_id || t.account_id)
      .filter((id): id is string => isUuid(id))
    const validAccSet =
      candidateAccIds.length > 0
        ? await filterValidBusinessAccountIds(businessId, candidateAccIds, supabaseAdmin)
        : new Set<string>()

    availableTaxes = rawTaxes
      .filter((t) => t.is_active !== false && t.tax_type === 'sales_tax')
      .map((t) => {
        const chosenAcc = t.sales_account_id || t.account_id || null
        return {
          ...t,
          account_id: chosenAcc && validAccSet.has(chosenAcc) ? chosenAcc : null
        }
      })
  }

  const totals = calculateStandaloneReturnTotals({
    items: normalizedItems,
    reasonCode,
    restockingFeeInput: restockingFee,
    availableTaxes,
    selectedTaxIds,
    taxMode: params.taxMode || 'exclusive'
  })

  if (totals.items.length === 0 || totals.grossReturnAmount <= 0) {
    throw new ReturnError('Total nilai retur harus lebih besar dari Rp 0.', 'ZERO_RETURN_AMOUNT', 400)
  }

  const acc = defaultAccs as Record<string, string | undefined>
  const accounts = {
    salesReturns: acc['401100'] || acc['401000'] || '',
    otherIncome: acc['403000'] || acc['401000'] || '',
    salesTaxPayable: acc['201200'] || acc['201000'] || '',
    storeCredit: acc['202000'] || acc['203000'] || acc['201000'] || '',
    receivable: acc['103000'] || '',
    inventory: acc['102000'] || '',
    quarantineInventory: acc['102100'] || acc['102000'] || '',
    returnLoss: acc['502100'] || acc['502000'] || acc['503000'] || '',
    payable: acc['201000'] || '',
    cogs: acc['501000'] || ''
  }

  const journals = buildStandaloneReturnJournals({
    rmaNumber: '__RMA_NUMBER__',
    customerName: resolvedCustomerName,
    totals,
    settlement,
    accounts
  })

  const { periodDate, transactionDateIso } = buildEffectiveTimestamp(
    params.transactionDate,
    ownerRes.data?.timezone || DEFAULT_TIMEZONE
  )

  const hasQuarantine = totals.items.some((i) => i.trackStock && i.disposition === 'quarantine')

  const rpcPayload = {
    business_id: businessId,
    actor_id: actorId,
    idempotency_key: idempotencyKey.trim(),
    header: {
      customer_id: isGuest ? null : customerRes.data!.id,
      is_guest: isGuest,
      channel: 'Standalone',
      external_reference_no: params.externalReferenceNo?.trim() || null,
      fulfillment_stage: hasQuarantine ? 'received_quarantine' : 'inspected',
      settlement_method: settlement.method,
      reason_code: reasonCode || 'legacy_return',
      reason_note: reasonNote.trim(),
      period_date: periodDate,
      transaction_date: transactionDateIso,
      gross_return_amount: totals.grossReturnAmount,
      restocking_fee: totals.restockingFee,
      net_credit_amount: totals.netCreditAmount,
      store_credit_issued: journals.storeCreditIssued,
      refund_paid_amount: journals.refundPaidAmount,
      approved_by: approvedBy,
      approval_note: approvalNote,
      created_by_name: actorName,
      settlement_json: {
        is_standalone: true,
        requested_method: settlement.method,
        customer_name: resolvedCustomerName,
        is_guest: isGuest,
        dpp_amount: totals.dppAmount,
        tax_total: totals.taxTotal,
        tax_mode: totals.taxMode,
        tax_lines: totals.taxLines,
        refund_account_id: settlement.method === 'refund' ? settlement.refundAccountId : null,
        refund_account_name: settlement.method === 'refund' ? settlement.refundAccountName || null : null,
        target_order_id: settlement.method === 'apply_other_invoice' ? settlement.targetOrderId : null,
        target_order_number: settlement.method === 'apply_other_invoice' ? settlement.targetOrderNumber || null : null,
        allocated_amount: journals.allocatedAmount,
        price_warnings: totals.priceWarnings
      }
    },
    items: totals.items.map((it) => ({
      product_id: it.productId,
      variant_id: it.variantId || null,
      name: it.name,
      variant_name: it.variantName || null,
      sku: it.sku || null,
      qty: it.qty,
      unit_net_price: it.unitPrice,
      line_refund: it.lineRefund,
      unit_cost: it.effectiveUnitCost,
      track_stock: it.trackStock,
      disposition: it.disposition
    })),
    recognition_journal: journals.recognitionJournal,
    settlement_journal: journals.settlementJournal,
    inventory_journal: journals.inventoryJournal,
    cross_invoice_allocation:
      settlement.method === 'apply_other_invoice' && journals.allocatedAmount > 0
        ? {
            target_order_id: settlement.targetOrderId,
            amount: journals.allocatedAmount,
            store_credit_account_id: accounts.storeCredit
          }
        : null
  }

  // 7. Single-Roundtrip ACID Commit
  const { data: rpcRes, error: rpcErr } = await supabaseAdmin.rpc('create_standalone_return_v1', {
    payload: rpcPayload
  })

  if (rpcErr) {
    const status = rpcErr.code === '42501' ? 403 : rpcErr.code === 'P0002' ? 404 : 400
    throw new ReturnError(rpcErr.message || 'Gagal menyimpan Retur Mandiri.', rpcErr.code || 'RPC_ERROR', status)
  }

  const rmaId = rpcRes.rma_id as string

  // Persist optional PKP tax snapshot columns (zero-downtime: tolerates 42703 if Phase 2 SQL not yet applied)
  if (totals.taxTotal > 0 || totals.taxLines.length > 0) {
    await supabaseAdmin
      .from('rma_requests')
      .update({
        tax_total: totals.taxTotal,
        tax_mode: totals.taxMode,
        tax_lines: totals.taxLines
      })
      .eq('id', rmaId)
      .eq('business_id', businessId)
      .then(() => undefined, () => undefined)
  }

  // 8. Post-Commit Non-ACID Hooks
  if (settlement.method === 'apply_other_invoice') {
    try {
      invalidateInvoicesCache(businessId)
    } catch {
      // Non-fatal cache invalidation
    }
  }
  const { data: createdRma } = await supabaseAdmin
    .from('rma_requests')
    .select('*, rma_items(*)')
    .eq('id', rmaId)
    .eq('business_id', businessId)
    .maybeSingle()

  const hydratedRma: RmaRequestRecord | null = createdRma
    ? {
        ...(createdRma as RmaRequestRecord),
        customer: customerRes.data
          ? {
              id: customerRes.data.id,
              name: customerRes.data.name,
              phone: customerRes.data.phone
            }
          : null
      }
    : null

  return {
    idempotent: Boolean(rpcRes.idempotent),
    rmaId,
    rmaNumber: rpcRes.rma_number as string,
    rma: hydratedRma,
    storeCreditBalance:
      rpcRes.store_credit_balance !== null && rpcRes.store_credit_balance !== undefined
        ? Number(rpcRes.store_credit_balance)
        : null,
    allocatedAmount: Number(rpcRes.allocated_amount || 0)
  }
}

export async function voidStandaloneReturnService(
  params: {
    businessId: string
    actorId: string
    rmaId: string
    voidReason: string
  },
  supabaseAdmin: SupabaseClient
) {
  const { businessId, actorId, rmaId, voidReason } = params
  if (!isUuid(businessId) || !isUuid(actorId) || !isUuid(rmaId)) {
    throw new ReturnError('Parameter pembatalan tidak valid.', 'INVALID_PARAMS', 400)
  }
  if (!voidReason || voidReason.trim().length < 5) {
    throw new ReturnError('Alasan pembatalan wajib minimal 5 karakter.', 'INVALID_VOID_REASON', 400)
  }

  const hasAccess = await verifyRmaAccess(businessId, actorId, supabaseAdmin)
  if (!hasAccess) {
    throw new ReturnError('Anda tidak memiliki izin membatalkan Retur Mandiri.', 'FORBIDDEN', 403)
  }

  const { data: rpcRes, error: rpcErr } = await supabaseAdmin.rpc('void_standalone_return_v1', {
    payload: {
      business_id: businessId,
      actor_id: actorId,
      rma_id: rmaId,
      void_reason: voidReason.trim()
    }
  })

  if (rpcErr) {
    const isConflict =
      rpcErr.message?.includes('CREDIT_ALREADY_USED') ||
      rpcErr.message?.includes('VOID_ALLOCATED_NOT_SUPPORTED')
    const status = rpcErr.code === '42501' ? 403 : isConflict ? 409 : 400
    throw new ReturnError(rpcErr.message || 'Gagal membatalkan Retur Mandiri.', rpcErr.code || 'VOID_ERROR', status)
  }

  return {
    success: true,
    idempotent: Boolean(rpcRes?.idempotent),
    rmaId: rpcRes?.rma_id as string,
    rmaNumber: rpcRes?.rma_number as string,
    voidTransactionId: (rpcRes?.void_transaction_id as string) || null
  }
}
