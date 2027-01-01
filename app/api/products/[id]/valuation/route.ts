import { NextResponse } from 'next/server'
import { getApiContext } from '@/lib/apiContext'
import { getProductValuationDetail } from '@/lib/costing'
import { isUuid } from '@/lib/utils'

export const preferredRegion = 'sin1'

export async function GET(
  req: Request,
  context: { params: Promise<{ id: string }> }
) {
  try {
    const ctx = await getApiContext({ req })
    if (ctx.error) return ctx.error
    const { businessId, supabaseAdmin } = ctx

    const { id: productId } = await context.params
    if (!isUuid(productId)) {
      return NextResponse.json({ error: 'ID produk tidak valid.' }, { status: 400 })
    }

    const url = new URL(req.url)
    const rawVariantId = url.searchParams.get('variant_id')
    const variantId = isUuid(rawVariantId) ? rawVariantId : null

    const { data, error } = await getProductValuationDetail(
      supabaseAdmin,
      businessId,
      productId,
      variantId
    )

    if (error) {
      return NextResponse.json({ error }, { status: 400 })
    }

    return NextResponse.json({ success: true, valuation: data })
  } catch (err: any) {
    console.error('[GET /api/products/[id]/valuation] Error:', err)
    return NextResponse.json({ error: err.message || 'Internal Server Error' }, { status: 500 })
  }
}
