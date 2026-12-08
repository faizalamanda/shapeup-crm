import { NextResponse } from 'next/server'
import { getApiContext } from '@/lib/apiContext'
import { isUuid } from '@/lib/utils'
import {
  normalizePhoneCanonical,
  buildPhoneSearchVariants,
  upsertCustomerInServerCache,
  isMissingTaxIdColumnError
} from '@/lib/customerHelper'

export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params
  if (!isUuid(id)) {
    return NextResponse.json({ error: 'Customer ID tidak valid' }, { status: 400 })
  }

  try {
    const ctx = await getApiContext()
    if (ctx.error) return ctx.error
    const { businessId, supabaseAdmin } = ctx

    const { data: customerData, error: fetchErr } = await supabaseAdmin
      .from('customers')
      .select('*')
      .eq('id', id)
      .eq('business_id', businessId)
      .maybeSingle()

    if (fetchErr || !customerData) {
      return NextResponse.json({ error: 'Customer tidak ditemukan' }, { status: 404 })
    }

    return NextResponse.json({
      success: true,
      customer: customerData
    })
  } catch (err: any) {
    console.error('[ShapeUp] Customer get error:', err)
    return NextResponse.json({ error: err.message }, { status: 500 })
  }
}

export async function PATCH(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params
  if (!isUuid(id)) {
    return NextResponse.json({ error: 'Customer ID tidak valid' }, { status: 400 })
  }

  try {
    const ctx = await getApiContext()
    if (ctx.error) return ctx.error
    const { businessId, supabaseAdmin } = ctx

    // Verify customer exists and belongs to this business
    let { data: existing, error: existErr } = await supabaseAdmin
      .from('customers')
      .select('id, business_id, name, phone, email, category, tax_id, address_data, metadata')
      .eq('id', id)
      .eq('business_id', businessId)
      .maybeSingle()

    if (existErr && isMissingTaxIdColumnError(existErr)) {
      const fallbackExist = await supabaseAdmin
        .from('customers')
        .select('id, business_id, name, phone, email, category, address_data, metadata')
        .eq('id', id)
        .eq('business_id', businessId)
        .maybeSingle()
      existing = fallbackExist.data as any
      existErr = fallbackExist.error
    }

    if (existErr || !existing) {
      return NextResponse.json({ error: 'Customer tidak ditemukan' }, { status: 404 })
    }

    let body: any
    try {
      body = await req.json()
    } catch {
      return NextResponse.json({ error: 'Payload JSON tidak valid' }, { status: 400 })
    }

    const { name, phone, email, category, tax_id, address_data, metadata } = body || {}

    const targetName = name !== undefined ? String(name).trim() : existing.name
    let targetPhone: string | null = existing.phone || null

    if (phone !== undefined) {
      const cleanPhone = phone !== null ? normalizePhoneCanonical(phone) : ''
      targetPhone = cleanPhone || null

      if (targetPhone) {
        // Check if phone number is already used by ANOTHER customer in the same business
        const phoneVariants = buildPhoneSearchVariants(targetPhone)
        const { data: phoneCheckList, error: phoneErr } = await supabaseAdmin
          .from('customers')
          .select('id, name')
          .eq('business_id', businessId)
          .in('phone', phoneVariants.length > 0 ? phoneVariants : [targetPhone])
          .neq('id', id)
          .limit(1)

        if (phoneErr) throw phoneErr
        if (phoneCheckList && phoneCheckList.length > 0) {
          return NextResponse.json(
            {
              error: `Nomor HP sudah digunakan oleh customer lain: ${phoneCheckList[0].name}`
            },
            { status: 400 }
          )
        }
      }
    }

    if (!targetName) {
      return NextResponse.json({ error: 'Nama pelanggan wajib diisi' }, { status: 400 })
    }

    const mergedMetadata =
      metadata !== undefined
        ? { ...(existing.metadata || {}), ...metadata }
        : existing.metadata

    const updateBase = {
      name: targetName,
      phone: targetPhone,
      email: email !== undefined ? (email ? String(email).trim() : null) : existing.email,
      category: category !== undefined ? (category || 'General') : existing.category,
      address_data: address_data !== undefined ? (address_data || null) : existing.address_data,
      metadata: mergedMetadata || null
    }

    const cleanIncomingTaxId =
      tax_id !== undefined ? (tax_id ? String(tax_id).trim() || null : null) : existing.tax_id

    let { data: updatedCustomer, error: updateErr } = await supabaseAdmin
      .from('customers')
      .update({
        ...updateBase,
        ...(tax_id !== undefined ? { tax_id: cleanIncomingTaxId } : {})
      })
      .eq('id', id)
      .eq('business_id', businessId)
      .select('*')
      .single()

    if (updateErr && isMissingTaxIdColumnError(updateErr)) {
      if (tax_id !== undefined && cleanIncomingTaxId) {
        return NextResponse.json(
          { error: 'Kolom NPWP belum aktif di database. Jalankan migrasi SQL terlebih dahulu.' },
          { status: 503 }
        )
      }
      const fallbackUpdate = await supabaseAdmin
        .from('customers')
        .update(updateBase)
        .eq('id', id)
        .eq('business_id', businessId)
        .select('*')
        .single()
      updatedCustomer = fallbackUpdate.data
      updateErr = fallbackUpdate.error
    }

    if (updateErr) throw updateErr

    // Immediately update server-side directory cache
    upsertCustomerInServerCache(businessId, updatedCustomer)

    return NextResponse.json({
      success: true,
      customer: updatedCustomer
    })
  } catch (err: any) {
    console.error('[ShapeUp] Customer update error:', err)
    return NextResponse.json({ error: err.message }, { status: 500 })
  }
}
