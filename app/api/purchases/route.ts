import { getApiContext } from '@/lib/apiContext'
import { preparePurchaseLedgerData } from '@/lib/purchaseLedger'
import { invalidateHppCache } from '@/lib/recipeHelper'
import { isUuid } from '@/lib/utils'
import { fetchAllSupabaseRows } from '@/lib/chunkedQueryHelper'
import { getLocalDateString } from '@/lib/timeUtils'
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
    const view = url.searchParams.get('view') || 'all'
    const todayParam = url.searchParams.get('today') || ''
    // Client sends today's date in the business timezone; fallback to server default timezone
    const today = /^\d{4}-\d{2}-\d{2}$/.test(todayParam) ? todayParam : getLocalDateString()

    // Zoho-style summary cards (Single Source of Truth from GL 201000 via v_purchase_ledger_balances)
    if (url.searchParams.get('summary') === 'true') {
      const [openRows, glRes] = await Promise.all([
        fetchAllSupabaseRows<{ id: string; grand_total: number; amount_paid: number; due_date: string | null }>(
          (from, to) =>
            supabase
              .from('purchases')
              .select('id, grand_total, amount_paid, due_date')
              .eq('business_id', businessId)
              .eq('document_status', 'ordered')
              .neq('payment_status', 'paid')
              .order('id', { ascending: true })
              .range(from, to)
        ),
        supabase
          .from('v_purchase_ledger_balances')
          .select('purchase_id, gl_payable_balance')
          .eq('business_id', businessId)
      ])
      const glMap = new Map<string, number>()
      if (!glRes.error && Array.isArray(glRes.data)) {
        for (const row of glRes.data) {
          glMap.set(row.purchase_id, Number(row.gl_payable_balance || 0))
        }
      }
      const soonLimit = new Date(Date.UTC(+today.slice(0, 4), +today.slice(5, 7) - 1, +today.slice(8, 10) + 7))
        .toISOString()
        .slice(0, 10)
      const summary = { totalPayable: 0, overdueAmount: 0, overdueCount: 0, dueSoonAmount: 0, dueSoonCount: 0, paidThisMonth: 0 }
      for (const r of openRows) {
        const remaining = glMap.has(r.id) ? glMap.get(r.id)! : Math.max(0, Number(r.grand_total || 0) - Number(r.amount_paid || 0))
        summary.totalPayable += remaining
        if (remaining > 0 && r.due_date && r.due_date < today) {
          summary.overdueAmount += remaining
          summary.overdueCount++
        } else if (remaining > 0 && r.due_date && r.due_date <= soonLimit) {
          summary.dueSoonAmount += remaining
          summary.dueSoonCount++
        }
      }
      const monthStart = `${today.slice(0, 7)}-01`
      const payRows = await fetchAllSupabaseRows<{ amount: number }>((from, to) =>
        supabase
          .from('purchase_payments')
          .select('amount')
          .eq('business_id', businessId)
          .neq('status', 'void')
          .gte('date', monthStart)
          .lte('date', today)
          .order('id', { ascending: true })
          .range(from, to)
      )
      summary.paidThisMonth = payRows.reduce((s, r) => s + Number(r.amount || 0), 0)
      return NextResponse.json(summary)
    }

    if (id) {
      if (!isUuid(id)) {
        return NextResponse.json({ error: 'Invalid purchase ID' }, { status: 400 })
      }
      const [{ data: purchase, error: fetchErr }, { data: glRow, error: glErr }] = await Promise.all([
        supabase
          .from('purchases')
          .select(`
            *,
            suppliers(id, name),
            purchase_items(*),
            purchase_receipts(*, purchase_receipt_items(*))
          `)
          .eq('business_id', businessId)
          .eq('id', id)
          .single(),
        supabase
          .from('v_purchase_ledger_balances')
          .select('gl_payable_balance')
          .eq('business_id', businessId)
          .eq('purchase_id', id)
          .maybeSingle()
      ])

      if (fetchErr) {
        return NextResponse.json({ error: fetchErr.message }, { status: 500 })
      }
      return NextResponse.json({
        ...purchase,
        gl_payable_balance: !glErr && glRow ? Number(glRow.gl_payable_balance || 0) : undefined
      })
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

    if (view === 'draft') {
      query = query.eq('document_status', 'draft')
    } else if (view === 'ordered') {
      query = query.eq('document_status', 'ordered')
    } else if (view === 'awaiting_goods') {
      query = query.eq('document_status', 'ordered').neq('receipt_status', 'full')
    } else if (view === 'unpaid') {
      query = query.eq('document_status', 'ordered').neq('payment_status', 'paid')
    } else if (view === 'overdue') {
      query = query.eq('document_status', 'ordered').neq('payment_status', 'paid').lt('due_date', today)
    } else if (view === 'completed') {
      query = query.eq('document_status', 'ordered').eq('receipt_status', 'full').eq('payment_status', 'paid')
    } else if (view === 'void') {
      query = query.eq('document_status', 'void')
    }

    const sortFieldParam = url.searchParams.get('sortField') || 'date'
    const allowedSort = ['date', 'purchase_number', 'due_date', 'grand_total']
    const sortField = allowedSort.includes(sortFieldParam) ? sortFieldParam : 'date'
    const ascending = url.searchParams.get('sortOrder') === 'asc'

    if (sanitizedSearch) {
      if (supplierIds.length > 0) {
        query = query.or(`purchase_number.ilike.%${sanitizedSearch}%,supplier_reference.ilike.%${sanitizedSearch}%,supplier_id.in.(${supplierIds.join(',')})`)
      } else {
        query = query.or(`purchase_number.ilike.%${sanitizedSearch}%,supplier_reference.ilike.%${sanitizedSearch}%`)
      }
    }

    const { data: purchases, count, error: fetchErr } = await query
      .order(sortField, { ascending, nullsFirst: false })
      .order('created_at', { ascending: false })
      .range(from, to)

    if (fetchErr) {
      return NextResponse.json({ error: fetchErr.message }, { status: 500 })
    }

    const rows = purchases || []
    const ids = rows.map(r => r.id)
    const glMap = new Map<string, number>()
    if (ids.length > 0) {
      const { data: glRows, error: glErr } = await supabase
        .from('v_purchase_ledger_balances')
        .select('purchase_id, gl_payable_balance')
        .eq('business_id', businessId)
        .in('purchase_id', ids)
      if (!glErr && Array.isArray(glRows)) {
        for (const g of glRows) {
          glMap.set(g.purchase_id, Number(g.gl_payable_balance || 0))
        }
      }
    }

    const enriched = rows.map(r => ({
      ...r,
      gl_payable_balance: glMap.has(r.id) ? glMap.get(r.id)! : undefined
    }))

    return NextResponse.json({
      data: enriched,
      totalCount: count || 0,
      page,
      limit,
      totalPages: Math.ceil((count || 0) / limit)
    })
  } catch (err: unknown) {
    return NextResponse.json({ error: err instanceof Error ? err.message : 'Internal server error' }, { status: 500 })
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
    const docMode = typeof body.document_status === 'string' ? body.document_status : 'ordered_and_received'
    const prepared = await preparePurchaseLedgerData(body, businessId, supabase, {
      useInTransitAccount: docMode === 'ordered'
    })
    if (!prepared.ok) {
      return NextResponse.json({ error: prepared.error }, { status: prepared.status })
    }

    const wasManualNumber = typeof body.purchase_number === 'string' && body.purchase_number.trim().length > 0
    const isDuplicateErr = (msg?: string, code?: string) =>
      code === '23505' || Boolean(msg && (msg.includes('23505') || msg.includes('purchases_business_id_purchase_number_key') || msg.toLowerCase().includes('duplicate key')))

    if (docMode === 'draft' || docMode === 'ordered') {
      let { data: rpcRes, error: rpcErr } = await supabase.rpc('save_purchase_draft_v1', {
        payload: { ...prepared.data, document_status: docMode }
      })
      if (rpcErr && !wasManualNumber && isDuplicateErr(rpcErr.message, rpcErr.code)) {
        const retryPayload = { ...prepared.data, purchase_number: `PUR-${Date.now().toString().slice(-6)}`, document_status: docMode }
        const retry = await supabase.rpc('save_purchase_draft_v1', { payload: retryPayload })
        rpcRes = retry.data
        rpcErr = retry.error
      }
      if (rpcErr) {
        if (wasManualNumber && isDuplicateErr(rpcErr.message, rpcErr.code)) {
          return NextResponse.json(
            {
              code: 'DUPLICATE_PURCHASE_NUMBER',
              error: `Nomor pembelian "${prepared.data.purchase_number}" sudah digunakan. Silakan gunakan nomor lain atau kosongkan agar dibuat otomatis.`
            },
            { status: 409 }
          )
        }
        return NextResponse.json({ error: `Failed to save purchase: ${rpcErr.message}` }, { status: 500 })
      }
      const { data: purchase } = await supabase
        .from('purchases')
        .select('*, suppliers(id, name)')
        .eq('id', rpcRes.purchase_id)
        .single()
      return NextResponse.json(purchase)
    }

    // Eksekusi Single-Transaction RPC (Zero Tolerance ACID Compliance)
    let { data: rpcRes, error: rpcErr } = await supabase.rpc('create_purchase_transaction_v1', {
      payload: prepared.data
    })

    if (rpcErr && !wasManualNumber && isDuplicateErr(rpcErr.message, rpcErr.code)) {
      const retry = await supabase.rpc('create_purchase_transaction_v1', {
        payload: { ...prepared.data, purchase_number: `PUR-${Date.now().toString().slice(-6)}` }
      })
      rpcRes = retry.data
      rpcErr = retry.error
    }

    if (rpcErr) {
      if (wasManualNumber && isDuplicateErr(rpcErr.message, rpcErr.code)) {
        return NextResponse.json(
          {
            code: 'DUPLICATE_PURCHASE_NUMBER',
            error: `Nomor pembelian "${prepared.data.purchase_number}" sudah digunakan. Silakan gunakan nomor lain atau kosongkan agar dibuat otomatis.`
          },
          { status: 409 }
        )
      }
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
  } catch (err: unknown) {
    return NextResponse.json({ error: err instanceof Error ? err.message : 'Internal server error' }, { status: 500 })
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

    if (oldPurchase.document_status === 'void') {
      return NextResponse.json({ error: 'Pembelian yang sudah di-void tidak dapat diubah.' }, { status: 400 })
    }

    // Block editing any non-draft purchase that already has payments or partial receipts
    if (oldPurchase.document_status !== 'draft' && (oldPurchase.payment_status !== 'unpaid' || (oldPurchase.amount_paid || 0) > 0)) {
      return NextResponse.json({ error: 'Pembelian tidak dapat diubah karena sudah memiliki riwayat pembayaran/cicilan. Edit hanya dapat dilakukan pada pembelian yang belum terbayar.' }, { status: 400 })
    }
    if (oldPurchase.receipt_status === 'partial') {
      return NextResponse.json({ error: 'Pembelian yang sudah diterima sebagian tidak dapat diubah langsung. Selesaikan penerimaan barang atau lakukan Void.' }, { status: 400 })
    }

    const isDraftOrUnreceived = oldPurchase.document_status === 'draft' || oldPurchase.receipt_status === 'none'
    const targetDocStatus = body.document_status === 'ordered' ? 'ordered' : oldPurchase.document_status === 'ordered' ? 'ordered' : 'draft'
    const prepared = await preparePurchaseLedgerData(body, businessId, supabase, {
      useInTransitAccount: isDraftOrUnreceived && targetDocStatus === 'ordered'
    })
    if (!prepared.ok) {
      return NextResponse.json({ error: prepared.error }, { status: prepared.status })
    }

    // Draft or unreceived order can be freely edited via save_purchase_draft_v1
    if (isDraftOrUnreceived) {
      const { error: rpcErr } = await supabase.rpc('save_purchase_draft_v1', {
        payload: {
          ...prepared.data,
          id,
          document_status: targetDocStatus
        }
      })
      if (rpcErr) {
        return NextResponse.json({ error: `Failed to edit purchase: ${rpcErr.message}` }, { status: 500 })
      }
      const { data: updatedPurchase } = await supabase
        .from('purchases')
        .select('*, suppliers(id, name)')
        .eq('id', id)
        .single()
      return NextResponse.json(updatedPurchase)
    }

    if (oldPurchase.payment_status !== 'unpaid' || (oldPurchase.amount_paid || 0) > 0) {
      return NextResponse.json({ error: 'Pembelian tidak dapat diubah karena sudah memiliki riwayat pembayaran/cicilan. Edit hanya dapat dilakukan pada pembelian yang belum terbayar.' }, { status: 400 })
    }

    // Check if there are any payment logs in purchase_payments
    const { count: payCount } = await supabase
      .from('purchase_payments')
      .select('id', { count: 'exact', head: true })
      .eq('purchase_id', id)
      .eq('status', 'posted')

    if (payCount && payCount > 0) {
      return NextResponse.json({ error: 'Pembelian tidak dapat diubah karena sudah memiliki riwayat pembayaran.' }, { status: 400 })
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
  } catch (err: unknown) {
    return NextResponse.json({ error: err instanceof Error ? err.message : 'Internal server error' }, { status: 500 })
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

    const reason = url.searchParams.get('reason') || null
    // Append-only void for ordered purchases; physical delete only for draft
    const { data: voidRes, error: rpcErr } = await supabase.rpc('void_purchase_v1', {
      p_business_id: businessId,
      p_purchase_id: id,
      p_reason: reason
    })

    if (rpcErr) {
      console.error(`[Purchases API Delete] RPC Error: ${rpcErr.message}`)
      return NextResponse.json({ error: `Failed to delete purchase: ${rpcErr.message}` }, { status: 500 })
    }

    invalidateHppCache()

    return NextResponse.json(voidRes || { success: true })
  } catch (err: unknown) {
    return NextResponse.json({ error: err instanceof Error ? err.message : 'Internal server error' }, { status: 500 })
  }
}
