import { NextResponse } from 'next/server'
import { getApiContext } from '@/lib/apiContext'
import { isUuid } from '@/lib/utils'
import {
  resolveContactAccessForUser,
  sanitizeContactRow,
  maskVendorFields,
  invalidateContactCache
} from '@/lib/contactHelper'

export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params
  if (!isUuid(id)) {
    return NextResponse.json({ error: 'Contact ID tidak valid' }, { status: 400 })
  }

  try {
    let body: any = null
    try {
      body = await req.json()
    } catch {
      return NextResponse.json({ error: 'Payload JSON tidak valid atau kosong' }, { status: 400 })
    }

    const role = body?.role
    if (role !== 'customer' && role !== 'vendor') {
      return NextResponse.json(
        { error: 'Target peran harus "customer" atau "vendor".' },
        { status: 400 }
      )
    }

    const reqBizId = typeof body?.business_id === 'string' ? body.business_id : undefined
    const ctx = await getApiContext({ req, requestedBusinessId: reqBizId })
    if (ctx.error) return ctx.error
    const { user, businessId, supabaseAdmin } = ctx

    const access = await resolveContactAccessForUser(user.id, businessId, supabaseAdmin)
    if (!access.canAccessContacts) {
      return NextResponse.json({ error: 'Akses ditolak' }, { status: 403 })
    }
    if (role === 'vendor' && !access.canViewVendors) {
      return NextResponse.json({ error: 'Anda tidak memiliki izin mengaktifkan peran Pemasok.' }, { status: 403 })
    }
    if (role === 'customer' && !access.canViewCustomers) {
      return NextResponse.json({ error: 'Anda tidak memiliki izin mengaktifkan peran Pelanggan.' }, { status: 403 })
    }

    const { data: existing, error: fetchErr } = await supabaseAdmin
      .from('contacts')
      .select('*')
      .eq('id', id)
      .eq('business_id', businessId)
      .maybeSingle()

    if (fetchErr || !existing) {
      return NextResponse.json({ error: 'Kontak tidak ditemukan' }, { status: 404 })
    }

    const updateFields: Record<string, any> = {
      archived_at: null
    }
    if (role === 'vendor') updateFields.is_vendor = true
    if (role === 'customer') updateFields.is_customer = true

    const { data: updated, error: updateErr } = await supabaseAdmin
      .from('contacts')
      .update(updateFields)
      .eq('id', id)
      .eq('business_id', businessId)
      .select('*')
      .single()

    if (updateErr) {
      if (updateErr.code === '23505') {
        return NextResponse.json(
          { error: 'Nomor HP kontak ini sudah digunakan oleh Pelanggan lain. Ubah/kosongkan nomor HP terlebih dahulu atau gunakan kontak pelanggan yang sudah ada.' },
          { status: 409 }
        )
      }
      return NextResponse.json({ error: updateErr.message }, { status: 400 })
    }

    invalidateContactCache(businessId)

    const sanitized = sanitizeContactRow(updated)
    return NextResponse.json({
      success: true,
      contact: access.canViewVendors ? sanitized : maskVendorFields(sanitized),
      customer_id: sanitized.legacy_customer_id || (sanitized.is_customer ? sanitized.id : null),
      supplier_id: sanitized.legacy_supplier_id || (sanitized.is_vendor ? sanitized.id : null)
    })
  } catch (err: any) {
    console.error('[ShapeUp] Contact promote error:', err)
    return NextResponse.json(
      { error: err?.message || 'Gagal mengaktifkan peran kontak' },
      { status: 500 }
    )
  }
}

