import { NextResponse } from 'next/server'
import { getApiContext } from '@/lib/apiContext'
import { preparePurchaseReturnLedgerData } from '@/lib/purchaseReturnLedger'
import { isUuid } from '@/lib/utils'

export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const ctx = await getApiContext({ req })
  if (ctx.error) return ctx.error
  const { businessId, supabase } = ctx

  const { id } = await params
  if (!isUuid(id)) {
    return NextResponse.json({ error: 'ID pembelian tidak valid' }, { status: 400 })
  }

  const { data: returns, error } = await supabase
    .from('purchase_returns')
    .select(
      `
      *,
      items:purchase_return_items(*)
    `
    )
    .eq('business_id', businessId)
    .eq('purchase_id', id)
    .order('return_date', { ascending: false })
    .order('created_at', { ascending: false })

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 500 })
  }

  return NextResponse.json({ returns: returns || [] })
}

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

  const { id } = await params
  if (!isUuid(id)) {
    return NextResponse.json({ error: 'ID pembelian tidak valid' }, { status: 400 })
  }

  try {
    const prepared = await preparePurchaseReturnLedgerData(businessId, id, body, supabase)
    if (!prepared.ok) {
      return NextResponse.json({ error: prepared.error }, { status: prepared.status })
    }

    const { data: rpcRes, error: rpcErr } = await supabase.rpc('create_purchase_return_v1', {
      payload: prepared.data
    })

    if (rpcErr) {
      return NextResponse.json({ error: rpcErr.message }, { status: 400 })
    }

    return NextResponse.json({
      ...(rpcRes as Record<string, unknown>),
      return_number: prepared.data.return_number,
      total: prepared.data.total,
      payable_reduced_amount: prepared.data.payable_reduced_amount,
      cash_refund_amount: prepared.data.cash_refund_amount,
      supplier_credit_amount: prepared.data.supplier_credit_amount
    })
  } catch (err: unknown) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Gagal memproses retur pembelian' },
      { status: 500 }
    )
  }
}

