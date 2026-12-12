import { NextResponse } from 'next/server'
import { getApiContext } from '@/lib/apiContext'
import { getOrCreateDefaultAccounts } from '@/lib/accountHelper'
import { getCountryTaxPresets, normalizeDppRatio, TaxType } from '@/lib/taxEngine'
import {
  getOrSeedBusinessTaxes,
  invalidateBusinessTaxesCache,
  resolveValidatedTaxAccountId
} from '@/lib/taxServerHelper'
import { isUuid } from '@/lib/utils'

export async function GET(req: Request) {
  try {
    const ctx = await getApiContext({ req })
    if (ctx.error) return ctx.error
    const { businessId, supabaseAdmin } = ctx

    const url = new URL(req.url)
    const includeAccounts = url.searchParams.get('include_accounts') === 'true'

    const [taxes, bizRes, accountsRes] = await Promise.all([
      getOrSeedBusinessTaxes(businessId, supabaseAdmin),
      supabaseAdmin
        .from('businesses')
        .select('country_code, is_pkp, default_tax_inclusive')
        .eq('id', businessId)
        .maybeSingle(),
      includeAccounts
        ? supabaseAdmin
            .from('accounts')
            .select('id, code, name, type, sub_type')
            .eq('business_id', businessId)
            .in('type', ['LIABILITY', 'ASSET', 'EXPENSE'])
            .order('code', { ascending: true })
        : Promise.resolve({ data: null })
    ])

    return NextResponse.json({
      success: true,
      country_code: String(bizRes?.data?.country_code || 'ID').toUpperCase(),
      is_pkp: Boolean(bizRes?.data?.is_pkp),
      default_tax_inclusive: Boolean(bizRes?.data?.default_tax_inclusive),
      taxes,
      ...(includeAccounts ? { tax_accounts: accountsRes?.data || [] } : {})
    })
  } catch (err: any) {
    console.error('GET /api/taxes error:', err)
    return NextResponse.json({ error: err.message || 'Gagal memuat pengaturan pajak' }, { status: 500 })
  }
}

export async function POST(req: Request) {
  try {
    let body: any
    try {
      body = await req.json()
    } catch {
      return NextResponse.json({ error: 'Payload JSON tidak valid atau kosong' }, { status: 400 })
    }

    const reqBizId = typeof body?.business_id === 'string' ? body.business_id : undefined
    const ctx = await getApiContext({ req, requestedBusinessId: reqBizId })
    if (ctx.error) return ctx.error
    const { businessId, supabaseAdmin } = ctx

    const name = String(body?.name || '').trim()
    if (!name) {
      return NextResponse.json({ error: 'Nama pajak wajib diisi' }, { status: 400 })
    }

    const rate = Number(body?.rate)
    if (!Number.isFinite(rate) || rate < 0 || rate > 100) {
      return NextResponse.json({ error: 'Tarif pajak harus di antara 0% sampai 100%' }, { status: 400 })
    }

    const taxType: TaxType = body?.tax_type === 'withholding_tax' ? 'withholding_tax' : 'sales_tax'
    const dppRatio = normalizeDppRatio(body?.dpp_ratio)
    const appliesTo = body?.applies_to === 'sales' || body?.applies_to === 'purchase' ? body.applies_to : 'both'
    const description = typeof body?.description === 'string' ? body.description.trim().slice(0, 240) || null : null
    const rawShort = String(body?.short_code || '').trim()
    const shortCode = (rawShort || name).slice(0, 12).trim()
    const isInclusiveDefault = taxType === 'sales_tax' ? Boolean(body?.is_inclusive_default) : false
    const isDefault = taxType === 'sales_tax' && appliesTo !== 'purchase' ? Boolean(body?.is_default) : false
    const isActive = body?.is_active !== undefined ? Boolean(body.is_active) : true

    const requestedSalesAccId = body?.sales_account_id !== undefined ? body.sales_account_id : body?.account_id
    const [{ data: biz }, resolvedSalesAccountId, resolvedPurchaseAccountId, { data: existingAll }] = await Promise.all([
      supabaseAdmin.from('businesses').select('country_code').eq('id', businessId).maybeSingle(),
      resolveValidatedTaxAccountId(businessId, requestedSalesAccId, taxType, supabaseAdmin, 'sales'),
      resolveValidatedTaxAccountId(businessId, body?.purchase_account_id, taxType, supabaseAdmin, 'purchase'),
      supabaseAdmin
        .from('business_taxes')
        .select('*')
        .eq('business_id', businessId)
        .order('sort_order', { ascending: false })
    ])

    const duplicateMatch = (existingAll || []).find(
      (t: any) => String(t.name || '').trim().toLowerCase() === name.toLowerCase()
    )

    if (duplicateMatch) {
      if (duplicateMatch.is_active) {
        return NextResponse.json(
          { error: `Pajak "${name}" sudah ada dan aktif. Silakan edit tarif yang ada atau gunakan nama lain.` },
          { status: 409 }
        )
      }

      // Upsert-style recovery: reactivate and update the archived matching tax instead of duplicating
      if (isDefault && taxType === 'sales_tax') {
        await supabaseAdmin
          .from('business_taxes')
          .update({ is_default: false, updated_at: new Date().toISOString() })
          .eq('business_id', businessId)
          .eq('tax_type', 'sales_tax')
          .neq('id', duplicateMatch.id)
      }

      const { data: reactivated, error: reactErr } = await supabaseAdmin
        .from('business_taxes')
        .update({
          name,
          short_code: shortCode,
          rate,
          dpp_ratio: dppRatio,
          tax_type: taxType,
          applies_to: appliesTo,
          description,
          is_inclusive_default: isInclusiveDefault,
          is_default: isDefault,
          is_active: isActive,
          account_id: resolvedSalesAccountId,
          sales_account_id: resolvedSalesAccountId,
          purchase_account_id: resolvedPurchaseAccountId,
          updated_at: new Date().toISOString()
        })
        .eq('id', duplicateMatch.id)
        .eq('business_id', businessId)
        .select('*')
        .single()

      if (reactErr) throw reactErr
      invalidateBusinessTaxesCache(businessId)

      return NextResponse.json({
        success: true,
        tax: { ...reactivated, rate: Number(reactivated.rate) || 0 }
      })
    }

    if (isDefault && taxType === 'sales_tax') {
      await supabaseAdmin
        .from('business_taxes')
        .update({ is_default: false, updated_at: new Date().toISOString() })
        .eq('business_id', businessId)
        .eq('tax_type', 'sales_tax')
    }

    const nextSortOrder =
      Array.isArray(existingAll) && existingAll.length > 0
        ? (Number(existingAll[0].sort_order) || 0) + 1
        : 1

    const { data: created, error: insErr } = await supabaseAdmin
      .from('business_taxes')
      .insert({
        business_id: businessId,
        name,
        short_code: shortCode,
        rate,
        dpp_ratio: dppRatio,
        tax_type: taxType,
        applies_to: appliesTo,
        description,
        is_inclusive_default: isInclusiveDefault,
        is_default: isDefault,
        is_active: isActive,
        account_id: resolvedSalesAccountId,
        sales_account_id: resolvedSalesAccountId,
        purchase_account_id: resolvedPurchaseAccountId,
        country_code: String(biz?.country_code || body?.country_code || 'ID').toUpperCase(),
        sort_order: nextSortOrder
      })
      .select('*')
      .single()

    if (insErr) throw insErr
    invalidateBusinessTaxesCache(businessId)

    return NextResponse.json({
      success: true,
      tax: { ...created, rate: Number(created.rate) || 0 }
    })
  } catch (err: any) {
    console.error('POST /api/taxes error:', err)
    return NextResponse.json({ error: err.message || 'Gagal menambah pajak' }, { status: 500 })
  }
}

export async function PATCH(req: Request) {
  try {
    let body: any
    try {
      body = await req.json()
    } catch {
      return NextResponse.json({ error: 'Payload JSON tidak valid atau kosong' }, { status: 400 })
    }

    const reqBizId = typeof body?.business_id === 'string' ? body.business_id : undefined
    const ctx = await getApiContext({ req, requestedBusinessId: reqBizId })
    if (ctx.error) return ctx.error
    const { businessId, supabaseAdmin } = ctx

    if (body?.action === 'update_country') {
      const countryCode = String(body?.country_code || 'ID').trim().toUpperCase().slice(0, 5)
      if (!countryCode) {
        return NextResponse.json({ error: 'Kode negara tidak valid' }, { status: 400 })
      }

      const { error: updErr } = await supabaseAdmin
        .from('businesses')
        .update({ country_code: countryCode })
        .eq('id', businessId)

      if (updErr) throw updErr

      if (body?.seed_presets) {
        const [{ data: existing }, accountMap] = await Promise.all([
          supabaseAdmin
            .from('business_taxes')
            .select('short_code')
            .eq('business_id', businessId),
          getOrCreateDefaultAccounts(businessId, supabaseAdmin).catch(() => ({} as Record<string, string>))
        ])

        const existingCodes = new Set(
          (existing || []).map((e: any) => String(e.short_code || '').trim().toLowerCase())
        )
        const presets = getCountryTaxPresets(countryCode).filter(
          p => !existingCodes.has(p.short_code.trim().toLowerCase())
        )

        if (presets.length > 0) {
          await supabaseAdmin.from('business_taxes').insert(
            presets.map(p => ({
              business_id: businessId,
              name: p.name,
              short_code: p.short_code,
              rate: p.rate,
              tax_type: p.tax_type,
              applies_to: p.applies_to,
              description: p.description,
              is_inclusive_default: p.is_inclusive_default,
              is_default: p.is_default,
              is_active: p.is_active,
              account_id: accountMap[p.default_account_code] || null,
              sales_account_id: accountMap[p.default_account_code] || null,
              purchase_account_id: accountMap[p.default_purchase_account_code] || null,
              country_code: countryCode,
              sort_order: p.sort_order
            }))
          )
        }
      }

      invalidateBusinessTaxesCache(businessId)
      const taxes = await getOrSeedBusinessTaxes(businessId, supabaseAdmin)
      return NextResponse.json({ success: true, country_code: countryCode, taxes })
    }

    if (body?.action === 'update_settings') {
      const updates: Record<string, boolean> = {}
      if (body.is_pkp !== undefined) updates.is_pkp = Boolean(body.is_pkp)
      if (body.default_tax_inclusive !== undefined) {
        updates.default_tax_inclusive = Boolean(body.default_tax_inclusive)
      }
      if (Object.keys(updates).length === 0) {
        return NextResponse.json({ error: 'Tidak ada pengaturan yang diubah' }, { status: 400 })
      }
      const { error: updErr } = await supabaseAdmin
        .from('businesses')
        .update(updates)
        .eq('id', businessId)
      if (updErr) throw updErr

      invalidateBusinessTaxesCache(businessId)
      return NextResponse.json({ success: true, ...updates })
    }

    return NextResponse.json({ error: 'Aksi tidak dikenali' }, { status: 400 })
  } catch (err: any) {
    console.error('PATCH /api/taxes error:', err)
    return NextResponse.json({ error: err.message || 'Gagal memperbarui negara pajak' }, { status: 500 })
  }
}
