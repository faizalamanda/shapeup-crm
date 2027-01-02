import { NextResponse } from 'next/server'
import { getApiContext } from '@/lib/apiContext'
import { ReturnError } from '@/lib/pos/returns/types'
import { isUuid } from '@/lib/utils'
import {
  createStandaloneReturnService,
  getStandaloneReturnOptions
} from '@/lib/rma/standaloneService'
import type { StandaloneDisposition } from '@/lib/rma/types'

export const preferredRegion = 'sin1'

export async function GET(req: Request) {
  try {
    const url = new URL(req.url)
    const requestedBusinessId = url.searchParams.get('business_id') || undefined
    const customerId = url.searchParams.get('customer_id')

    const ctx = await getApiContext({ req, requestedBusinessId })
    if (ctx.error) return ctx.error
    const { businessId, user, supabaseAdmin } = ctx

    const options = await getStandaloneReturnOptions(
      businessId,
      isUuid(customerId) ? customerId : null,
      user.id,
      supabaseAdmin
    )

    return NextResponse.json({ success: true, ...options })
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : 'Gagal memuat opsi Retur Mandiri'
    return NextResponse.json({ error: msg }, { status: 500 })
  }
}

interface RawStandaloneItemPayload {
  product_id?: unknown
  variant_id?: unknown
  name?: unknown
  variant_name?: unknown
  sku?: unknown
  qty?: unknown
  unit_price?: unknown
  override_unit_cost?: unknown
  disposition?: unknown
}

export async function POST(req: Request) {
  try {
    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'Payload JSON tidak valid.' }, { status: 400 })
    }

    const requestedBusinessId =
      typeof body.business_id === 'string' ? body.business_id : undefined
    const ctx = await getApiContext({ req, requestedBusinessId })
    if (ctx.error) return ctx.error
    const { businessId, user, supabaseAdmin } = ctx

    const allowedDispositions = new Set<StandaloneDisposition>([
      'restock',
      'quarantine',
      'writeoff',
      'no_return'
    ])
    const rawItems: RawStandaloneItemPayload[] = Array.isArray(body.items)
      ? (body.items as RawStandaloneItemPayload[])
      : []
    const items = rawItems.map((it) => {
      const disp = String(it?.disposition || 'restock') as StandaloneDisposition
      if (!allowedDispositions.has(disp)) {
        throw new ReturnError(`Disposisi barang tidak valid: ${disp}`, 'INVALID_DISPOSITION', 400)
      }
      return {
        productId: isUuid(it?.product_id) ? String(it.product_id) : null,
        variantId: isUuid(it?.variant_id) ? String(it.variant_id) : null,
        name: String(it?.name || 'Produk').trim(),
        variantName: it?.variant_name ? String(it.variant_name).trim() : null,
        sku: it?.sku ? String(it.sku).trim() : null,
        qty: Number(it?.qty || 0),
        unitPrice: Number(it?.unit_price || 0),
        overrideUnitCost:
          it?.override_unit_cost !== undefined && it?.override_unit_cost !== null
            ? Number(it.override_unit_cost)
            : null,
        disposition: disp
      }
    })

    const settlementMethod = String(body.settlement_method || '')
    if (
      settlementMethod !== 'store_credit' &&
      settlementMethod !== 'apply_other_invoice' &&
      settlementMethod !== 'refund'
    ) {
      return NextResponse.json(
        { error: 'Metode penyelesaian harus store_credit, apply_other_invoice, atau refund.' },
        { status: 400 }
      )
    }

    const userMeta = user.user_metadata as Record<string, unknown> | undefined
    const actorName =
      (typeof userMeta?.full_name === 'string' && userMeta.full_name) ||
      user.email ||
      'Admin'

    const rawTaxIds = Array.isArray(body.tax_ids)
      ? body.tax_ids.filter((id): id is string => typeof id === 'string' && isUuid(id))
      : []
    const taxMode = body.tax_mode === 'inclusive' ? 'inclusive' : 'exclusive'

    const result = await createStandaloneReturnService(
      {
        businessId,
        actorId: user.id,
        actorName: String(actorName),
        idempotencyKey: String(body.idempotency_key || ''),
        customerId: isUuid(body.customer_id) ? String(body.customer_id) : null,
        customerName: body.customer_name ? String(body.customer_name) : null,
        transactionDate: body.transaction_date ? String(body.transaction_date) : null,
        externalReferenceNo: body.external_reference_no ? String(body.external_reference_no) : null,
        reasonCode: String(body.reason_code || 'legacy_return'),
        reasonNote: String(body.reason_note || ''),
        restockingFee: Number(body.restocking_fee || 0),
        taxIds: rawTaxIds,
        taxMode,
        items,
        settlementMethod,
        targetOrderId: isUuid(body.target_order_id) ? String(body.target_order_id) : null,
        refundAccountId: isUuid(body.refund_account_id) ? String(body.refund_account_id) : null,
        shiftId: isUuid(body.shift_id) ? String(body.shift_id) : null,
        approverId: isUuid(body.approver_id) ? String(body.approver_id) : null,
        approverPin: body.approver_pin ? String(body.approver_pin) : null
      },
      supabaseAdmin
    )

    return NextResponse.json({ success: true, ...result })
  } catch (err: unknown) {
    if (err instanceof ReturnError) {
      return NextResponse.json(
        { error: err.message, code: err.code },
        { status: err.status }
      )
    }
    const msg = err instanceof Error ? err.message : 'Gagal memproses Retur Mandiri.'
    return NextResponse.json({ error: msg }, { status: 500 })
  }
}
