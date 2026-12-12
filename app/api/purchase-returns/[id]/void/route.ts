import { NextResponse } from 'next/server'
import { getApiContext } from '@/lib/apiContext'
import { isUuid } from '@/lib/utils'

export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const body = await req.json().catch(() => ({}))
  const reqBizId =
    body && typeof body === 'object' && typeof body.business_id === 'string'
      ? body.business_id
      : undefined
  const ctx = await getApiContext({ req, requestedBusinessId: reqBizId })
  if (ctx.error) return ctx.error
  const { businessId, supabase } = ctx

  const { id } = await params
  if (!isUuid(id)) {
    return NextResponse.json({ error: 'ID retur tidak valid' }, { status: 400 })
  }

  const reason =
    body && typeof body === 'object' && typeof body.reason === 'string'
      ? body.reason.trim()
      : null

  const { data, error } = await supabase.rpc('void_purchase_return_v1', {
    p_business_id: businessId,
    p_return_id: id,
    p_reason: reason || null
  })

  if (error) {
    return NextResponse.json({ error: error.message }, { status: 400 })
  }

  return NextResponse.json(data)
}

