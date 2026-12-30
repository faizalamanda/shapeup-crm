import { NextResponse } from 'next/server'
import { getApiContext } from '@/lib/apiContext'
import { isPlatformSuperadmin } from '@/lib/platformAuth'
import { fetchAllSupabaseRows } from '@/lib/chunkedQueryHelper'
import {
  DEFAULT_MIN_PAYOUT_AMOUNT,
  isMissingPartnerTablesError,
  parseNonNegativeInt,
  parseNonNegativeNumber,
  slugifySchemeCode,
  type CommissionTier,
} from '@/lib/partnerHelper'
import { isUuid } from '@/lib/subscriptionHelper'

async function verifySuperadmin(req: Request) {
  const ctx = await getApiContext({ requireBusiness: false, req })
  if (ctx.error) return { error: ctx.error }

  const { user, supabaseAdmin } = ctx
  const { data: profile } = await supabaseAdmin
    .from('profiles')
    .select('email')
    .eq('id', user.id)
    .maybeSingle()

  const email = user.email || profile?.email
  if (!isPlatformSuperadmin(email)) {
    return {
      error: NextResponse.json(
        { error: 'Akses ditolak: Hanya Platform Superadmin yang dapat mengelola skema komisi partner.' },
        { status: 403 }
      ),
    }
  }
  return { user, supabaseAdmin }
}

function sanitizeTiers(raw: unknown): CommissionTier[] {
  if (!Array.isArray(raw)) return []
  return raw
    .map((item) => {
      if (!item || typeof item !== 'object') return null
      const rec = item as Record<string, unknown>
      const minRef = parseNonNegativeInt(rec.min_active_referrals, -1)
      const rate = parseNonNegativeNumber(rec.rate, -1)
      if (minRef < 0 || rate < 0 || rate > 100) return null
      return {
        min_active_referrals: minRef,
        rate,
        label: typeof rec.label === 'string' ? rec.label.trim().slice(0, 40) : undefined,
      } as CommissionTier
    })
    .filter((t): t is CommissionTier => Boolean(t))
    .sort((a, b) => a.min_active_referrals - b.min_active_referrals)
}

export async function GET(req: Request) {
  try {
    const auth = await verifySuperadmin(req)
    if ('error' in auth) return auth.error
    const { supabaseAdmin } = auth

    const { data: schemes, error } = await supabaseAdmin
      .from('partner_commission_schemes')
      .select('*')
      .order('is_default', { ascending: false })
      .order('created_at', { ascending: true })

    if (error) {
      if (isMissingPartnerTablesError(error)) {
        return NextResponse.json({ migrationPending: true, schemes: [] })
      }
      throw error
    }

    const partners = await fetchAllSupabaseRows<{ id: string; scheme_id: string | null; status: string }>(
      (from, to) =>
        supabaseAdmin
          .from('partners')
          .select('id, scheme_id, status')
          .order('id', { ascending: true })
          .range(from, to)
    )

    const counts = new Map<string, { total: number; active: number }>()
    partners.forEach((p) => {
      if (!p.scheme_id) return
      const cur = counts.get(p.scheme_id) || { total: 0, active: 0 }
      cur.total += 1
      if (p.status === 'active') cur.active += 1
      counts.set(p.scheme_id, cur)
    })

    const enriched = (schemes || []).map((s) => {
      const c = counts.get(s.id) || { total: 0, active: 0 }
      return {
        ...s,
        commission_value: Number(s.commission_value) || 0,
        first_payment_value: s.first_payment_value !== null && s.first_payment_value !== undefined ? Number(s.first_payment_value) : null,
        min_payout_amount: Math.round(Number(s.min_payout_amount) || 0),
        partnerCount: c.total,
        activePartnerCount: c.active,
      }
    })

    return NextResponse.json({ schemes: enriched })
  } catch (err: unknown) {
    console.error('[GET /api/platform/partner/schemes] Error:', err)
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Gagal memuat daftar skema komisi.' },
      { status: 500 }
    )
  }
}

export async function POST(req: Request) {
  try {
    const auth = await verifySuperadmin(req)
    if ('error' in auth) return auth.error
    const { supabaseAdmin } = auth

    const body = await req.json().catch(() => null)
    if (!body || typeof body.name !== 'string' || !body.name.trim()) {
      return NextResponse.json({ error: 'Nama skema komisi wajib diisi.' }, { status: 400 })
    }

    const name = body.name.trim().slice(0, 80)
    const code = slugifySchemeCode(typeof body.code === 'string' && body.code.trim() ? body.code : name)
    if (!code) {
      return NextResponse.json({ error: 'Kode skema tidak valid.' }, { status: 400 })
    }

    const commissionType =
      body.commission_type === 'fixed' || body.commission_type === 'tiered'
        ? body.commission_type
        : 'percentage'
    const rawVal = parseNonNegativeNumber(body.commission_value, 10)
    const commissionValue = commissionType === 'percentage' ? Math.min(100, rawVal) : Math.round(rawVal)

    const hasFirstPayment =
      body.first_payment_value !== null &&
      body.first_payment_value !== undefined &&
      body.first_payment_value !== ''
    const firstPaymentType = hasFirstPayment
      ? (body.first_payment_type === 'fixed' ? 'fixed' : 'percentage')
      : null
    const firstPaymentValue = hasFirstPayment
      ? (firstPaymentType === 'percentage'
          ? Math.min(100, parseNonNegativeNumber(body.first_payment_value, 0))
          : Math.round(parseNonNegativeNumber(body.first_payment_value, 0)))
      : null

    const tiersJson = commissionType === 'tiered' ? sanitizeTiers(body.tiers_json) : []
    if (commissionType === 'tiered' && tiersJson.length === 0) {
      return NextResponse.json(
        { error: 'Skema bertingkat (tiered) wajib memiliki minimal 1 tingkat tier.' },
        { status: 400 }
      )
    }

    const hasDurationCap =
      body.recurring_duration_months !== null &&
      body.recurring_duration_months !== undefined &&
      body.recurring_duration_months !== '' &&
      Number(body.recurring_duration_months) > 0
    const recurringDurationMonths = hasDurationCap
      ? Math.max(1, Math.min(240, Math.floor(Number(body.recurring_duration_months))))
      : null

    const holdingDays = parseNonNegativeInt(body.holding_days, 0)
    const minPayoutAmount = parseNonNegativeInt(body.min_payout_amount, DEFAULT_MIN_PAYOUT_AMOUNT)
    const isActive = body.is_active !== false
    const isDefault = Boolean(body.is_default) && isActive

    if (isDefault) {
      await supabaseAdmin
        .from('partner_commission_schemes')
        .update({ is_default: false, updated_at: new Date().toISOString() })
        .eq('is_default', true)
    }

    const { data, error } = await supabaseAdmin
      .from('partner_commission_schemes')
      .insert({
        code,
        name,
        description: typeof body.description === 'string' ? body.description.trim().slice(0, 300) || null : null,
        commission_type: commissionType,
        commission_value: commissionValue,
        first_payment_type: firstPaymentType,
        first_payment_value: firstPaymentValue,
        tiers_json: tiersJson,
        recurring_duration_months: recurringDurationMonths,
        holding_days: holdingDays,
        min_payout_amount: minPayoutAmount,
        is_active: isActive,
        is_default: isDefault,
      })
      .select('*')
      .single()

    if (error) {
      if (error.code === '23505') {
        return NextResponse.json({ error: `Kode skema "${code}" sudah digunakan.` }, { status: 409 })
      }
      return NextResponse.json({ error: error.message }, { status: 400 })
    }

    return NextResponse.json({ success: true, scheme: data }, { status: 201 })
  } catch (err: unknown) {
    console.error('[POST /api/platform/partner/schemes] Error:', err)
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Gagal membuat skema komisi.' },
      { status: 500 }
    )
  }
}

export async function PATCH(req: Request) {
  try {
    const auth = await verifySuperadmin(req)
    if ('error' in auth) return auth.error
    const { supabaseAdmin } = auth

    const body = await req.json().catch(() => null)
    if (!body || !isUuid(body.id)) {
      return NextResponse.json({ error: 'ID skema komisi tidak valid.' }, { status: 400 })
    }

    const schemeId = body.id.trim()
    const updatePayload: Record<string, unknown> = {
      updated_at: new Date().toISOString(),
    }

    if (typeof body.name === 'string' && body.name.trim()) {
      updatePayload.name = body.name.trim().slice(0, 80)
    }
    if (body.description !== undefined) {
      updatePayload.description = typeof body.description === 'string' ? body.description.trim().slice(0, 300) || null : null
    }
    if (body.commission_type === 'percentage' || body.commission_type === 'fixed' || body.commission_type === 'tiered') {
      updatePayload.commission_type = body.commission_type
    }
    if (body.commission_value !== undefined) {
      const val = parseNonNegativeNumber(body.commission_value, 0)
      updatePayload.commission_value = body.commission_type === 'fixed' ? Math.round(val) : Math.min(100, val)
    }
    if (body.first_payment_value !== undefined) {
      if (body.first_payment_value === null || body.first_payment_value === '') {
        updatePayload.first_payment_type = null
        updatePayload.first_payment_value = null
      } else {
        const ft = body.first_payment_type === 'fixed' ? 'fixed' : 'percentage'
        updatePayload.first_payment_type = ft
        updatePayload.first_payment_value =
          ft === 'percentage'
            ? Math.min(100, parseNonNegativeNumber(body.first_payment_value, 0))
            : Math.round(parseNonNegativeNumber(body.first_payment_value, 0))
      }
    }
    if (body.tiers_json !== undefined) {
      updatePayload.tiers_json = sanitizeTiers(body.tiers_json)
    }
    if (body.recurring_duration_months !== undefined) {
      if (body.recurring_duration_months === null || body.recurring_duration_months === '' || Number(body.recurring_duration_months) <= 0) {
        updatePayload.recurring_duration_months = null
      } else {
        updatePayload.recurring_duration_months = Math.max(1, Math.min(240, Math.floor(Number(body.recurring_duration_months))))
      }
    }
    if (body.holding_days !== undefined) {
      updatePayload.holding_days = parseNonNegativeInt(body.holding_days, 0)
    }
    if (body.min_payout_amount !== undefined) {
      updatePayload.min_payout_amount = parseNonNegativeInt(body.min_payout_amount, DEFAULT_MIN_PAYOUT_AMOUNT)
    }
    if (typeof body.is_active === 'boolean') {
      updatePayload.is_active = body.is_active
      if (!body.is_active) {
        updatePayload.is_default = false
      }
    }
    if (body.is_default === true) {
      if (body.is_active === false) {
        return NextResponse.json({ error: 'Skema nonaktif tidak dapat dijadikan skema default.' }, { status: 400 })
      }
      await supabaseAdmin
        .from('partner_commission_schemes')
        .update({ is_default: false, updated_at: new Date().toISOString() })
        .eq('is_default', true)
        .neq('id', schemeId)
      updatePayload.is_default = true
      updatePayload.is_active = true
    } else if (body.is_default === false) {
      updatePayload.is_default = false
    }

    const { data, error } = await supabaseAdmin
      .from('partner_commission_schemes')
      .update(updatePayload)
      .eq('id', schemeId)
      .select('*')
      .single()

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 400 })
    }

    return NextResponse.json({ success: true, scheme: data })
  } catch (err: unknown) {
    console.error('[PATCH /api/platform/partner/schemes] Error:', err)
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Gagal memperbarui skema komisi.' },
      { status: 500 }
    )
  }
}
