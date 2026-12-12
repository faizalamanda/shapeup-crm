import { NextResponse } from 'next/server'
import { getApiContext } from '@/lib/apiContext'
import { isUuid } from '@/lib/utils'

export async function GET(req: Request) {
  const ctx = await getApiContext({ req })
  if (ctx.error) return ctx.error
  const { businessId, supabase } = ctx

  const { searchParams } = new URL(req.url)
  const supplierIdParam = searchParams.get('supplier_id')
  const contactIdParam = searchParams.get('contact_id')

  let contactId = isUuid(contactIdParam) ? contactIdParam : null
  if (!contactId && isUuid(supplierIdParam)) {
    const { data: contactRow } = await supabase
      .from('contacts')
      .select('id')
      .eq('business_id', businessId)
      .eq('legacy_supplier_id', supplierIdParam)
      .maybeSingle()
    contactId = contactRow?.id || null
  }

  if (!contactId) {
    return NextResponse.json({ balance: 0, contact_id: null, ledger: [] })
  }

  const [creditRes, ledgerRes] = await Promise.all([
    supabase
      .from('supplier_credits')
      .select('balance, lifetime_issued, lifetime_redeemed, updated_at')
      .eq('business_id', businessId)
      .eq('contact_id', contactId)
      .maybeSingle(),
    supabase
      .from('supplier_credit_ledger')
      .select('id, entry_type, amount, balance_after, purchase_return_id, purchase_id, description, created_at')
      .eq('business_id', businessId)
      .eq('contact_id', contactId)
      .order('created_at', { ascending: false })
      .limit(20)
  ])

  if (creditRes.error) {
    return NextResponse.json({ error: creditRes.error.message }, { status: 500 })
  }

  return NextResponse.json({
    contact_id: contactId,
    balance: Number(creditRes.data?.balance || 0),
    lifetime_issued: Number(creditRes.data?.lifetime_issued || 0),
    lifetime_redeemed: Number(creditRes.data?.lifetime_redeemed || 0),
    ledger: ledgerRes.data || []
  })
}

