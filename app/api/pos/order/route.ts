import { getApiContext } from '@/lib/apiContext'
import { resolveGuestCustomerId } from '@/lib/guestCustomer'
import { getOrCreateDefaultAccounts } from '@/lib/accountHelper'
import { syncOrderToLedger } from '@/lib/orderLedger'
import { recordOrderPayment } from '@/lib/paymentLedger'
import { generatePosOrderNumber } from '@/lib/pos/orderNumberHelper'
import { getBusinessTimezone } from '@/lib/localzone'
import { getPriceGuardSettings } from '@/lib/priceGuard/settings'
import { evaluatePriceFloor } from '@/lib/priceGuard/resolvePriceFloor'
import { NextResponse } from 'next/server'
import { after } from 'next/server'

export const preferredRegion = 'sin1'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const LOCAL_FIRST_NUM_RE = /^POS-\d{6}-[A-Z0-9]{2,4}-\d{4,}$/i
const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID_RE.test(v)

// In-memory single-flight lock per client_attempt_id to prevent concurrent race condition
// when a slow initial request (> 5s) is still running on the server while the client's
// offline/timeout reconciliation retry arrives with the same client_attempt_id.
const inFlightCheckoutAttempts = new Map<string, Promise<void>>()

async function settlePriorOrderAllocations(params: {
  validPriorAllocations: any[]
  businessId: string
  orderId: string
  orderNumber: string
  clientAttemptId: string
  paymentMethod?: string | null
  shiftId: string | null
  cashierName: string
  userId: string
  ledgerClient: any
}) {
  const {
    validPriorAllocations,
    businessId,
    orderId,
    orderNumber,
    clientAttemptId,
    paymentMethod,
    shiftId,
    cashierName,
    userId,
    ledgerClient
  } = params

  if (!Array.isArray(validPriorAllocations) || validPriorAllocations.length === 0) return

  const attemptTag = clientAttemptId ? `[attempt:${clientAttemptId}]` : `[checkout:${orderId}]`

  await Promise.all(
    validPriorAllocations.map(async (alloc: any) => {
      try {
        // 1. Idempotency check: skip if this checkout attempt already posted to this prior order
        const { count: existingCount } = await ledgerClient
          .from('order_payments')
          .select('id', { count: 'exact', head: true })
          .eq('order_id', alloc.order_id)
          .ilike('notes', `%${attemptTag}%`)

        if ((existingCount ?? 0) > 0) return

        // 2. Fetch live remaining balance for defensive clamping (prevents throw if another cashier paid partially)
        const { data: livePriorOrder } = await ledgerClient
          .from('orders')
          .select('id, grand_total, amount_paid, status')
          .eq('id', alloc.order_id)
          .eq('business_id', businessId)
          .maybeSingle()

        if (!livePriorOrder || livePriorOrder.status === 'cancelled') return

        let liveRemaining = Math.max(
          0,
          Math.round(Number(livePriorOrder.grand_total || 0) - Number(livePriorOrder.amount_paid || 0))
        )
        if (liveRemaining <= 0) return

        const slices = Array.isArray(alloc.payments) && alloc.payments.length > 0
          ? alloc.payments.filter((s: any) => Number(s?.amount || 0) > 0)
          : [{
              method: String(paymentMethod || 'cash').toLowerCase(),
              amount: Number(alloc.allocated_amount),
              payment_method_account_id: null,
              account_id: null,
              reference_number: null
            }]

        for (const slice of slices) {
          if (liveRemaining <= 0) break
          const requestedAmt = Math.round(Number(slice.amount) || 0)
          const sliceAmt = Math.min(requestedAmt, liveRemaining)
          if (sliceAmt <= 0) continue

          const isCashSlice = slice.method === 'cash' || slice.is_cash === true
          const accId = isUuid(slice.payment_method_account_id)
            ? slice.payment_method_account_id
            : (isUuid(slice.account_id) ? slice.account_id : null)

          await recordOrderPayment({
            businessId,
            orderId: alloc.order_id,
            amount: sliceAmt,
            paymentMethod: isCashSlice ? 'cash' : (slice.method || 'bank'),
            paymentMethodAccountId: accId,
            cashReceived: sliceAmt,
            changeAmount: 0,
            referenceNumber: slice.reference_number || null,
            notes: `Pelunasan Nota Lama via POS #${orderNumber} ${attemptTag}`,
            shiftId,
            cashierName,
            actorId: userId,
            supabase: ledgerClient
          })

          liveRemaining = Math.max(0, liveRemaining - sliceAmt)
        }
      } catch (priorErr: any) {
        console.warn(`[POS Order] Failed settling prior order ${alloc.order_id}:`, priorErr?.message)
      }
    })
  )
}

export async function POST(req: Request) {
  let releaseAttemptLock: (() => void) | null = null
  let lockedAttemptKey: string | null = null

  try {
    const body = await req.json().catch(() => null)
    if (!body) {
      return NextResponse.json({ error: 'Body permintaan tidak valid' }, { status: 400 })
    }

    const reqBizId = typeof body?.business_id === 'string' ? body.business_id : undefined

    // 1. Auth + Business ID — uses JWT fast-path + explicit business scope
    const ctx = await getApiContext({ req, requestedBusinessId: reqBizId })
    if (ctx.error) return ctx.error
    const { user, businessId, supabase, supabaseAdmin } = ctx
    const dbClient = supabaseAdmin || supabase

    const clientAttemptId = typeof body?.client_attempt_id === 'string' ? body.client_attempt_id.trim() : ''

    // Wait if an earlier in-flight request with the exact same client_attempt_id is still executing
    if (clientAttemptId) {
      const attemptKey = `${businessId}:${clientAttemptId}`
      const existingLock = inFlightCheckoutAttempts.get(attemptKey)
      if (existingLock) {
        await existingLock.catch(() => {})
      }
      lockedAttemptKey = attemptKey
      const lockPromise = new Promise<void>((resolve) => {
        releaseAttemptLock = resolve
      })
      inFlightCheckoutAttempts.set(attemptKey, lockPromise)
    }

    // 1a. Idempotency Guard: Prevent duplicate order insertion on network retry / offline flush
    //     Opsi A (Odoo/Square Standard): If initial request succeeded on server with sequential number
    //     (e.g. POS-YYYYMMDD-XXXX) while client timed out (> 5s) and printed an offline receipt
    //     (POS-YYMMDD-OF<TAG>-<SEQ>), merge the printed offline number into raw_source_data for full auditability.
    if (clientAttemptId) {
      const { data: existingOrder } = await dbClient
        .from('orders')
        .select('id, order_number, payment_status, amount_paid, grand_total, raw_source_data, shift_id')
        .eq('business_id', businessId)
        .eq('raw_source_data->>client_attempt_id', clientAttemptId)
        .maybeSingle()

      if (existingOrder) {
        const retryClientOrderNum =
          typeof body?.order_number === 'string' ? body.order_number.trim().toUpperCase() : ''
        const existingRaw =
          existingOrder.raw_source_data && typeof existingOrder.raw_source_data === 'object'
            ? existingOrder.raw_source_data
            : {}

        let reconciledFrom: string | null = existingRaw.reconciled_from_number || null

        if (
          retryClientOrderNum &&
          retryClientOrderNum !== 'MENYINKRONKAN...' &&
          retryClientOrderNum !== String(existingOrder.order_number || '').toUpperCase() &&
          existingRaw.reconciled_from_number !== retryClientOrderNum
        ) {
          reconciledFrom = retryClientOrderNum
          const updatedRaw = {
            ...existingRaw,
            is_offline_fallback: true,
            is_order_number_replaced: true,
            printed_order_number: retryClientOrderNum,
            reconciled_from_number: retryClientOrderNum,
            client_optimistic_number: retryClientOrderNum,
            authoritative_order_number: existingOrder.order_number,
            replacement_reason: body?.offline_fallback_reason || 'slow_network_timeout',
            offline_created_at:
              typeof body?.offline_created_at === 'string'
                ? body.offline_created_at
                : existingRaw.offline_created_at || undefined,
            reconciled_at: new Date().toISOString()
          }

          await dbClient
            .from('orders')
            .update({ raw_source_data: updatedRaw })
            .eq('id', existingOrder.id)
            .eq('business_id', businessId)
        }

        // Retry fallback: ensure any prior order allocations are also idempotently settled
        const retryPriorAllocations = Array.isArray(body?.prior_order_allocations)
          ? body.prior_order_allocations.filter((a: any) => isUuid(a?.order_id) && Number(a?.allocated_amount || 0) > 0)
          : []
        if (retryPriorAllocations.length > 0) {
          await settlePriorOrderAllocations({
            validPriorAllocations: retryPriorAllocations,
            businessId,
            orderId: existingOrder.id,
            orderNumber: existingOrder.order_number,
            clientAttemptId,
            paymentMethod: body?.payment_method,
            shiftId: existingOrder.shift_id || null,
            cashierName: user.user_metadata?.full_name || 'Kasir',
            userId: user.id,
            ledgerClient: dbClient
          })
        }

        return NextResponse.json({
          success: true,
          deduplicated: true,
          order_id: existingOrder.id,
          order_number: existingOrder.order_number,
          reconciled_from_number: reconciledFrom,
          queue_number: existingRaw?.queue_number || 1,
          payment_status: existingOrder.payment_status,
          amount_paid: existingOrder.amount_paid,
          outstanding: Math.max(0, Number(existingOrder.grand_total || 0) - Number(existingOrder.amount_paid || 0))
        }, { status: 200 })
      }
    }

    const { 
      customer_id, 
      items, 
      payment_method, 
      payments, // Optional array for split payments
      amount_paid, // Optional explicit paid amount for partial payments/cicilan
      discount_amount = 0,
      global_discount_amount = undefined,
      grand_total, 
      subtotal, 
      order_number: clientOrderNumber,
      cash_received = 0,
      change_amount = 0,
      register_id = null,
      reference_number = null,
      order_note = null,
      note = null,
      authorizations = [], // Price Guard Authorization tokens/IDs
      prior_order_allocations = [],
      total_customer_remaining_debt = undefined
    } = body

    if (!items || !Array.isArray(items) || items.length === 0) {
      return NextResponse.json({ error: 'Keranjang belanja tidak boleh kosong' }, { status: 400 })
    }

    const numGrandTotal = Number(grand_total) || 0
    const productIds = items.filter((i: any) => !String(i.id).startsWith('custom-')).map((i: any) => i.id)
    const variantIds = Array.from(new Set(
      items
        .map((i: any) => i.variantId || i.variant_id)
        .filter((vid: any) => isUuid(vid))
    ))
    const needsGuestCustomer =
      !customer_id || !isUuid(customer_id) || customer_id === 'guest' || customer_id === '0'

    const isLocalFirst = Boolean(body?.is_local_first)
    const candidateClientOrderNum =
      typeof clientOrderNumber === 'string' &&
      clientOrderNumber.trim() !== '' &&
      clientOrderNumber.trim() !== 'Menyinkronkan...'
        ? clientOrderNumber.trim().toUpperCase()
        : ''
    const isValidLocalFirstNumber = isLocalFirst && LOCAL_FIRST_NUM_RE.test(candidateClientOrderNum)

    // 2 & 3 & 4. Parallel Pre-Checkout Queries (Shift + Products + Variants + PriceGuard + GuestCustomer + Timezone + Accounts + Local-First Collision Check)
    // Reduces sequential network round-trips down to 1 parallel round-trip
    const [
      shiftRes,
      productsRes,
      variantsRes,
      priceGuardSettings,
      guestCustomerId,
      bizRes,
      accountMapRes,
      existingSameNumberRes
    ] = await Promise.all([
      dbClient
        .from('pos_shifts')
        .select('id, register_id, cashier_name')
        .eq('business_id', businessId)
        .eq('user_id', user.id)
        .eq('status', 'open')
        .order('opened_at', { ascending: false })
        .maybeSingle(),
      productIds.length > 0
        ? (async () => {
            let res = await dbClient
              .from('products')
              .select('id, name, sku, type, price, cost_price, stock_type, stock_quantity, prevent_below_hpp, hpp_type')
              .in('id', productIds)
            if (res.error && res.error.message?.includes('prevent_below_hpp')) {
              res = (await dbClient
                .from('products')
                .select('id, name, sku, type, price, cost_price, stock_type, stock_quantity')
                .in('id', productIds)) as any
            }
            return res
          })()
        : Promise.resolve({ data: [] as any[], error: null }),
      variantIds.length > 0
        ? dbClient
            .from('product_variants')
            .select('id, product_id, cost_price, price')
            .in('id', variantIds)
        : Promise.resolve({ data: [] as any[], error: null }),
      getPriceGuardSettings(businessId, ctx.supabaseAdmin),
      needsGuestCustomer
        ? resolveGuestCustomerId(businessId, ctx.supabaseAdmin)
        : Promise.resolve(customer_id as string),
      dbClient
        .from('businesses')
        .select('timezone')
        .eq('id', businessId)
        .maybeSingle(),
      getOrCreateDefaultAccounts(businessId, dbClient).catch(() => null),
      isValidLocalFirstNumber
        ? dbClient
            .from('orders')
            .select('id')
            .eq('business_id', businessId)
            .eq('order_number', candidateClientOrderNum)
            .maybeSingle()
        : Promise.resolve({ data: null, error: null })
    ])

    const { data: activeShift, error: shiftErr } = shiftRes
    if (shiftErr && !shiftErr.message?.includes('does not exist')) {
      return NextResponse.json({ error: 'Gagal memverifikasi status shift kasir' }, { status: 500 })
    }

    if (!activeShift) {
      return NextResponse.json({
        error: 'Sesi kasir belum dibuka. Anda harus membuka shift kasir terlebih dahulu sebelum melayani transaksi.'
      }, { status: 403 })
    }

    const productMap = new Map<string, any>()
    if (productIds.length > 0) {
      if (productsRes.error || !productsRes.data) {
        return NextResponse.json({ error: 'Gagal mengambil data produk' }, { status: 500 })
      }
      productsRes.data.forEach((p: any) => productMap.set(p.id, p))
    }

    const variantMap = new Map<string, any>()
    if (Array.isArray(variantsRes.data)) {
      variantsRes.data.forEach((v: any) => variantMap.set(v.id, v))
    }

    // 3a. Enforce Price Guard Server-Side
    const lineItemsForGuard = items.map((item: any) => {
      const dbProd = productMap.get(item.id)
      const varId = item.variantId || item.variant_id
      const dbVar = varId ? variantMap.get(varId) : null
      const areaMultiplier = Number(item.dimension_spec?.billable_area || 0)

      const rawCostPrice = Number(
        (dbVar?.cost_price && Number(dbVar.cost_price) > 0)
          ? dbVar.cost_price
          : (Number(item.costPrice || 0) > 0
              ? item.costPrice
              : (dbProd?.cost_price || 0))
      )
      const effectiveCostPrice = areaMultiplier > 0
        ? Math.round(areaMultiplier * rawCostPrice)
        : rawCostPrice

      return {
        id: item.id,
        name: dbProd?.name || item.name,
        price: Number(item.price || 0),
        discount: Number(item.discount || 0),
        quantity: Number(item.quantity || 1),
        isCustom: String(item.id).startsWith('custom-'),
        costPrice: effectiveCostPrice,
        preventBelowHpp: Boolean(dbProd?.prevent_below_hpp)
      }
    })

    const computedItemDiscountTotal = lineItemsForGuard.reduce(
      (sum, item) => sum + Math.max(0, Number(item.discount || 0)) * Math.max(0, Number(item.quantity || 1)),
      0
    )
    const derivedGlobalDiscount = Math.max(0, Number(discount_amount || 0) - computedItemDiscountTotal)
    const explicitGlobalDiscount =
      global_discount_amount !== undefined && global_discount_amount !== null
        ? Math.max(0, Number(global_discount_amount) || 0)
        : 0
    const effectiveGlobalDiscountAmount = Math.max(explicitGlobalDiscount, derivedGlobalDiscount)

    const guardResult = evaluatePriceFloor(
      priceGuardSettings,
      lineItemsForGuard,
      effectiveGlobalDiscountAmount
    )

    if (guardResult.isHardBlocked) {
      return NextResponse.json({
        error: 'Terdapat harga item atau diskon di bawah batas HPP minimum. Pengaturan sistem memblokir penjualan di bawah HPP.'
      }, { status: 422 })
    }

    if (guardResult.hasViolations || guardResult.requiresGlobalDiscountAuth) {
      const validAuthList = Array.isArray(authorizations) ? authorizations : []
      if (validAuthList.length === 0) {
        return NextResponse.json({
          error: 'Terdapat harga item atau diskon global yang memerlukan otorisasi Approver terlebih dahulu.'
        }, { status: 422 })
      }
    }

    const requestedQtyByProduct = new Map<string, number>()
    for (const item of items) {
      const isCustom = String(item.id).startsWith('custom-')
      if (isCustom) continue
      const qty = Math.max(0, Number(item.quantity) || 0)
      requestedQtyByProduct.set(item.id, (requestedQtyByProduct.get(item.id) || 0) + qty)
    }

    for (const item of items) {
      const isCustom = String(item.id).startsWith('custom-')
      if (isCustom) continue

      const dbProd = productMap.get(item.id)
      if (!dbProd) {
        return NextResponse.json({ error: `Produk dengan ID ${item.id} tidak ditemukan` }, { status: 404 })
      }

      if (dbProd.stock_type === 'unavailable') {
        return NextResponse.json({ error: `Produk "${dbProd.name}" sedang tidak tersedia untuk dijual.` }, { status: 400 })
      }

      if (dbProd.stock_type === 'tracked') {
        const totalRequestedQty = requestedQtyByProduct.get(item.id) ?? item.quantity
        if (dbProd.stock_quantity < totalRequestedQty) {
          return NextResponse.json({
            error: `Stok untuk "${dbProd.name}" tidak mencukupi. (Tersedia: ${dbProd.stock_quantity}, Diminta: ${totalRequestedQty})`
          }, { status: 400 })
        }
      }
    }

    // 4. Guest Customer resolved from parallel Promise.all above
    const resolvedCustomerId = guestCustomerId

    // 5. Build Payments List & Calculate Status (Multi-Tender / Installment Support)
    const hasExplicitPaymentsArray = Array.isArray(payments)
    const effectivePayments: Array<{
      method: string
      amount: number
      cash_received: number
      change_amount: number
      reference_number: string | null
      notes: string | null
      is_cash?: boolean
      payment_method_account_id?: string | null
      account_id?: string | null
      account_name?: string | null
    }> = hasExplicitPaymentsArray && payments.length > 0
      ? payments.map((p: any) => ({
          method: String(p.method || 'cash').toLowerCase(),
          amount: Number(p.amount) || 0,
          cash_received: Number(p.cash_received || p.amount || 0),
          change_amount: Number(p.change_amount || 0),
          reference_number: p.reference_number || null,
          notes: p.notes || null,
          is_cash: p.is_cash,
          payment_method_account_id: p.payment_method_account_id || p.account_id || null,
          account_id: p.account_id || p.payment_method_account_id || null,
          account_name: p.account_name || null
        }))
      : (hasExplicitPaymentsArray && payments.length === 0 && Number(amount_paid ?? 0) <= 0)
      ? []
      : [
          {
            method: String(payment_method || 'cash').toLowerCase(),
            amount: Number(amount_paid !== undefined ? amount_paid : numGrandTotal) || 0,
            cash_received: Number(cash_received || numGrandTotal) || 0,
            change_amount: Number(change_amount || 0),
            reference_number: reference_number || null,
            notes: null,
            payment_method_account_id: null,
            account_id: null,
            account_name: null
          }
        ]

    const totalPaid = effectivePayments.reduce((sum, p) => sum + p.amount, 0)
    const paymentStatus: 'paid' | 'partial' | 'unpaid' = 
      totalPaid >= numGrandTotal - 0.01 
        ? 'paid' 
        : (totalPaid > 0 ? 'partial' : 'unpaid')

    // 6. Resolve Order Number & Queue Number (Local-First Opsi A OR Atomic Server Sequence)
    const businessTimezone = getBusinessTimezone(bizRes?.data?.timezone)

    const isOfflineFallback = Boolean(body?.is_offline_fallback)
    const candidateOfflineNum = candidateClientOrderNum
    const hasLocalFirstCollision = Boolean(isValidLocalFirstNumber && existingSameNumberRes?.data?.id)

    let orderNumber: string
    let queueNumber: number
    let isOrderNumberReplaced = false
    let reconciledFromNumber: string | null = null
    let replacementReason: string | null = null

    if (isValidLocalFirstNumber && !hasLocalFirstCollision) {
      // Opsi A Local-First: Accept permanent sequential per-device number verbatim (0 extra DB round-trip!)
      orderNumber = candidateClientOrderNum
      const parsedQueue = Number(body?.queue_number)
      queueNumber = Number.isFinite(parsedQueue) && parsedQueue > 0
        ? Math.round(parsedQueue)
        : (parseInt(candidateClientOrderNum.split('-').pop() || '1', 10) || 1)
    } else {
      const gen = await generatePosOrderNumber(businessId, supabaseAdmin || supabase, {
        timezone: businessTimezone,
        prefix: 'POS'
      })
      orderNumber = gen.orderNumber
      queueNumber = gen.queueNumber

      isOrderNumberReplaced = Boolean(
        candidateOfflineNum && candidateOfflineNum.toUpperCase() !== orderNumber.toUpperCase()
      )
      reconciledFromNumber = isOrderNumberReplaced ? candidateOfflineNum : null
      replacementReason = isOrderNumberReplaced
        ? (hasLocalFirstCollision
            ? 'collision_resolved'
            : (typeof body?.offline_fallback_reason === 'string' && body.offline_fallback_reason.trim()
                ? body.offline_fallback_reason.trim()
                : (isOfflineFallback ? 'offline_sync' : 'legacy_reconciled')))
        : null
    }

    // Preserve real client checkout timestamp when syncing from Local-First Outbox / Offline queue
    const rawClientCreatedAt =
      typeof body?.client_created_at === 'string'
        ? body.client_created_at
        : (typeof body?.offline_created_at === 'string' ? body.offline_created_at : null)
    let effectiveOrderDateIso = new Date().toISOString()
    if (rawClientCreatedAt) {
      const parsedMs = Date.parse(rawClientCreatedAt)
      const nowMs = Date.now()
      if (Number.isFinite(parsedMs) && parsedMs <= nowMs + 10 * 60_000 && parsedMs >= nowMs - 30 * 86_400_000) {
        effectiveOrderDateIso = new Date(parsedMs).toISOString()
      }
    }
    let effectivePaymentDateStr = effectiveOrderDateIso.split('T')[0]
    try {
      effectivePaymentDateStr = new Intl.DateTimeFormat('en-CA', {
        timeZone: businessTimezone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
      }).format(new Date(effectiveOrderDateIso))
    } catch {}
    
    const lineItems = items.map((item: any, idx: number) => {
      const isCustom = String(item.id).startsWith('custom-')
      const baseName = isCustom ? (item.name || 'Biaya Kustom') : productMap.get(item.id).name
      const variantName = item.variantName ? String(item.variantName).trim() : null
      const fullName = (variantName && !baseName.toLowerCase().includes(variantName.toLowerCase()))
        ? `${baseName} - ${variantName}`
        : baseName

      const sku = isCustom ? 'CUSTOM' : (productMap.get(item.id).sku || '')
      
      const metaData: any[] = []
      if (item.discount > 0) metaData.push({ key: 'Discount', value: String(item.discount) })
      if (variantName) metaData.push({ key: 'Variant', value: variantName })
      if (item.dimension_spec) {
        metaData.push({
          key: 'Dimensi',
          value: `${item.dimension_spec.length} × ${item.dimension_spec.width} ${item.dimension_spec.input_unit} (${item.dimension_spec.billable_area} ${item.dimension_spec.area_unit})`
        })
      }
      if (item.modifiers && Array.isArray(item.modifiers) && item.modifiers.length > 0) {
        metaData.push({ key: 'Modifiers', value: item.modifiers.map((m: any) => `${m.group}: ${m.name}`).join(', ') })
      }
      if (item.note) metaData.push({ key: 'Note', value: String(item.note) })

      return {
        id: idx + 1,
        name: fullName,
        product_id: item.id,
        variant_id: item.variantId || item.variant_id || null,
        variation_id: item.variantId || item.variant_id || item.variation_id || 0,
        variant_name: variantName,
        cost_price: Number(item.costPrice || item.cost_price || productMap.get(item.id)?.cost_price || 0),
        dimension_spec: item.dimension_spec || null,
        modifiers: item.modifiers || [],
        note: item.note || '',
        quantity: item.quantity,
        tax_class: '',
        subtotal: String(item.price * item.quantity),
        subtotal_tax: '0.00',
        total: String((item.price - (item.discount || 0)) * item.quantity),
        total_tax: '0.00',
        taxes: [],
        meta_data: metaData,
        sku: sku,
        price: item.price
      }
    })

    const isLegacyOrderFormat = /^POS-\d{8}$/i.test(candidateOfflineNum)

    const validPriorAllocations = Array.isArray(prior_order_allocations)
      ? prior_order_allocations.filter((a: any) => isUuid(a?.order_id) && Number(a?.allocated_amount || 0) > 0)
      : []

    const priorSettlementSummaries = validPriorAllocations.map((a: any) => ({
      order_id: a.order_id,
      orderNumber: String(a.order_number || a.orderNumber || a.order_id),
      previousBalance: Math.max(0, Math.round(Number(a.previous_balance || 0))),
      paidAmount: Math.max(0, Math.round(Number(a.allocated_amount || 0))),
      remainingBalance: Math.max(0, Math.round(Number(a.remaining_after || 0)))
    }))

    const rawSourceData = {
      id: orderNumber,
      queue_number: queueNumber,
      client_attempt_id: clientAttemptId || undefined,
      client_optimistic_number: candidateOfflineNum || undefined,
      legacy_order_number: isLegacyOrderFormat ? candidateOfflineNum : undefined,
      printed_order_number: candidateOfflineNum || undefined,
      reconciled_from_number: reconciledFromNumber || undefined,
      authoritative_order_number: orderNumber,
      is_local_first: isLocalFirst || undefined,
      device_tag: typeof body?.device_tag === 'string' && body.device_tag.trim() ? body.device_tag.trim() : undefined,
      is_offline_fallback: (!isLocalFirst && isOfflineFallback) || isOrderNumberReplaced || undefined,
      is_order_number_replaced: isOrderNumberReplaced || undefined,
      replacement_reason: replacementReason || undefined,
      client_created_at:
        typeof body?.client_created_at === 'string' ? body.client_created_at : undefined,
      offline_created_at:
        typeof body?.offline_created_at === 'string' ? body.offline_created_at : undefined,
      reconciled_at: isOrderNumberReplaced ? new Date().toISOString() : undefined,
      status: 'completed',
      currency: 'IDR',
      total: String(numGrandTotal),
      discount_total: String(discount_amount),
      shipping_total: '0.00',
      payment_method: totalPaid <= 0 ? 'unpaid' : (payment_method === 'cash' ? 'cod' : 'bacs'),
      payment_method_title: totalPaid <= 0 ? 'Belum Bayar (Piutang)' : (payment_method === 'cash' ? 'Cash (Tunai)' : 'Bank Card / QRIS'),
      cash_received: Number(cash_received) || 0,
      change_amount: Number(change_amount) || 0,
      payments: effectivePayments,
      amount_paid: totalPaid,
      payment_status: paymentStatus,
      prior_order_settlements: priorSettlementSummaries.length > 0 ? priorSettlementSummaries : undefined,
      total_customer_remaining_debt:
        typeof total_customer_remaining_debt === 'number' && Number.isFinite(total_customer_remaining_debt)
          ? Math.max(0, Math.round(total_customer_remaining_debt))
          : undefined,
      line_items: lineItems,
      customer_note: (order_note || note || '').trim() || undefined,
      notes: (order_note || note || '').trim() || undefined,
      price_authorizations: Array.isArray(authorizations) ? authorizations : []
    }

    const assignedRegisterId = isUuid(register_id) ? register_id : (activeShift.register_id || null)

    const orderPayload: any = {
      business_id: businessId,
      user_id: user.id,
      customer_id: resolvedCustomerId,
      order_number: orderNumber,
      source_platform: 'POS',
      order_date: effectiveOrderDateIso,
      order_date_utc: effectiveOrderDateIso,
      total_qty: items.reduce((acc: number, item: any) => acc + item.quantity, 0),
      subtotal: subtotal || numGrandTotal + discount_amount,
      shipping_cost: 0,
      discount_amount: discount_amount,
      other_fees: 0,
      grand_total: numGrandTotal,
      payment_method: totalPaid <= 0 ? null : (payment_method === 'cash' ? 'Cash' : (effectivePayments.length > 1 ? 'Split Payment' : 'Bank/QRIS')),
      status: 'completed',
      payment_status: paymentStatus,
      amount_paid: totalPaid,
      items_json: lineItems,
      raw_source_data: rawSourceData,
      shift_id: activeShift.id,
      register_id: assignedRegisterId
    }

    const { data: order, error: orderInsertErr } = await dbClient
      .from('orders')
      .insert(orderPayload)
      .select('id')
      .single()

    if (orderInsertErr) {
      // Multi-server race condition recovery: if another server (Vercel/Coolify) inserted the exact
      // same client_attempt_id concurrently, recover the winning row cleanly as idempotent 200 OK.
      if (orderInsertErr.code === '23505' && clientAttemptId) {
        const { data: winningOrder } = await dbClient
          .from('orders')
          .select('id, order_number, payment_status, amount_paid, grand_total, raw_source_data')
          .eq('business_id', businessId)
          .eq('raw_source_data->>client_attempt_id', clientAttemptId)
          .maybeSingle()

        if (winningOrder) {
          const winRaw =
            winningOrder.raw_source_data && typeof winningOrder.raw_source_data === 'object'
              ? winningOrder.raw_source_data
              : {}
          return NextResponse.json({
            success: true,
            deduplicated: true,
            order_id: winningOrder.id,
            order_number: winningOrder.order_number,
            reconciled_from_number: winRaw?.reconciled_from_number || null,
            queue_number: winRaw?.queue_number || 1,
            payment_status: winningOrder.payment_status,
            amount_paid: winningOrder.amount_paid,
            outstanding: Math.max(0, Number(winningOrder.grand_total || 0) - Number(winningOrder.amount_paid || 0))
          }, { status: 200 })
        }
      }
      return NextResponse.json({ error: 'Gagal membuat pesanan: ' + orderInsertErr.message }, { status: 500 })
    }

    // 7. Insert Order Payments (Single Source of Truth)
    try {
      const accountMap = accountMapRes || (await getOrCreateDefaultAccounts(businessId, dbClient))

      let shiftCashAccId = accountMap['101000']
      if (assignedRegisterId) {
        const { data: regData } = await dbClient
          .from('pos_registers')
          .select('account_id')
          .eq('id', assignedRegisterId)
          .maybeSingle()
        if (regData?.account_id) shiftCashAccId = regData.account_id
      }

      const paymentInserts = effectivePayments
        .filter((p) => p.amount > 0)
        .map((p) => {
          const isCash = p.method === 'cash' || p.is_cash === true
          const customAccId = p.payment_method_account_id || p.account_id
          const accId = isUuid(customAccId)
            ? customAccId
            : (isCash ? shiftCashAccId : accountMap['101200'])
          return {
            business_id: businessId,
            order_id: order.id,
            shift_id: activeShift.id,
            date: effectivePaymentDateStr,
            amount: p.amount,
            payment_method: isCash ? 'cash' : (p.method || 'bank'),
            payment_method_account_id: isUuid(accId) ? accId : null,
            cash_received: p.cash_received || p.amount,
            change_amount: p.change_amount || 0,
            reference_number: p.reference_number || null,
            notes:
              p.notes ||
              (p.account_name
                ? `Pembayaran POS #${orderNumber}${reconciledFromNumber ? ` (Struk Offline: #${reconciledFromNumber})` : ''} via ${p.account_name}`
                : `Pembayaran POS #${orderNumber}${reconciledFromNumber ? ` (Struk Offline: #${reconciledFromNumber})` : ''}`),
            payment_kind: 'payment'
          }
        })

      if (paymentInserts.length > 0) {
        const { error: payErr } = await dbClient
          .from('order_payments')
          .insert(paymentInserts)

        if (payErr) {
          console.warn('[POS Order] order_payments insert warning:', payErr.message)
        }
      }
    } catch (payExc) {
      console.warn('[POS Order] Exception inserting order payments:', payExc)
    }

    const fullOrder = { id: order.id, ...orderPayload }

    // 7b. Process FIFO AR Settlement for Prior Unpaid Orders (Nota Berjalan Piutang)
    if (validPriorAllocations.length > 0) {
      await settlePriorOrderAllocations({
        validPriorAllocations,
        businessId,
        orderId: order.id,
        orderNumber,
        clientAttemptId,
        paymentMethod: payment_method,
        shiftId: activeShift.id,
        cashierName: activeShift.cashier_name || 'Kasir',
        userId: user.id,
        ledgerClient: dbClient
      })
    }

    // 8. Record Ledger transaction, stock reduction & journal lines in background
    after(async () => {
      try {
        const syncRes = await syncOrderToLedger(order.id, dbClient, fullOrder)
        if (!syncRes.success) {
          console.error(`[Background Sync] Failed to sync order ${order.id} to ledger:`, syncRes.message)
        }
      } catch (syncErr) {
        console.error(`[Background Sync] Exception syncing order ${order.id}:`, syncErr)
      }
    })

    return NextResponse.json({
      success: true,
      order_id: order.id,
      order_number: orderNumber,
      reconciled_from_number: reconciledFromNumber,
      queue_number: queueNumber,
      payment_status: paymentStatus,
      amount_paid: totalPaid,
      outstanding: Math.max(0, numGrandTotal - totalPaid)
    }, { status: 200 })

  } catch (err: any) {
    console.error('POS Checkout Error:', err)
    return NextResponse.json({ error: err.message || 'Internal server error' }, { status: 500 })
  } finally {
    if (releaseAttemptLock) {
      ;(releaseAttemptLock as () => void)()
    }
    if (lockedAttemptKey) {
      inFlightCheckoutAttempts.delete(lockedAttemptKey)
    }
  }
}
