import { NextResponse } from 'next/server'
import { getApiContext } from '@/lib/apiContext'
import { fetchAllSupabaseRows } from '@/lib/chunkedQueryHelper'
import { isUuid } from '@/lib/utils'

export async function GET(req: Request) {
  try {
    const ctx = await getApiContext({ req })
    if (ctx.error) return ctx.error
    const { businessId, supabaseAdmin } = ctx

    const url = new URL(req.url)
    const productIdParam = url.searchParams.get('product_id')
    const supplierIdParam = url.searchParams.get('supplier_id')

    const rows = await fetchAllSupabaseRows<any>((from, to) => {
      let query = supabaseAdmin
        .from('product_aliases')
        .select('id, business_id, product_id, variant_id, supplier_id, alias_name, alias_sku, last_unit_price, conversion_factor, vendor_uom, notes, created_at, updated_at, suppliers(id, name)')
        .eq('business_id', businessId)
        .order('alias_name', { ascending: true })
        .order('id', { ascending: true })
        .range(from, to)

      if (productIdParam && isUuid(productIdParam)) {
        query = query.eq('product_id', productIdParam)
      }
      if (supplierIdParam && isUuid(supplierIdParam)) {
        query = query.or(`supplier_id.eq.${supplierIdParam},supplier_id.is.null`)
      }
      return query
    })

    const aliases = rows.map((row: any) => ({
      id: row.id,
      business_id: row.business_id,
      product_id: row.product_id,
      variant_id: row.variant_id || null,
      supplier_id: row.supplier_id || null,
      supplier_name: row.suppliers?.name || null,
      alias_name: row.alias_name,
      alias_sku: row.alias_sku || null,
      last_unit_price: row.last_unit_price !== null && row.last_unit_price !== undefined ? Number(row.last_unit_price) : null,
      conversion_factor: Number(row.conversion_factor || 1),
      vendor_uom: row.vendor_uom || null,
      notes: row.notes || null,
      created_at: row.created_at,
      updated_at: row.updated_at,
    }))

    return NextResponse.json({ aliases })
  } catch (err: any) {
    // Graceful fallback if migration 20261214154500 has not been applied yet
    if (err?.code === '42P01' || err?.code === 'PGRST205') {
      return NextResponse.json({ aliases: [] })
    }
    console.error('[GET /api/products/aliases] Error:', err)
    return NextResponse.json(
      { error: err?.message || 'Gagal memuat daftar alias produk' },
      { status: 500 }
    )
  }
}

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

    const productId = isUuid(body.product_id) ? body.product_id : null
    const variantId = isUuid(body.variant_id) ? body.variant_id : null
    const supplierId = isUuid(body.supplier_id) ? body.supplier_id : null
    const aliasName = typeof body.alias_name === 'string' ? body.alias_name.trim() : ''
    const aliasSku = typeof body.alias_sku === 'string' ? body.alias_sku.trim() || null : null
    const vendorUom = typeof body.vendor_uom === 'string' ? body.vendor_uom.trim() || null : null
    const notes = typeof body.notes === 'string' ? body.notes.trim() || null : null
    const rawPrice = body.last_unit_price
    const lastUnitPrice = rawPrice !== null && rawPrice !== undefined && rawPrice !== '' && Number.isFinite(Number(rawPrice))
      ? Number(rawPrice)
      : null
    const rawConv = Number(body.conversion_factor)
    const conversionFactor = Number.isFinite(rawConv) && rawConv > 0 ? rawConv : 1

    if (!productId) {
      return NextResponse.json({ error: 'Produk utama wajib dipilih' }, { status: 400 })
    }
    if (!aliasName) {
      return NextResponse.json({ error: 'Nama alias wajib diisi' }, { status: 400 })
    }

    // Verify target product belongs to this business and is active (fallback-safe if archived_at not yet migrated)
    let prod: any = null
    const { data: prodData, error: prodErr } = await supabaseAdmin
      .from('products')
      .select('id, archived_at')
      .eq('id', productId)
      .eq('business_id', businessId)
      .maybeSingle()

    if (prodErr && prodErr.code === '42703') {
      const { data: fbProd, error: fbErr } = await supabaseAdmin
        .from('products')
        .select('id')
        .eq('id', productId)
        .eq('business_id', businessId)
        .maybeSingle()
      if (fbErr) throw fbErr
      prod = fbProd
    } else if (prodErr) {
      throw prodErr
    } else {
      prod = prodData
    }

    if (!prod || prod.archived_at) {
      return NextResponse.json({ error: 'Produk utama tidak ditemukan atau sudah diarsipkan' }, { status: 404 })
    }

    // Safe idempotent check: if an identical alias already exists, update it instead of failing on 23505
    let matchQuery = supabaseAdmin
      .from('product_aliases')
      .select('id')
      .eq('business_id', businessId)
      .eq('product_id', productId)
      .ilike('alias_name', aliasName)

    matchQuery = supplierId ? matchQuery.eq('supplier_id', supplierId) : matchQuery.is('supplier_id', null)
    matchQuery = variantId ? matchQuery.eq('variant_id', variantId) : matchQuery.is('variant_id', null)

    const { data: existingAlias } = await matchQuery.maybeSingle()

    let saved: any = null
    if (existingAlias?.id) {
      const { data: updated, error: updErr } = await supabaseAdmin
        .from('product_aliases')
        .update({
          alias_sku: aliasSku,
          last_unit_price: lastUnitPrice,
          conversion_factor: conversionFactor,
          vendor_uom: vendorUom,
          notes,
          updated_at: new Date().toISOString(),
        })
        .eq('id', existingAlias.id)
        .eq('business_id', businessId)
        .select('id, business_id, product_id, variant_id, supplier_id, alias_name, alias_sku, last_unit_price, conversion_factor, vendor_uom, notes, created_at, updated_at, suppliers(id, name)')
        .single()
      if (updErr) throw updErr
      saved = updated
    } else {
      const { data: inserted, error: insErr } = await supabaseAdmin
        .from('product_aliases')
        .insert({
          business_id: businessId,
          product_id: productId,
          variant_id: variantId,
          supplier_id: supplierId,
          alias_name: aliasName,
          alias_sku: aliasSku,
          last_unit_price: lastUnitPrice,
          conversion_factor: conversionFactor,
          vendor_uom: vendorUom,
          notes,
          created_by: user.id,
        })
        .select('id, business_id, product_id, variant_id, supplier_id, alias_name, alias_sku, last_unit_price, conversion_factor, vendor_uom, notes, created_at, updated_at, suppliers(id, name)')
        .single()
      if (insErr) throw insErr
      saved = inserted
    }

    return NextResponse.json({
      alias: {
        ...saved,
        supplier_name: saved?.suppliers?.name || null,
      },
    })
  } catch (err: any) {
    console.error('[POST /api/products/aliases] Error:', err)
    return NextResponse.json(
      { error: err?.message || 'Gagal menyimpan alias produk' },
      { status: 500 }
    )
  }
}

export async function DELETE(req: Request) {
  try {
    const ctx = await getApiContext({ req })
    if (ctx.error) return ctx.error
    const { businessId, supabaseAdmin } = ctx

    const url = new URL(req.url)
    const id = url.searchParams.get('id')
    if (!id || !isUuid(id)) {
      return NextResponse.json({ error: 'ID alias tidak valid' }, { status: 400 })
    }

    const { error } = await supabaseAdmin
      .from('product_aliases')
      .delete()
      .eq('id', id)
      .eq('business_id', businessId)

    if (error) throw error

    return NextResponse.json({ success: true })
  } catch (err: any) {
    console.error('[DELETE /api/products/aliases] Error:', err)
    return NextResponse.json(
      { error: err?.message || 'Gagal menghapus alias produk' },
      { status: 500 }
    )
  }
}
