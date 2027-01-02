import { NextResponse } from 'next/server'
import { getApiContext } from '@/lib/apiContext'
import { ReturnError } from '@/lib/pos/returns/types'
import { isUuid } from '@/lib/utils'
import {
  createRmaService,
  getOrderRmaPreview,
  inspectRmaService,
  settleRmaService,
  verifyRmaAccess
} from '@/lib/rma/rmaService'
import { RMA_DISPOSITION_MAP, RmaDisposition, RmaRequestRecord, RmaSettlementMethod } from '@/lib/rma/types'

interface PosReturnItemRow {
  id: string
  business_id?: string | null
  order_id?: string | null
  order_item_ref: string
  product_id?: string | null
  variant_id?: string | null
  name: string
  variant_name?: string | null
  qty?: number | string | null
  unit_net_price?: number | string | null
  line_refund?: number | string | null
  unit_cost?: number | string | null
  disposition?: string | null
  created_at?: string | null
}

interface PosReturnOrderJoin {
  id: string
  order_number: string
  grand_total: number | string | null
  amount_paid: number | string | null
  payment_status: string | null
  status: string | null
  source_platform: string | null
  customers?:
    | { id: string; name: string; phone: string | null }
    | Array<{ id: string; name: string; phone: string | null }>
    | null
}

interface PosReturnRow {
  id: string
  business_id: string
  order_id: string
  return_number: string
  return_kind?: string | null
  customer_id?: string | null
  reason_code?: string | null
  reason_note?: string | null
  gross_refund?: number | string | null
  restocking_fee?: number | string | null
  credit_value?: number | string | null
  exchange_total?: number | string | null
  refund_total?: number | string | null
  payment_in_total?: number | string | null
  store_credit_issued?: number | string | null
  settlement_json?: Record<string, unknown> | null
  transaction_id?: string | null
  cashier_name?: string | null
  created_at: string
  pos_return_items?: PosReturnItemRow[] | null
  orders?: PosReturnOrderJoin | PosReturnOrderJoin[] | null
}

function normalizePosReturnToRmaRecord(pr: PosReturnRow): RmaRequestRecord {
  const creditVal = Number(pr.credit_value || 0)
  const refundTotal = Number(pr.refund_total || 0)
  const storeCreditIssued = Number(pr.store_credit_issued || 0)
  const exchangeTotal = Number(pr.exchange_total || 0)
  const requestedMethod = pr.settlement_json?.requested_method

  const rawOrder = Array.isArray(pr.orders) ? pr.orders[0] || null : pr.orders || null
  const rawCust = rawOrder
    ? Array.isArray(rawOrder.customers)
      ? rawOrder.customers[0] || null
      : rawOrder.customers || null
    : null
  const normalizedOrder: RmaRequestRecord['orders'] = rawOrder
    ? {
        id: rawOrder.id,
        order_number: rawOrder.order_number,
        grand_total: Number(rawOrder.grand_total || 0),
        amount_paid: Number(rawOrder.amount_paid || 0),
        payment_status: rawOrder.payment_status,
        status: rawOrder.status,
        source_platform: rawOrder.source_platform,
        customers: rawCust
      }
    : null

  const settlementMethod: RmaSettlementMethod =
    requestedMethod === 'apply_other_invoice'
      ? 'apply_other_invoice'
      : pr.return_kind === 'exchange'
      ? 'exchange'
      : storeCreditIssued > 0
      ? 'store_credit'
      : refundTotal > 0
      ? 'refund'
      : 'credit_memo'

  const creditMemoAmount = Math.max(
    0,
    creditVal - refundTotal - storeCreditIssued - exchangeTotal
  )

  return {
    id: pr.id,
    business_id: pr.business_id,
    order_id: pr.order_id,
    customer_id: pr.customer_id || null,
    rma_number: pr.return_number,
    channel: 'pos',
    fulfillment_stage: 'inspected',
    settlement_stage: 'settled',
    settlement_method: settlementMethod,
    reason_code: pr.reason_code || 'other',
    reason_note: pr.reason_note || null,
    return_courier: null,
    return_tracking_number: null,
    gross_return_amount: Number(pr.gross_refund || 0),
    restocking_fee: Number(pr.restocking_fee || 0),
    net_credit_amount: creditVal,
    refund_paid_amount: refundTotal,
    credit_memo_amount: creditMemoAmount,
    store_credit_issued: storeCreditIssued,
    exchange_total: exchangeTotal,
    shortfall_collected: Number(pr.payment_in_total || 0),
    settlement_json: pr.settlement_json || null,
    settlement_transaction_id: pr.transaction_id || null,
    created_by_name: pr.cashier_name || null,
    inspected_at: pr.created_at,
    settled_at: pr.created_at,
    created_at: pr.created_at,
    updated_at: pr.created_at,
    orders: normalizedOrder,
    rma_items: (pr.pos_return_items || []).map((it: PosReturnItemRow) => ({
      id: it.id,
      rma_id: pr.id,
      business_id: it.business_id || pr.business_id,
      order_id: it.order_id || pr.order_id,
      order_item_ref: it.order_item_ref,
      product_id: it.product_id || null,
      variant_id: it.variant_id || null,
      name: it.name,
      variant_name: it.variant_name || null,
      sku: null,
      qty: Number(it.qty || 0),
      unit_net_price: Number(it.unit_net_price || 0),
      line_refund: Number(it.line_refund || 0),
      unit_cost: Number(it.unit_cost || 0),
      track_stock: Boolean(it.product_id),
      disposition: (it.disposition as RmaDisposition) || 'restock',
      created_at: it.created_at || pr.created_at
    }))
  }
}

export async function GET(req: Request) {
  try {
    const ctx = await getApiContext({ req })
    if (ctx.error) return ctx.error
    const { businessId, supabaseAdmin } = ctx

    const url = new URL(req.url)
    const mode = url.searchParams.get('mode') || 'list'
    const orderId = url.searchParams.get('order_id')

    // Mode 1: Order/Invoice Returnable Preview (1 parallel RTT)
    if (mode === 'preview' && orderId) {
      if (!isUuid(orderId)) {
        return NextResponse.json({ error: 'order_id tidak valid' }, { status: 400 })
      }
      const preview = await getOrderRmaPreview(businessId, orderId, supabaseAdmin)
      return NextResponse.json({ success: true, ...preview })
    }

    // Safe Pagination & Sanitized Search (AGENTS.md Rule 10)
    const rawPage = parseInt(url.searchParams.get('page') || '1', 10)
    const page = Number.isFinite(rawPage) && rawPage > 0 ? rawPage : 1

    const rawLimit = parseInt(url.searchParams.get('limit') || '50', 10)
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(200, rawLimit) : 50
    const offset = (page - 1) * limit

    const rawSearch = url.searchParams.get('search') || ''
    const search = rawSearch.replace(/[,()]/g, ' ').trim()
    const stageFilter = url.searchParams.get('stage') || 'all'

    const includePosInList =
      Boolean(orderId && isUuid(orderId)) ||
      stageFilter === 'all' ||
      stageFilter === 'settled'
    const fetchWindowEnd = Math.max(limit - 1, offset + limit - 1)

    let query = supabaseAdmin
      .from('rma_requests')
      .select(
        `
        *,
        rma_items (*),
        orders (
          id,
          order_number,
          grand_total,
          amount_paid,
          payment_status,
          status,
          source_platform,
          customers (
            id,
            name,
            phone
          )
        )
      `,
        { count: 'exact' }
      )
      .eq('business_id', businessId)
      .order('created_at', { ascending: false })

    let posQuery = supabaseAdmin
      .from('pos_returns')
      .select(
        `
        id, business_id, order_id, return_number, return_kind, is_full,
        cashier_name, customer_id, reason_code, reason_note,
        gross_refund, restocking_fee, credit_value, exchange_total,
        refund_total, payment_in_total, store_credit_issued,
        settlement_json, transaction_id, created_at,
        pos_return_items (*),
        orders (
          id,
          order_number,
          grand_total,
          amount_paid,
          payment_status,
          status,
          source_platform,
          customers (
            id,
            name,
            phone
          )
        )
      `,
        { count: 'exact' }
      )
      .eq('business_id', businessId)
      .order('created_at', { ascending: false })

    if (orderId && isUuid(orderId)) {
      query = query.eq('order_id', orderId)
      posQuery = posQuery.eq('order_id', orderId)
    } else {
      if (stageFilter === 'awaiting_parcel') {
        query = query.in('fulfillment_stage', ['requested', 'approved'])
      } else if (stageFilter === 'needs_qc') {
        query = query.eq('fulfillment_stage', 'received_quarantine')
      } else if (stageFilter === 'ready_settle') {
        query = query
          .in('fulfillment_stage', ['received_quarantine', 'inspected'])
          .eq('settlement_stage', 'pending')
      } else if (stageFilter === 'settled') {
        query = query.eq('settlement_stage', 'settled')
      } else if (stageFilter === 'standalone') {
        query = query.eq('is_standalone', true)
      }

      if (search) {
        query = query.or(
          `rma_number.ilike.%${search}%,return_tracking_number.ilike.%${search}%,reason_note.ilike.%${search}%,external_reference_no.ilike.%${search}%`
        )
        posQuery = posQuery.or(
          `return_number.ilike.%${search}%,reason_note.ilike.%${search}%`
        )
      }

      query = query.range(0, fetchWindowEnd)
      posQuery = posQuery.range(0, fetchWindowEnd)
    }

    const [listRes, summaryRes, posListRes, posSummaryRes, parityRes] = await Promise.all([
      query,
      orderId
        ? Promise.resolve({ data: null, error: null })
        : supabaseAdmin
            .from('rma_requests')
            .select(
              'order_id, fulfillment_stage, settlement_stage, net_credit_amount, reason_code'
            )
            .eq('business_id', businessId)
            .limit(1000),
      includePosInList
        ? Promise.resolve(posQuery).catch(() => ({ data: [], count: 0, error: null }))
        : Promise.resolve({ data: [], count: 0, error: null }),
      orderId
        ? Promise.resolve({ data: null, error: null })
        : Promise.resolve(
            supabaseAdmin
              .from('pos_returns')
              .select('credit_value, reason_code')
              .eq('business_id', businessId)
              .limit(1000)
          ).catch(() => ({ data: null, error: null })),
      orderId
        ? Promise.resolve({ data: null, error: null })
        : Promise.resolve(
            supabaseAdmin.rpc('fn_audit_store_credit_parity', {
              p_business_id: businessId
            })
          ).catch(() => ({ data: null, error: null }))
    ])

    let effectiveListData = listRes.data
    let effectiveListCount = listRes.count
    let effectiveListError = listRes.error

    // Zero-Downtime Fallback: if DB hasn't applied standalone migration yet (42703 on is_standalone / external_reference_no)
    if (
      effectiveListError &&
      (effectiveListError.code === '42703' ||
        effectiveListError.message?.includes('is_standalone') ||
        effectiveListError.message?.includes('external_reference_no'))
    ) {
      if (stageFilter === 'standalone') {
        effectiveListData = []
        effectiveListCount = 0
        effectiveListError = null
      } else {
        let legacyQuery = supabaseAdmin
          .from('rma_requests')
          .select(
            `
            *,
            rma_items (*),
            orders (
              id, order_number, grand_total, amount_paid, payment_status, status, source_platform,
              customers (id, name, phone)
            )
          `,
            { count: 'exact' }
          )
          .eq('business_id', businessId)
          .order('created_at', { ascending: false })

        if (stageFilter === 'awaiting_parcel') {
          legacyQuery = legacyQuery.in('fulfillment_stage', ['requested', 'approved'])
        } else if (stageFilter === 'needs_qc') {
          legacyQuery = legacyQuery.eq('fulfillment_stage', 'received_quarantine')
        } else if (stageFilter === 'ready_settle') {
          legacyQuery = legacyQuery
            .in('fulfillment_stage', ['received_quarantine', 'inspected'])
            .eq('settlement_stage', 'pending')
        } else if (stageFilter === 'settled') {
          legacyQuery = legacyQuery.eq('settlement_stage', 'settled')
        }
        if (search) {
          legacyQuery = legacyQuery.or(
            `rma_number.ilike.%${search}%,return_tracking_number.ilike.%${search}%,reason_note.ilike.%${search}%`
          )
        }
        const retryRes = await legacyQuery.range(0, fetchWindowEnd)
        effectiveListData = retryRes.data
        effectiveListCount = retryRes.count
        effectiveListError = retryRes.error
      }
    }

    if (effectiveListError) {
      if (
        effectiveListError.code === 'PGRST205' ||
        effectiveListError.code === '42P01' ||
        effectiveListError.message?.includes('does not exist')
      ) {
        return NextResponse.json({
          success: true,
          migrationPending: true,
          rmas: [],
          total: 0,
          page,
          limit,
          summary: {
            awaiting_parcel: 0,
            needs_qc: 0,
            ready_settle: 0,
            settled: 0,
            total_net_credit: 0,
            standalone_count: 0,
            standalone_net_credit: 0,
            linked_count: 0,
            linked_net_credit: 0,
            top_reason: null
          },
          store_credit_parity: null
        })
      }
      return NextResponse.json({ error: effectiveListError.message }, { status: 500 })
    }

    let awaitingParcel = 0
    let needsQc = 0
    let readySettle = 0
    let settled = 0
    let totalNetCredit = 0
    let standaloneCount = 0
    let standaloneNetCredit = 0
    let linkedCount = 0
    let linkedNetCredit = 0
    const reasonCounts: Record<string, number> = {}

    if (Array.isArray(summaryRes.data)) {
      for (const r of summaryRes.data) {
        if (r.fulfillment_stage === 'rejected' || r.fulfillment_stage === 'cancelled') continue
        if (r.fulfillment_stage === 'requested' || r.fulfillment_stage === 'approved') {
          awaitingParcel++
        }
        if (r.fulfillment_stage === 'received_quarantine') {
          needsQc++
        }
        if (
          (r.fulfillment_stage === 'received_quarantine' || r.fulfillment_stage === 'inspected') &&
          r.settlement_stage === 'pending'
        ) {
          readySettle++
        }
        if (r.settlement_stage === 'settled') {
          settled++
        }
        const netVal = Number(r.net_credit_amount || 0)
        totalNetCredit += netVal
        if (!r.order_id) {
          standaloneCount++
          standaloneNetCredit += netVal
        } else {
          linkedCount++
          linkedNetCredit += netVal
        }
        if (r.reason_code) {
          reasonCounts[r.reason_code] = (reasonCounts[r.reason_code] || 0) + 1
        }
      }
    }

    if (Array.isArray(posSummaryRes.data)) {
      for (const pr of posSummaryRes.data) {
        settled++
        const val = Number(pr.credit_value || 0)
        totalNetCredit += val
        linkedCount++
        linkedNetCredit += val
        if (pr.reason_code) {
          reasonCounts[pr.reason_code] = (reasonCounts[pr.reason_code] || 0) + 1
        }
      }
    }

    const rawRmaRows = (effectiveListData || []) as RmaRequestRecord[]
    const standaloneCustIds = Array.from(
      new Set(
        rawRmaRows
          .filter((r) => !r.order_id && isUuid(r.customer_id))
          .map((r) => r.customer_id as string)
      )
    )
    let standaloneCustMap = new Map<string, { id: string; name: string; phone: string | null }>()
    if (standaloneCustIds.length > 0) {
      const { data: custRows } = await supabaseAdmin
        .from('customers')
        .select('id, name, phone')
        .eq('business_id', businessId)
        .in('id', standaloneCustIds)
      if (Array.isArray(custRows)) {
        standaloneCustMap = new Map(
          (custRows as Array<{ id: string; name: string; phone: string | null }>).map((c) => [
            c.id,
            { id: c.id, name: c.name, phone: c.phone || null }
          ])
        )
      }
    }

    const rmaRows = rawRmaRows.map((r) =>
      !r.order_id && r.customer_id && standaloneCustMap.has(r.customer_id)
        ? { ...r, customer: standaloneCustMap.get(r.customer_id) || null }
        : r
    )
    const posRows =
      !posListRes.error && Array.isArray(posListRes.data)
        ? (posListRes.data as unknown as PosReturnRow[]).map(normalizePosReturnToRmaRecord)
        : []

    const mergedRows = [...rmaRows, ...posRows].sort(
      (a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
    )
    const pagedRows =
      orderId && isUuid(orderId) ? mergedRows : mergedRows.slice(offset, offset + limit)
    const totalCount =
      (effectiveListCount ?? rmaRows.length) +
      (!posListRes.error ? (posListRes.count ?? posRows.length) : 0)

    const topReasonEntry = Object.entries(reasonCounts).sort((a, b) => b[1] - a[1])[0]
    const storeCreditParity =
      !parityRes?.error && parityRes?.data && typeof parityRes.data === 'object'
        ? parityRes.data
        : null

    return NextResponse.json({
      success: true,
      rmas: pagedRows,
      total: totalCount,
      page,
      limit,
      summary: {
        awaiting_parcel: awaitingParcel,
        needs_qc: needsQc,
        ready_settle: readySettle,
        settled,
        total_net_credit: totalNetCredit,
        standalone_count: standaloneCount,
        standalone_net_credit: standaloneNetCredit,
        linked_count: linkedCount,
        linked_net_credit: linkedNetCredit,
        top_reason: topReasonEntry ? { code: topReasonEntry[0], count: topReasonEntry[1] } : null
      },
      store_credit_parity: storeCreditParity
    })
  } catch (err: any) {
    if (err instanceof ReturnError) {
      return NextResponse.json({ error: err.message, code: err.code }, { status: err.status })
    }
    console.error('[API RMA GET]', err)
    return NextResponse.json({ error: err.message || 'Internal server error' }, { status: 500 })
  }
}

export async function POST(req: Request) {
  let body: any
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'Payload JSON tidak valid atau kosong' }, { status: 400 })
  }

  try {
    const reqBizId = typeof body?.business_id === 'string' ? body.business_id : undefined
    const ctx = await getApiContext({ req, requestedBusinessId: reqBizId })
    if (ctx.error) return ctx.error
    const { user, businessId, supabase, supabaseAdmin } = ctx

    const hasAccess = await verifyRmaAccess(businessId, user.id, supabaseAdmin)
    if (!hasAccess) {
      return NextResponse.json(
        { error: 'Akses ditolak: Anda tidak memiliki izin untuk memproses Retur / RMA.' },
        { status: 403 }
      )
    }

    const actorName =
      user.user_metadata?.full_name ||
      user.user_metadata?.name ||
      user.email?.split('@')[0] ||
      'Admin'

    const action = String(body?.action || 'create')

    if (action === 'create') {
      const orderId = body?.order_id
      if (!isUuid(orderId)) {
        return NextResponse.json({ error: 'order_id wajib berupa UUID yang valid' }, { status: 400 })
      }

      const rawItems = Array.isArray(body?.items) ? body.items : []
      const res = await createRmaService(
        {
          businessId,
          actorId: user.id,
          actorName,
          orderId,
          items: rawItems.map((i: any) => ({
            ref: String(i.ref || ''),
            qty: Number(i.qty || 0),
            disposition: RMA_DISPOSITION_MAP[i.disposition]
              ? (i.disposition as Exclude<RmaDisposition, 'pending'>)
              : 'restock'
          })),
          reasonCode: String(body?.reason_code || 'defective'),
          reasonNote: body?.reason_note ? String(body.reason_note) : '',
          returnCourier: body?.return_courier ? String(body.return_courier) : '',
          returnTrackingNumber: body?.return_tracking_number
            ? String(body.return_tracking_number)
            : '',
          restockingFeeOverride:
            body?.restocking_fee !== undefined ? Number(body.restocking_fee) : undefined,
          idempotencyKey:
            typeof body?.idempotency_key === 'string' && body.idempotency_key.trim()
              ? body.idempotency_key.trim()
              : undefined,
          expressComplete: Boolean(body?.express_complete),
          settlementMethod: (body?.settlement_method as RmaSettlementMethod) || 'credit_memo',
          refundAccountId: isUuid(body?.refund_account_id) ? body.refund_account_id : null,
          refundMethodLabel: body?.refund_method_label ? String(body.refund_method_label) : null,
          targetOrderId: isUuid(body?.target_order_id) ? body.target_order_id : null
        },
        supabase,
        supabaseAdmin
      )
      return NextResponse.json(res)
    }

    if (action === 'inspect') {
      const rmaId = body?.rma_id
      if (!isUuid(rmaId)) {
        return NextResponse.json({ error: 'rma_id wajib berupa UUID yang valid' }, { status: 400 })
      }

      const rawItems = Array.isArray(body?.items) ? body.items : []
      const res = await inspectRmaService(
        {
          businessId,
          actorId: user.id,
          rmaId,
          items: rawItems
            .filter((i: any) => isUuid(i.rma_item_id))
            .map((i: any) => ({
              rmaItemId: i.rma_item_id,
              disposition: RMA_DISPOSITION_MAP[i.disposition]
                ? (i.disposition as Exclude<RmaDisposition, 'pending'>)
                : 'restock'
            })),
          returnCourier: body?.return_courier ? String(body.return_courier) : undefined,
          returnTrackingNumber: body?.return_tracking_number
            ? String(body.return_tracking_number)
            : undefined
        },
        supabase,
        supabaseAdmin
      )
      return NextResponse.json(res)
    }

    if (action === 'settle') {
      const rmaId = body?.rma_id
      if (!isUuid(rmaId)) {
        return NextResponse.json({ error: 'rma_id wajib berupa UUID yang valid' }, { status: 400 })
      }

      const res = await settleRmaService(
        {
          businessId,
          actorId: user.id,
          actorName,
          rmaId,
          settlementMethod: (body?.settlement_method as RmaSettlementMethod) || 'credit_memo',
          refundAccountId: isUuid(body?.refund_account_id) ? body.refund_account_id : null,
          refundMethodLabel: body?.refund_method_label ? String(body.refund_method_label) : null,
          restockingFeeOverride:
            body?.restocking_fee !== undefined ? Number(body.restocking_fee) : undefined,
          shiftId: isUuid(body?.shift_id) ? body.shift_id : null,
          targetOrderId: isUuid(body?.target_order_id) ? body.target_order_id : null
        },
        supabase,
        supabaseAdmin
      )
      return NextResponse.json(res)
    }

    if (action === 'reject') {
      const rmaId = body?.rma_id
      if (!isUuid(rmaId)) {
        return NextResponse.json({ error: 'rma_id wajib berupa UUID yang valid' }, { status: 400 })
      }
      const rejectNote = String(body?.reason_note || '').trim()
      if (rejectNote.length < 3) {
        return NextResponse.json({ error: 'Alasan pembatalan/penolakan RMA wajib diisi' }, { status: 400 })
      }

      const { data: existing } = await supabaseAdmin
        .from('rma_requests')
        .select('id, fulfillment_stage, settlement_stage, reason_note')
        .eq('id', rmaId)
        .eq('business_id', businessId)
        .single()

      if (!existing) {
        return NextResponse.json({ error: 'Dokumen RMA tidak ditemukan' }, { status: 404 })
      }
      if (existing.settlement_stage === 'settled' || existing.fulfillment_stage === 'inspected') {
        return NextResponse.json(
          { error: 'RMA yang sudah selesai QC atau diselesaikan keuangannya tidak dapat dibatalkan.' },
          { status: 400 }
        )
      }

      const { error: updErr } = await supabaseAdmin
        .from('rma_requests')
        .update({
          fulfillment_stage: 'cancelled',
          settlement_stage: 'not_applicable',
          reason_note: existing.reason_note
            ? `${existing.reason_note} | [BATAL: ${rejectNote}]`
            : `[BATAL: ${rejectNote}]`,
          updated_at: new Date().toISOString()
        })
        .eq('id', rmaId)
        .eq('business_id', businessId)

      if (updErr) {
        return NextResponse.json({ error: updErr.message }, { status: 500 })
      }

      return NextResponse.json({ success: true, message: 'Tiket RMA berhasil dibatalkan.' })
    }

    return NextResponse.json({ error: 'Action tidak dikenali' }, { status: 400 })
  } catch (err: any) {
    if (err instanceof ReturnError) {
      return NextResponse.json({ error: err.message, code: err.code }, { status: err.status })
    }
    console.error('[API RMA POST]', err)
    return NextResponse.json({ error: err.message || 'Internal server error' }, { status: 500 })
  }
}

