import { NextResponse } from 'next/server'
import { getApiContext } from '@/lib/apiContext'
import { isUuid } from '@/lib/utils'
import {
  type ContactRoleFilter,
  type ContactBankAccount,
  resolveContactAccessForUser,
  queryBusinessContacts,
  maskVendorFields,
  sanitizeContactRow,
  invalidateContactCache,
  normalizePhoneCanonical,
  buildPhoneSearchVariants
} from '@/lib/contactHelper'

function parseRoleFilter(raw: string | null): ContactRoleFilter {
  if (raw === 'customer' || raw === 'vendor' || raw === 'dual') return raw
  return 'all'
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

export async function GET(req: Request) {
  try {
    const ctx = await getApiContext({ req })
    if (ctx.error) return ctx.error
    const { user, businessId, supabaseAdmin } = ctx

    const access = await resolveContactAccessForUser(user.id, businessId, supabaseAdmin)
    if (!access.canAccessContacts) {
      return NextResponse.json(
        { error: 'Anda tidak memiliki akses ke direktori Kontak.' },
        { status: 403 }
      )
    }

    const { searchParams } = new URL(req.url)
    const role = parseRoleFilter(searchParams.get('role'))
    const search = searchParams.get('search') || ''
    const includeId = searchParams.get('include_id')
    const includeArchived = searchParams.get('include_archived') === '1'
    const forceRefresh = searchParams.get('refresh') === '1'
    const rawLimit = parseInt(searchParams.get('limit') || '0', 10)
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : 0

    // Granular role check
    if ((role === 'vendor' || role === 'dual') && !access.canViewVendors) {
      return NextResponse.json(
        { error: 'Anda tidak memiliki izin mengakses data Pemasok.' },
        { status: 403 }
      )
    }
    if (role === 'customer' && !access.canViewCustomers) {
      return NextResponse.json(
        { error: 'Anda tidak memiliki izin mengakses data Pelanggan.' },
        { status: 403 }
      )
    }

    // If user requests 'all' but only has permission for one side, enforce scoped query
    let effectiveRole: ContactRoleFilter = role
    if (role === 'all') {
      if (access.canViewCustomers && !access.canViewVendors) {
        effectiveRole = 'customer'
      } else if (!access.canViewCustomers && access.canViewVendors) {
        effectiveRole = 'vendor'
      }
    }

    const { contacts: rawContacts, total } = await queryBusinessContacts(
      businessId,
      supabaseAdmin,
      {
        role: effectiveRole,
        search,
        limit,
        includeId: isUuid(includeId) ? includeId : null,
        includeArchived,
        forceRefresh
      }
    )

    const contacts = access.canViewVendors
      ? rawContacts
      : rawContacts.map(maskVendorFields)

    return NextResponse.json({
      success: true,
      contacts,
      total,
      access
    })
  } catch (err: any) {
    console.error('[ShapeUp] Contacts GET error:', err)
    return NextResponse.json(
      { error: err?.message || 'Gagal memuat data kontak' },
      { status: 500 }
    )
  }
}

export async function POST(req: Request) {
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
      return NextResponse.json(
        { error: 'Anda tidak memiliki akses untuk membuat kontak.' },
        { status: 403 }
      )
    }

    const isCustomer = body.is_customer !== undefined ? Boolean(body.is_customer) : true
    const isVendor = body.is_vendor !== undefined ? Boolean(body.is_vendor) : false
    const isOther = body.is_other !== undefined ? Boolean(body.is_other) : false

    if (!isCustomer && !isVendor && !isOther) {
      return NextResponse.json(
        { error: 'Minimal satu peran kontak (Pelanggan, Pemasok, atau Lainnya) harus dipilih.' },
        { status: 400 }
      )
    }

    if (isCustomer && !access.canViewCustomers) {
      return NextResponse.json({ error: 'Anda tidak memiliki izin membuat data Pelanggan.' }, { status: 403 })
    }
    if (isVendor && !access.canViewVendors) {
      return NextResponse.json({ error: 'Anda tidak memiliki izin membuat data Pemasok.' }, { status: 403 })
    }

    const cleanName = String(body.name || '').trim()
    if (!cleanName) {
      return NextResponse.json({ error: 'Nama kontak wajib diisi.' }, { status: 400 })
    }

    const cleanPhone = normalizePhoneCanonical(body.phone) || null
    const cleanEmail = body.email ? String(body.email).trim() : null

    // Soft duplicate check by normalized phone (can be bypassed explicitly with skip_duplicate_check: true)
    if (cleanPhone && body.skip_duplicate_check !== true) {
      const variants = buildPhoneSearchVariants(cleanPhone)
      const { data: existingList, error: dupErr } = await supabaseAdmin
        .from('contacts')
        .select('*')
        .eq('business_id', businessId)
        .in('phone', variants.length > 0 ? variants : [cleanPhone])
        .order('is_customer', { ascending: false })
        .limit(1)

      if (dupErr) throw dupErr
      if (existingList && existingList.length > 0) {
        const existing = sanitizeContactRow(existingList[0])
        return NextResponse.json(
          {
            error: `Nomor HP sudah terdaftar atas nama "${existing.name}".`,
            duplicate_found: true,
            existing_contact: access.canViewVendors ? existing : maskVendorFields(existing)
          },
          { status: 409 }
        )
      }
    }

    const contactType = body.contact_type === 'company' ? 'company' : 'individual'
    const parentContactId = isUuid(body.parent_contact_id) ? body.parent_contact_id : null
    const defaultArAccountId = isUuid(body.default_ar_account_id) ? body.default_ar_account_id : null
    const defaultApAccountId = isUuid(body.default_ap_account_id) ? body.default_ap_account_id : null

    const rawTerms = Number(body.payment_terms_days)
    const paymentTermsDays = Number.isFinite(rawTerms) && rawTerms >= 0 ? Math.floor(rawTerms) : 0

    const rawCredit = Number(body.credit_limit)
    const creditLimit = Number.isFinite(rawCredit) && rawCredit >= 0 ? rawCredit : 0

    const incomingMeta = body.metadata && typeof body.metadata === 'object' ? body.metadata : {}
    const bankAccounts = isVendor ? sanitizeBankAccounts(body.bank_accounts) : []

    const insertPayload = {
      business_id: businessId,
      is_customer: isCustomer,
      is_vendor: isVendor,
      is_other: isOther,
      contact_type: contactType,
      parent_contact_id: parentContactId,
      name: cleanName,
      phone: cleanPhone,
      email: cleanEmail,
      category: body.category ? String(body.category).trim() : 'General',
      address_text: body.address_text ? String(body.address_text).trim() : null,
      address_data: body.address_data && typeof body.address_data === 'object' ? body.address_data : null,
      metadata: incomingMeta,
      tax_id: isVendor && body.tax_id ? String(body.tax_id).trim() : null,
      payment_terms_days: isVendor ? paymentTermsDays : 0,
      credit_limit: isCustomer ? creditLimit : 0,
      bank_accounts: bankAccounts,
      default_ar_account_id: defaultArAccountId,
      default_ap_account_id: isVendor ? defaultApAccountId : null
    }

    const { data: created, error: insertErr } = await supabaseAdmin
      .from('contacts')
      .insert(insertPayload)
      .select('*')
      .single()

    if (insertErr) {
      if (insertErr.code === '23505') {
        return NextResponse.json(
          { error: 'Nomor HP sudah digunakan oleh Pelanggan lain. Ubah nomor HP atau gunakan kontak pelanggan yang sudah ada.' },
          { status: 409 }
        )
      }
      return NextResponse.json({ error: insertErr.message }, { status: 400 })
    }

    invalidateContactCache(businessId)

    const sanitized = sanitizeContactRow(created)
    return NextResponse.json({
      success: true,
      contact: access.canViewVendors ? sanitized : maskVendorFields(sanitized)
    })
  } catch (err: any) {
    console.error('[ShapeUp] Contacts POST error:', err)
    return NextResponse.json(
      { error: err?.message || 'Gagal menyimpan kontak baru' },
      { status: 500 }
    )
  }
}

