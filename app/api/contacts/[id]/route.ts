import { NextResponse } from 'next/server'
import { getApiContext } from '@/lib/apiContext'
import { fetchAllSupabaseRows } from '@/lib/chunkedQueryHelper'
import { isUuid } from '@/lib/utils'
import {
  type ContactBankAccount,
  resolveContactAccessForUser,
  sanitizeContactRow,
  maskVendorFields,
  invalidateContactCache,
  normalizePhoneCanonical,
  buildPhoneSearchVariants
} from '@/lib/contactHelper'

function escapeIlikePattern(val: string): string {
  return val.replace(/[\\%_]/g, '\\$&')
}

function sanitizeBankAccounts(raw: any): ContactBankAccount[] {
  if (!Array.isArray(raw)) return []
  return raw
    .filter((item: any) => item && (String(item.bank_name || '').trim() || String(item.account_number || '').trim()))
    .map((item: any, idx: number) => ({
      bank_name: String(item.bank_name || '').trim(),
      account_number: String(item.account_number || '').trim(),
      account_holder: String(item.account_holder || '').trim(),
      is_primary: idx === 0 ? (item.is_primary !== false) : Boolean(item.is_primary)
    }))
}

export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params
  if (!isUuid(id)) {
    return NextResponse.json({ error: 'Contact ID tidak valid' }, { status: 400 })
  }

  try {
    const ctx = await getApiContext({ req })
    if (ctx.error) return ctx.error
    const { user, businessId, supabaseAdmin } = ctx

    const access = await resolveContactAccessForUser(user.id, businessId, supabaseAdmin)
    if (!access.canAccessContacts) {
      return NextResponse.json({ error: 'Akses ditolak' }, { status: 403 })
    }

    const { data: row, error: fetchErr } = await supabaseAdmin
      .from('contacts')
      .select('*')
      .eq('id', id)
      .eq('business_id', businessId)
      .maybeSingle()

    if (fetchErr || !row) {
      return NextResponse.json({ error: 'Kontak tidak ditemukan' }, { status: 404 })
    }

    const sanitized = sanitizeContactRow(row)

    if (sanitized.is_vendor && !sanitized.is_customer && !access.canViewVendors) {
      return NextResponse.json({ error: 'Anda tidak memiliki izin melihat kontak Pemasok' }, { status: 403 })
    }
    if (sanitized.is_customer && !sanitized.is_vendor && !access.canViewCustomers) {
      return NextResponse.json({ error: 'Anda tidak memiliki izin melihat kontak Pelanggan' }, { status: 403 })
    }

    const { searchParams } = new URL(req.url)
    const withSummary = searchParams.get('with_summary') === '1'

    const exposedContact = access.canViewVendors ? sanitized : maskVendorFields(sanitized)

    if (!withSummary) {
      return NextResponse.json({
        success: true,
        contact: exposedContact,
        access
      })
    }

    const customerLookupId = sanitized.legacy_customer_id || sanitized.id
    const supplierLookupId = sanitized.legacy_supplier_id || sanitized.id

    const ordersPromise =
      sanitized.is_customer && access.canViewCustomers
        ? fetchAllSupabaseRows((from, to) =>
            supabaseAdmin
              .from('orders')
              .select('id, order_number, order_date, status, payment_status, grand_total, amount_paid, source_platform')
              .eq('business_id', businessId)
              .eq('customer_id', customerLookupId)
              .order('order_date', { ascending: false })
              .order('id', { ascending: false })
              .range(from, to)
          )
        : Promise.resolve([])

    const purchasesPromise =
      sanitized.is_vendor && access.canViewVendors
        ? fetchAllSupabaseRows((from, to) =>
            supabaseAdmin
              .from('purchases')
              .select('id, purchase_number, date, due_date, grand_total, amount_paid, payment_status, document_status')
              .eq('business_id', businessId)
              .eq('supplier_id', supplierLookupId)
              .neq('document_status', 'void')
              .order('date', { ascending: false })
              .order('id', { ascending: false })
              .range(from, to)
          )
        : Promise.resolve([])

    const expensesPromise =
      sanitized.is_vendor && access.canViewVendors && sanitized.name
        ? fetchAllSupabaseRows((from, to) =>
            supabaseAdmin
              .from('expenses')
              .select('id, date, amount, amount_paid, outstanding_amount, payment_status, vendor_name, description')
              .eq('business_id', businessId)
              .ilike('vendor_name', escapeIlikePattern(sanitized.name))
              .order('date', { ascending: false })
              .order('id', { ascending: false })
              .range(from, to)
          )
        : Promise.resolve([])

    const [allOrders, allPurchases, allExpenses] = await Promise.all([
      ordersPromise,
      purchasesPromise,
      expensesPromise
    ])

    let totalOrders = 0
    let totalSales = 0
    let arOutstanding = 0

    for (const o of allOrders) {
      const status = String(o.status || '').toLowerCase()
      if (status === 'cancelled') continue
      totalOrders += 1
      const grandTotal = Number(o.grand_total || 0)
      const amountPaid = Number(o.amount_paid || 0)
      totalSales += grandTotal

      const effectivePayStatus =
        o.payment_status ||
        (status === 'completed' && amountPaid === 0 ? 'paid' : 'unpaid')
      if (status !== 'pending' && (effectivePayStatus === 'unpaid' || effectivePayStatus === 'partial')) {
        const remaining = Math.max(0, grandTotal - amountPaid)
        if (remaining > 0.01) arOutstanding += remaining
      }
    }

    let totalPurchases = 0
    let totalPurchaseAmount = 0
    let apPurchasesOutstanding = 0

    for (const p of allPurchases) {
      totalPurchases += 1
      const grandTotal = Number(p.grand_total || 0)
      const amountPaid = Number(p.amount_paid || 0)
      totalPurchaseAmount += grandTotal
      if (p.payment_status === 'unpaid' || p.payment_status === 'partial') {
        const remaining = Math.max(0, grandTotal - amountPaid)
        if (remaining > 0.01) apPurchasesOutstanding += remaining
      }
    }

    let apExpensesOutstanding = 0
    let totalExpensesAmount = 0
    for (const e of allExpenses) {
      const amt = Number(e.amount || 0)
      totalExpensesAmount += amt
      if (e.payment_status === 'unpaid' || e.payment_status === 'partial') {
        const rem = Math.max(
          0,
          e.outstanding_amount !== null && e.outstanding_amount !== undefined
            ? Number(e.outstanding_amount)
            : amt - Number(e.amount_paid || 0)
        )
        if (rem > 0.01) apExpensesOutstanding += rem
      }
    }

    const apOutstanding = apPurchasesOutstanding + apExpensesOutstanding

    return NextResponse.json({
      success: true,
      contact: exposedContact,
      access,
      summary: {
        totalOrders,
        totalSales,
        arOutstanding,
        totalPurchases,
        totalPurchaseAmount,
        totalExpensesAmount,
        apOutstanding,
        netBalance: arOutstanding - apOutstanding
      },
      recentOrders: allOrders.slice(0, 20),
      recentPurchases: allPurchases.slice(0, 20),
      recentExpenses: allExpenses.slice(0, 20)
    })
  } catch (err: any) {
    console.error('[ShapeUp] Contact detail GET error:', err)
    return NextResponse.json(
      { error: err?.message || 'Gagal memuat detail kontak' },
      { status: 500 }
    )
  }
}

export async function PATCH(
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
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'Payload JSON tidak valid' }, { status: 400 })
    }

    const reqBizId = typeof body.business_id === 'string' ? body.business_id : undefined
    const ctx = await getApiContext({ req, requestedBusinessId: reqBizId })
    if (ctx.error) return ctx.error
    const { user, businessId, supabaseAdmin } = ctx

    const access = await resolveContactAccessForUser(user.id, businessId, supabaseAdmin)
    if (!access.canAccessContacts) {
      return NextResponse.json({ error: 'Anda tidak memiliki akses mengubah kontak.' }, { status: 403 })
    }

    const { data: existingRow, error: existErr } = await supabaseAdmin
      .from('contacts')
      .select('*')
      .eq('id', id)
      .eq('business_id', businessId)
      .maybeSingle()

    if (existErr || !existingRow) {
      return NextResponse.json({ error: 'Kontak tidak ditemukan' }, { status: 404 })
    }

    const existing = sanitizeContactRow(existingRow)

    // Archive / restore shortcut
    if (typeof body.archived === 'boolean' && Object.keys(body).filter(k => k !== 'business_id').length === 1) {
      if (existing.is_vendor && !access.canViewVendors) {
        return NextResponse.json({ error: 'Izin Pemasok diperlukan untuk mengarsipkan kontak ini.' }, { status: 403 })
      }
      if (existing.is_customer && !access.canViewCustomers) {
        return NextResponse.json({ error: 'Izin Pelanggan diperlukan untuk mengarsipkan kontak ini.' }, { status: 403 })
      }

      const { data: archivedRow, error: archErr } = await supabaseAdmin
        .from('contacts')
        .update({
          archived_at: body.archived ? new Date().toISOString() : null
        })
        .eq('id', id)
        .eq('business_id', businessId)
        .select('*')
        .single()

      if (archErr) {
        return NextResponse.json({ error: archErr.message }, { status: 400 })
      }

      invalidateContactCache(businessId)
      const sanitized = sanitizeContactRow(archivedRow)
      return NextResponse.json({
        success: true,
        contact: access.canViewVendors ? sanitized : maskVendorFields(sanitized)
      })
    }

    const nextIsCustomer = body.is_customer !== undefined ? Boolean(body.is_customer) : existing.is_customer
    const nextIsVendor = body.is_vendor !== undefined ? Boolean(body.is_vendor) : existing.is_vendor
    const nextIsOther = body.is_other !== undefined ? Boolean(body.is_other) : existing.is_other

    if (!nextIsCustomer && !nextIsVendor && !nextIsOther) {
      return NextResponse.json(
        { error: 'Minimal satu peran kontak harus aktif.' },
        { status: 400 }
      )
    }

    if ((nextIsCustomer !== existing.is_customer || existing.is_customer) && !access.canViewCustomers && nextIsCustomer) {
      return NextResponse.json({ error: 'Anda tidak memiliki izin mengelola peran Pelanggan.' }, { status: 403 })
    }
    if ((nextIsVendor !== existing.is_vendor || existing.is_vendor) && !access.canViewVendors && nextIsVendor) {
      return NextResponse.json({ error: 'Anda tidak memiliki izin mengelola peran Pemasok.' }, { status: 403 })
    }

    const nextName = body.name !== undefined ? String(body.name).trim() : existing.name
    if (!nextName) {
      return NextResponse.json({ error: 'Nama kontak wajib diisi.' }, { status: 400 })
    }

    let nextPhone: string | null = existing.phone || null
    if (body.phone !== undefined) {
      nextPhone = body.phone !== null ? (normalizePhoneCanonical(body.phone) || null) : null
      if (nextPhone && nextIsCustomer && (nextPhone !== (existing.phone || null) || !existing.is_customer)) {
        const variants = buildPhoneSearchVariants(nextPhone)
        const { data: dupList, error: dupErr } = await supabaseAdmin
          .from('contacts')
          .select('id, name')
          .eq('business_id', businessId)
          .eq('is_customer', true)
          .in('phone', variants.length > 0 ? variants : [nextPhone])
          .neq('id', id)
          .limit(1)

        if (dupErr) throw dupErr
        if (dupList && dupList.length > 0) {
          return NextResponse.json(
            { error: `Nomor HP sudah digunakan oleh Pelanggan lain: ${dupList[0].name}` },
            { status: 409 }
          )
        }
      }
    }

    // Clearable Merge-Safe Metadata & Marketplace Profiles (Safety Guard #2)
    const mergedMetadata: Record<string, any> = { ...(existing.metadata || {}) }
    if (body.metadata !== undefined && body.metadata && typeof body.metadata === 'object') {
      const incomingMeta = body.metadata as Record<string, any>
      for (const [key, val] of Object.entries(incomingMeta)) {
        if (key === 'marketplace_profiles') continue
        if (val === null) {
          delete mergedMetadata[key]
        } else if (val !== undefined) {
          mergedMetadata[key] = val
        }
      }

      const existingMk =
        existing.metadata?.marketplace_profiles && typeof existing.metadata.marketplace_profiles === 'object'
          ? existing.metadata.marketplace_profiles
          : {}
      const incomingMk = incomingMeta.marketplace_profiles

      if (body.replace_marketplace_profiles === true) {
        if (incomingMk && typeof incomingMk === 'object' && Object.keys(incomingMk).length > 0) {
          mergedMetadata.marketplace_profiles = incomingMk
        } else {
          delete mergedMetadata.marketplace_profiles
        }
      } else if (incomingMk && typeof incomingMk === 'object') {
        mergedMetadata.marketplace_profiles = {
          ...existingMk,
          ...incomingMk
        }
      }
    }

    const updatePayload: Record<string, any> = {
      is_customer: nextIsCustomer,
      is_vendor: nextIsVendor,
      is_other: nextIsOther,
      contact_type: body.contact_type !== undefined
        ? (body.contact_type === 'company' ? 'company' : 'individual')
        : existing.contact_type,
      parent_contact_id: body.parent_contact_id !== undefined
        ? (isUuid(body.parent_contact_id) ? body.parent_contact_id : null)
        : existing.parent_contact_id,
      name: nextName,
      phone: nextPhone,
      email: body.email !== undefined ? (body.email ? String(body.email).trim() : null) : existing.email,
      category: body.category !== undefined ? (String(body.category || '').trim() || 'General') : existing.category,
      address_text: body.address_text !== undefined ? (body.address_text ? String(body.address_text).trim() : null) : existing.address_text,
      address_data: body.address_data !== undefined ? (body.address_data || null) : existing.address_data,
      metadata: mergedMetadata
    }

    if (access.canViewCustomers && body.credit_limit !== undefined) {
      const rawCredit = Number(body.credit_limit)
      updatePayload.credit_limit = Number.isFinite(rawCredit) && rawCredit >= 0 ? rawCredit : 0
    }
    if (access.canViewCustomers && body.default_ar_account_id !== undefined) {
      updatePayload.default_ar_account_id = isUuid(body.default_ar_account_id) ? body.default_ar_account_id : null
    }

    // tax_id (NPWP/NIK) is a universal identity field; mutate only when explicitly provided
    if (body.tax_id !== undefined) {
      updatePayload.tax_id = body.tax_id ? String(body.tax_id).trim() || null : null
    }

    if (access.canViewVendors) {
      if (body.payment_terms_days !== undefined) {
        const rawTerms = Number(body.payment_terms_days)
        updatePayload.payment_terms_days = Number.isFinite(rawTerms) && rawTerms >= 0 ? Math.floor(rawTerms) : 0
      }
      if (body.bank_accounts !== undefined) {
        updatePayload.bank_accounts = sanitizeBankAccounts(body.bank_accounts)
      }
      if (body.default_ap_account_id !== undefined) {
        updatePayload.default_ap_account_id = isUuid(body.default_ap_account_id) ? body.default_ap_account_id : null
      }
    }

    if (typeof body.archived === 'boolean') {
      updatePayload.archived_at = body.archived ? new Date().toISOString() : null
    }

    const { data: updated, error: updateErr } = await supabaseAdmin
      .from('contacts')
      .update(updatePayload)
      .eq('id', id)
      .eq('business_id', businessId)
      .select('*')
      .single()

    if (updateErr) {
      if (updateErr.code === '23505') {
        return NextResponse.json(
          { error: 'Nomor HP sudah digunakan oleh Pelanggan lain. Ubah nomor HP atau gunakan kontak pelanggan yang sudah ada.' },
          { status: 409 }
        )
      }
      if (updateErr.code === '23503') {
        return NextResponse.json(
          { error: updateErr.message || 'Peran tidak dapat dinonaktifkan karena sudah memiliki riwayat transaksi. Gunakan fitur Arsip.' },
          { status: 400 }
        )
      }
      return NextResponse.json({ error: updateErr.message }, { status: 400 })
    }

    invalidateContactCache(businessId)

    const sanitized = sanitizeContactRow(updated)
    return NextResponse.json({
      success: true,
      contact: access.canViewVendors ? sanitized : maskVendorFields(sanitized)
    })
  } catch (err: any) {
    console.error('[ShapeUp] Contact PATCH error:', err)
    return NextResponse.json(
      { error: err?.message || 'Gagal memperbarui kontak' },
      { status: 500 }
    )
  }
}

