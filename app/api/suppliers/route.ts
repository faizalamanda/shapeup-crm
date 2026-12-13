import { getApiContext } from '@/lib/apiContext'
import { fetchAllSupabaseRows } from '@/lib/chunkedQueryHelper'
import { isMissingTaxIdColumnError, invalidateCustomerCache } from '@/lib/customerHelper'
import { isUuid } from '@/lib/utils'
import { NextResponse } from 'next/server'

export async function GET(req: Request) {
  const url = new URL(req.url)
  const reqBizId = url.searchParams.get('business_id') || undefined
  const ctx = await getApiContext({ req, requestedBusinessId: reqBizId })
  if (ctx.error) return ctx.error
  const { businessId, supabase } = ctx

  try {
    const suppliers = await fetchAllSupabaseRows((from, to) =>
      supabase
        .from('suppliers')
        .select(`
          *,
          customer:customers(id, name)
        `)
        .eq('business_id', businessId)
        .order('name', { ascending: true })
        .order('id', { ascending: true })
        .range(from, to)
    )

    return NextResponse.json(suppliers)
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 })
  }
}

export async function POST(req: Request) {
  const ctx = await getApiContext()
  if (ctx.error) return ctx.error
  const { businessId, supabase } = ctx

  try {
    const body = await req.json().catch(() => null)
    if (!body) {
      return NextResponse.json({ error: 'Payload JSON tidak valid atau kosong' }, { status: 400 })
    }

    const {
      id,
      customer_id,
      name,
      email,
      phone,
      address,
      tax_id
    } = body

    if (!name || !String(name).trim()) {
      return NextResponse.json({ error: 'Name is required' }, { status: 400 })
    }

    const payload: Record<string, any> = {
      business_id: businessId,
      customer_id: isUuid(customer_id) ? customer_id : null,
      name: String(name).trim(),
      email: email ? String(email).trim() : null,
      phone: phone ? String(phone).trim() : null,
      address: address ? String(address).trim() : null
    }

    // Only mutate tax_id when caller explicitly includes it (prevents legacy callers from wiping NPWP)
    if (tax_id !== undefined) {
      payload.tax_id = tax_id ? String(tax_id).trim() || null : null
    }

    let result
    if (id) {
      // Update
      let { data, error } = await supabase
        .from('suppliers')
        .update(payload)
        .eq('id', id)
        .eq('business_id', businessId)
        .select('*')
        .single()

      if (error && isMissingTaxIdColumnError(error)) {
        if (payload.tax_id) {
          return NextResponse.json(
            { error: 'Kolom NPWP belum aktif di database. Jalankan migrasi SQL terlebih dahulu.' },
            { status: 503 }
          )
        }
        const { tax_id: _omit, ...legacyPayload } = payload
        const retry = await supabase
          .from('suppliers')
          .update(legacyPayload)
          .eq('id', id)
          .eq('business_id', businessId)
          .select('*')
          .single()
        data = retry.data
        error = retry.error
      }

      if (error) {
        return NextResponse.json({ error: error.message }, { status: 500 })
      }
      result = data
    } else {
      // Create
      let { data, error } = await supabase
        .from('suppliers')
        .insert(payload)
        .select('*')
        .single()

      if (error && isMissingTaxIdColumnError(error)) {
        if (payload.tax_id) {
          return NextResponse.json(
            { error: 'Kolom NPWP belum aktif di database. Jalankan migrasi SQL terlebih dahulu.' },
            { status: 503 }
          )
        }
        const { tax_id: _omit, ...legacyPayload } = payload
        const retry = await supabase
          .from('suppliers')
          .insert(legacyPayload)
          .select('*')
          .single()
        data = retry.data
        error = retry.error
      }

      if (error) {
        return NextResponse.json({ error: error.message }, { status: 500 })
      }
      result = data
    }

    invalidateCustomerCache(businessId)
    return NextResponse.json(result)
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 })
  }
}

export async function DELETE(req: Request) {
  const ctx = await getApiContext()
  if (ctx.error) return ctx.error
  const { businessId, supabase } = ctx

  try {
    const url = new URL(req.url)
    const id = url.searchParams.get('id')

    if (!id) {
      return NextResponse.json({ error: 'Missing supplier ID' }, { status: 400 })
    }

    const { error: delErr } = await supabase
      .from('suppliers')
      .delete()
      .eq('id', id)
      .eq('business_id', businessId)

    if (delErr) {
      return NextResponse.json({ error: delErr.message }, { status: 500 })
    }

    invalidateCustomerCache(businessId)
    return NextResponse.json({ success: true })
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 })
  }
}
