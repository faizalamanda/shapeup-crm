import { getApiContext } from '@/lib/apiContext'
import { preparePurchaseReceiptLedgerData } from '@/lib/purchaseLedger'
import { invalidateHppCache } from '@/lib/recipeHelper'
import { isUuid } from '@/lib/utils'
import { NextResponse } from 'next/server'

export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const body = await req.json().catch(() => null)
  if (!body || typeof body !== 'object') {
    return NextResponse.json({ error: 'Payload JSON tidak valid atau kosong' }, { status: 400 })
  }

  const reqBizId = typeof body.business_id === 'string' ? body.business_id : undefined
  const ctx = await getApiContext({ req, requestedBusinessId: reqBizId })
  if (ctx.error) return ctx.error
  const { businessId, supabase } = ctx

  try {
    const { id } = await params
    if (!isUuid(id)) {
      return NextResponse.json({ error: 'ID pembelian tidak valid' }, { status: 400 })
    }

    const prepared = await preparePurchaseReceiptLedgerData(
      {
        purchaseId: id,
        receivedDate: typeof body.received_date === 'string' ? body.received_date : '',
        receiptNumber: typeof body.receipt_number === 'string' ? body.receipt_number.trim() : null,
        notes: typeof body.notes === 'string' ? body.notes.trim() : null,
        attachmentUrl: typeof body.attachment_url === 'string' ? body.attachment_url.trim() : null,
        items: Array.isArray(body.items) ? body.items : []
      },
      businessId,
      supabase
    )

    if (!prepared.ok) {
      return NextResponse.json({ error: prepared.error }, { status: prepared.status })
    }

    const { data: rpcRes, error: rpcErr } = await supabase.rpc('receive_purchase_goods_v1', {
      payload: prepared.data
    })

    if (rpcErr) {
      return NextResponse.json({ error: rpcErr.message }, { status: 400 })
    }

    invalidateHppCache()
    return NextResponse.json(rpcRes)
  } catch (err: unknown) {
    return NextResponse.json({ error: err instanceof Error ? err.message : 'Internal server error' }, { status: 500 })
  }
}

