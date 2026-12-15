import { NextResponse } from 'next/server'
import { getApiContext } from '@/lib/apiContext'
import { isUuid } from '@/lib/utils'

export async function POST(req: Request) {
  try {
    const body = await req.json().catch(() => null)
    if (!body) {
      return NextResponse.json({ error: 'Payload tidak valid' }, { status: 400 })
    }

    const reqBizId = typeof body.business_id === 'string' ? body.business_id : undefined
    const ctx = await getApiContext({ req, requestedBusinessId: reqBizId })
    if (ctx.error) return ctx.error
    const { user, businessId, supabaseAdmin } = ctx

    const sourceProductId = isUuid(body.source_product_id) ? body.source_product_id : null
    const targetProductId = isUuid(body.target_product_id) ? body.target_product_id : null
    const targetVariantId = isUuid(body.target_variant_id) ? body.target_variant_id : null
    const supplierId = isUuid(body.supplier_id) ? body.supplier_id : null
    const aliasName = typeof body.alias_name === 'string' ? body.alias_name.trim() || null : null
    const aliasSku = typeof body.alias_sku === 'string' ? body.alias_sku.trim() || null : null
    const vendorUom = typeof body.vendor_uom === 'string' ? body.vendor_uom.trim() || null : null
    const rawConv = Number(body.conversion_factor)
    const conversionFactor = Number.isFinite(rawConv) && rawConv > 0 ? rawConv : 1

    if (!sourceProductId || !targetProductId) {
      return NextResponse.json(
        { error: 'Produk asal dan produk utama wajib dipilih.' },
        { status: 400 }
      )
    }

    if (sourceProductId === targetProductId) {
      return NextResponse.json(
        { error: 'Produk asal dan produk utama tidak boleh sama.' },
        { status: 400 }
      )
    }

    const { data, error } = await supabaseAdmin.rpc('merge_product_to_alias_v1', {
      payload: {
        business_id: businessId,
        source_product_id: sourceProductId,
        target_product_id: targetProductId,
        target_variant_id: targetVariantId,
        supplier_id: supplierId,
        alias_name: aliasName,
        alias_sku: aliasSku,
        conversion_factor: conversionFactor,
        vendor_uom: vendorUom,
        user_id: user.id,
      },
    })

    if (error) {
      return NextResponse.json(
        { error: error.message || 'Gagal menggabungkan produk menjadi alias' },
        { status: 400 }
      )
    }

    return NextResponse.json({ result: data })
  } catch (err: any) {
    console.error('[POST /api/products/merge-alias] Error:', err)
    return NextResponse.json(
      { error: err?.message || 'Terjadi kesalahan saat menggabungkan produk' },
      { status: 500 }
    )
  }
}

