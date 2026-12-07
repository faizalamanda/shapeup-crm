import { getApiContext } from '@/lib/apiContext'
import { preparePurchaseLedgerData } from '@/lib/purchaseLedger'
import { invalidateHppCache } from '@/lib/recipeHelper'
import { isUuid } from '@/lib/utils'
import { NextResponse } from 'next/server'

export async function GET(req: Request) {
  const url = new URL(req.url)
  const reqBizId = url.searchParams.get('business_id') || undefined
  const ctx = await getApiContext({ req, requestedBusinessId: reqBizId })
  if (ctx.error) return ctx.error
  const { businessId, supabase } = ctx

  try {
    const id = url.searchParams.get('id')
    const all = url.searchParams.get('all') === 'true'
    const pageParam = url.searchParams.get('page')
    const limitParam = url.searchParams.get('limit')
    const search = url.searchParams.get('search') || ''

    if (id) {
      if (!isUuid(id)) {
        return NextResponse.json({ error: 'Invalid purchase ID' }, { status: 400 })
      }
      const { data: purchase, error: fetchErr } = await supabase
        .from('purchases')
        .select(`
          *,
          suppliers(id, name)
        `)
        .eq('business_id', businessId)
        .eq('id', id)
        .single()

      if (fetchErr) {
        return NextResponse.json({ error: fetchErr.message }, { status: 500 })
      }
      return NextResponse.json(purchase)
    }

    if (all) {
      const { data: purchases, error: fetchErr } = await supabase
        .from('purchases')
        .select(`
          *,
          suppliers(id, name)
        `)
        .eq('business_id', businessId)
        .order('date', { ascending: false })
        .order('created_at', { ascending: false })

      if (fetchErr) {
        return NextResponse.json({ error: fetchErr.message }, { status: 500 })
      }
      return NextResponse.json(purchases)
    }

    // Default pagination: 25 items per page (Vercel Safe Number Parsing)
    const rawPage = parseInt(pageParam || '1', 10)
    const page = Number.isFinite(rawPage) && rawPage > 0 ? rawPage : 1
    const rawLimit = parseInt(limitParam || '25', 10)
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(500, rawLimit) : 25
    const from = (page - 1) * limit
    const to = from + limit - 1

    const sanitizedSearch = search.trim().replace(/[,()]/g, ' ').trim()

    let supplierIds: string[] = []
    if (sanitizedSearch) {
      const { data: matchedSuppliers } = await supabase
        .from('suppliers')
        .select('id')
        .eq('business_id', businessId)
        .ilike('name', `%${sanitizedSearch}%`)
      if (matchedSuppliers && matchedSuppliers.length > 0) {
        supplierIds = matchedSuppliers.map(s => s.id)
      }
    }

    let query = supabase
      .from('purchases')
      .select(`
        *,
        suppliers(id, name)
      `, { count: 'exact' })
      .eq('business_id', businessId)

    if (sanitizedSearch) {
      if (supplierIds.length > 0) {
        query = query.or(`purchase_number.ilike.%${sanitizedSearch}%,supplier_id.in.(${supplierIds.join(',')})`)
      } else {
        query = query.ilike('purchase_number', `%${sanitizedSearch}%`)
      }
    }

    const { data: purchases, count, error: fetchErr } = await query
      .order('date', { ascending: false })
      .order('created_at', { ascending: false })
      .range(from, to)

    if (fetchErr) {
      return NextResponse.json({ error: fetchErr.message }, { status: 500 })
    }

    return NextResponse.json({
      data: purchases || [],
      totalCount: count || 0,
      page,
      limit,
      totalPages: Math.ceil((count || 0) / limit)
    })
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 })
  }
}

export async function POST(req: Request) {
  const body = await req.json().catch(() => null)
  if (!body || typeof body !== 'object') {
    return NextResponse.json({ error: 'Payload JSON tidak valid atau kosong' }, { status: 400 })
  }

  const reqBizId = typeof body.business_id === 'string' ? body.business_id : undefined
  const ctx = await getApiContext({ req, requestedBusinessId: reqBizId })
  if (ctx.error) return ctx.error
  const { businessId, supabase } = ctx

  try {
    const prepared = await preparePurchaseLedgerData(body, businessId, supabase)
    if (!prepared.ok) {
      return NextResponse.json({ error: prepared.error }, { status: prepared.status })
    }

    // Eksekusi Single-Transaction RPC (Zero Tolerance ACID Compliance)
    const { data: rpcRes, error: rpcErr } = await supabase.rpc('create_purchase_transaction_v1', {
      payload: prepared.data
    })

    if (rpcErr) {
      console.error(`[Purchases API] RPC Error: ${rpcErr.message}`)
      return NextResponse.json({ error: `Failed to process purchase: ${rpcErr.message}` }, { status: 500 })
    }

    invalidateHppCache()

    const { data: purchase } = await supabase
      .from('purchases')
      .select('*, suppliers(id, name)')
      .eq('id', rpcRes.purchase_id)
      .single()

    return NextResponse.json(purchase)
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 })
  }
}

export async function PUT(req: Request) {
  const body = await req.json().catch(() => null)
  if (!body || typeof body !== 'object') {
    return NextResponse.json({ error: 'Payload JSON tidak valid atau kosong' }, { status: 400 })
  }

  const reqBizId = typeof body.business_id === 'string' ? body.business_id : undefined
  const ctx = await getApiContext({ req, requestedBusinessId: reqBizId })
  if (ctx.error) return ctx.error
  const { businessId, supabase } = ctx

  try {
    const url = new URL(req.url)
    const id = url.searchParams.get('id') || body.id

    if (!id || !isUuid(id)) {
      return NextResponse.json({ error: 'Missing or invalid purchase ID' }, { status: 400 })
    }

    // 1. Fetch existing purchase
    const { data: oldPurchase, error: getErr } = await supabase
      .from('purchases')
      .select('*')
      .eq('id', id)
      .eq('business_id', businessId)
      .single()

    if (getErr || !oldPurchase) {
      return NextResponse.json({ error: 'Purchase not found' }, { status: 404 })
    }

    if (oldPurchase.payment_status !== 'unpaid' || (oldPurchase.amount_paid || 0) > 0) {
      return NextResponse.json({ error: 'Pembelian tidak dapat diubah karena sudah memiliki riwayat pembayaran/cicilan. Edit hanya dapat dilakukan pada pembelian yang belum terbayar.' }, { status: 400 })
    }

    // Check if there are any payment logs in purchase_payments
    const { count: payCount } = await supabase
      .from('purchase_payments')
      .select('id', { count: 'exact', head: true })
      .eq('purchase_id', id)

    if (payCount && payCount > 0) {
      return NextResponse.json({ error: 'Pembelian tidak dapat diubah karena sudah memiliki riwayat pembayaran.' }, { status: 400 })
    }

    const prepared = await preparePurchaseLedgerData(body, businessId, supabase)
    if (!prepared.ok) {
      return NextResponse.json({ error: prepared.error }, { status: prepared.status })
    }

    // Eksekusi Single-Transaction RPC (Zero Tolerance ACID Compliance)
    const { error: rpcErr } = await supabase.rpc('update_purchase_transaction_v1', {
      payload: {
        ...prepared.data,
        id
      }
    })

    if (rpcErr) {
      console.error(`[Purchases API Edit] RPC Error: ${rpcErr.message}`)
      return NextResponse.json({ error: `Failed to edit purchase: ${rpcErr.message}` }, { status: 500 })
    }

    invalidateHppCache()

    const { data: updatedPurchase } = await supabase
      .from('purchases')
      .select('*, suppliers(id, name)')
      .eq('id', id)
      .single()

    return NextResponse.json(updatedPurchase)
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 })
  }
}

export async function DELETE(req: Request) {
  const url = new URL(req.url)
  const reqBizId = url.searchParams.get('business_id') || undefined
  const ctx = await getApiContext({ req, requestedBusinessId: reqBizId })
  if (ctx.error) return ctx.error
  const { businessId, supabase } = ctx

  try {
    const id = url.searchParams.get('id')

    if (!id || !isUuid(id)) {
      return NextResponse.json({ error: 'Missing or invalid purchase ID' }, { status: 400 })
    }

    // Eksekusi Single-Transaction RPC untuk DELETE (Zero Tolerance ACID)
    const { error: rpcErr } = await supabase.rpc('delete_purchase_transaction_v1', {
      p_business_id: businessId,
      p_purchase_id: id
    })

    if (rpcErr) {
      console.error(`[Purchases API Delete] RPC Error: ${rpcErr.message}`)
      return NextResponse.json({ error: `Failed to delete purchase: ${rpcErr.message}` }, { status: 500 })
    }

    invalidateHppCache()

    return NextResponse.json({ success: true })
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 })
  }
}
