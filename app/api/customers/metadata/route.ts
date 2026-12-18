import { NextResponse } from 'next/server'
import { getApiContext } from '@/lib/apiContext'
import { isUuid } from '@/lib/utils'

export async function POST(req: Request) {
  try {
    const body = await req.json().catch(() => null)
    const reqBizId = typeof body?.business_id === 'string' && isUuid(body.business_id)
      ? body.business_id
      : undefined

    const ctx = await getApiContext({ req, requestedBusinessId: reqBizId })
    if (ctx.error) return ctx.error

    const { businessId, supabaseAdmin } = ctx
    const rawIds = Array.isArray(body?.ids) ? body.ids : []
    const ids = rawIds.filter((id: unknown): id is string => typeof id === 'string' && isUuid(id))

    if (ids.length === 0) {
      return NextResponse.json({ success: true, metadataMap: {} })
    }

    const { data: customersData, error: fetchErr } = await supabaseAdmin
      .from('customers')
      .select('id, metadata')
      .eq('business_id', businessId)
      .in('id', ids)

    if (fetchErr) throw fetchErr

    const metadataMap: Record<string, any> = {}
    customersData?.forEach((c: any) => {
      metadataMap[c.id] = c.metadata || {}
    })

    return NextResponse.json({ success: true, metadataMap })
  } catch (err: any) {
    console.error('[ShapeUp] Customer metadata fetch error:', err)
    return NextResponse.json({ error: err.message || 'Gagal memuat metadata pelanggan' }, { status: 500 })
  }
}
