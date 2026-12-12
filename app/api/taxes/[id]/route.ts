import { NextResponse } from 'next/server'
import { getApiContext } from '@/lib/apiContext'
import { invalidateBusinessTaxesCache, resolveValidatedTaxAccountId } from '@/lib/taxServerHelper'
import { normalizeDppRatio } from '@/lib/taxEngine'
import { isUuid } from '@/lib/utils'

export async function PATCH(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params
    if (!isUuid(id)) {
      return NextResponse.json({ error: 'ID pajak tidak valid' }, { status: 400 })
    }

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

    const { data: existing, error: fetchErr } = await supabaseAdmin
      .from('business_taxes')
      .select('*')
      .eq('id', id)
      .eq('business_id', businessId)
      .maybeSingle()

    if (fetchErr || !existing) {
      return NextResponse.json({ error: 'Pajak tidak ditemukan' }, { status: 404 })
    }

    const updates: Record<string, any> = {
      updated_at: new Date().toISOString()
    }

    if (body.name !== undefined) {
      const name = String(body.name || '').trim()
      if (!name) return NextResponse.json({ error: 'Nama pajak wajib diisi' }, { status: 400 })
      const { data: sameBizTaxes } = await supabaseAdmin
        .from('business_taxes')
        .select('id, name')
        .eq('business_id', businessId)
        .neq('id', id)
      const dup = (sameBizTaxes || []).find(
        (t: any) => String(t.name || '').trim().toLowerCase() === name.toLowerCase()
      )
      if (dup) {
        return NextResponse.json(
          { error: `Pajak dengan nama "${name}" sudah ada. Gunakan nama lain.` },
          { status: 409 }
        )
      }
      updates.name = name
    }

    if (body.short_code !== undefined) {
      const sc = String(body.short_code || '').trim().slice(0, 12)
      if (sc) updates.short_code = sc
    }

    if (body.rate !== undefined) {
      const rate = Number(body.rate)
      if (!Number.isFinite(rate) || rate < 0 || rate > 100) {
        return NextResponse.json({ error: 'Tarif pajak harus di antara 0% sampai 100%' }, { status: 400 })
      }
      updates.rate = rate
    }

    if (body.dpp_ratio !== undefined) {
      updates.dpp_ratio = normalizeDppRatio(body.dpp_ratio)
    }

    const effectiveTaxType =
      body.tax_type !== undefined
        ? (body.tax_type === 'withholding_tax' ? 'withholding_tax' : 'sales_tax')
        : existing.tax_type

    if (body.tax_type !== undefined) {
      updates.tax_type = effectiveTaxType
      if (effectiveTaxType === 'withholding_tax') {
        updates.is_default = false
        updates.is_inclusive_default = false
      }
    }

    if (body.applies_to !== undefined) {
      const nextAppliesTo = body.applies_to === 'sales' || body.applies_to === 'purchase' ? body.applies_to : 'both'
      updates.applies_to = nextAppliesTo
      if (nextAppliesTo === 'purchase') {
        updates.is_default = false
      }
    }

    if (body.description !== undefined) {
      updates.description = typeof body.description === 'string' ? body.description.trim().slice(0, 240) || null : null
    }

    const effectiveAppliesTo = updates.applies_to ?? existing.applies_to ?? 'both'

    if (body.is_inclusive_default !== undefined) {
      updates.is_inclusive_default =
        effectiveTaxType === 'sales_tax' ? Boolean(body.is_inclusive_default) : false
    }

    if (body.is_active !== undefined) {
      updates.is_active = Boolean(body.is_active)
      if (!updates.is_active) {
        updates.is_default = false
      }
    }

    if (body.is_default !== undefined) {
      const nextIsDefault =
        effectiveTaxType === 'sales_tax' && effectiveAppliesTo !== 'purchase'
          ? Boolean(body.is_default)
          : false
      updates.is_default = nextIsDefault
      if (nextIsDefault) {
        updates.is_active = true
        await supabaseAdmin
          .from('business_taxes')
          .update({ is_default: false, updated_at: new Date().toISOString() })
          .eq('business_id', businessId)
          .eq('tax_type', 'sales_tax')
          .neq('id', id)
      }
    }

    const requestedSalesAcc = body.sales_account_id !== undefined ? body.sales_account_id : body.account_id
    if (requestedSalesAcc !== undefined) {
      const validatedSalesAcc = await resolveValidatedTaxAccountId(
        businessId,
        requestedSalesAcc,
        effectiveTaxType,
        supabaseAdmin,
        'sales'
      )
      updates.sales_account_id = validatedSalesAcc
      updates.account_id = validatedSalesAcc
    }

    if (body.purchase_account_id !== undefined) {
      updates.purchase_account_id = await resolveValidatedTaxAccountId(
        businessId,
        body.purchase_account_id,
        effectiveTaxType,
        supabaseAdmin,
        'purchase'
      )
    }

    if (body.sort_order !== undefined && Number.isFinite(Number(body.sort_order))) {
      updates.sort_order = Math.round(Number(body.sort_order))
    }

    const { data: updated, error: updErr } = await supabaseAdmin
      .from('business_taxes')
      .update(updates)
      .eq('id', id)
      .eq('business_id', businessId)
      .select('*')
      .single()

    if (updErr) throw updErr
    invalidateBusinessTaxesCache(businessId)

    return NextResponse.json({
      success: true,
      tax: { ...updated, rate: Number(updated.rate) || 0 }
    })
  } catch (err: any) {
    console.error('PATCH /api/taxes/[id] error:', err)
    return NextResponse.json({ error: err.message || 'Gagal memperbarui pajak' }, { status: 500 })
  }
}

export async function DELETE(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params
    if (!isUuid(id)) {
      return NextResponse.json({ error: 'ID pajak tidak valid' }, { status: 400 })
    }

    const ctx = await getApiContext({ req })
    if (ctx.error) return ctx.error
    const { businessId, supabaseAdmin } = ctx

    const url = new URL(req.url)
    const hardDelete = url.searchParams.get('hard') === 'true'

    if (hardDelete) {
      const { error } = await supabaseAdmin
        .from('business_taxes')
        .delete()
        .eq('id', id)
        .eq('business_id', businessId)
      if (error) throw error
      invalidateBusinessTaxesCache(businessId)
      return NextResponse.json({ success: true, archived: false })
    }

    const { data: archived, error } = await supabaseAdmin
      .from('business_taxes')
      .update({
        is_active: false,
        is_default: false,
        updated_at: new Date().toISOString()
      })
      .eq('id', id)
      .eq('business_id', businessId)
      .select('*')
      .maybeSingle()

    if (error) throw error
    if (!archived) {
      return NextResponse.json({ error: 'Pajak tidak ditemukan' }, { status: 404 })
    }

    invalidateBusinessTaxesCache(businessId)
    return NextResponse.json({ success: true, archived: true, tax: archived })
  } catch (err: any) {
    console.error('DELETE /api/taxes/[id] error:', err)
    return NextResponse.json({ error: err.message || 'Gagal menonaktifkan pajak' }, { status: 500 })
  }
}

