import { NextResponse } from 'next/server'
import { getApiContext } from '@/lib/apiContext'
import { isPlatformSuperadmin } from '@/lib/platformAuth'
import {
  DEFAULT_COOKIE_WINDOW_DAYS,
  DEFAULT_MIN_PAYOUT_AMOUNT,
  DEFAULT_PARTNER_SETTINGS,
  isMissingPartnerTablesError,
  parseNonNegativeInt,
} from '@/lib/partnerHelper'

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
        { error: 'Akses ditolak: Hanya Platform Superadmin yang dapat mengubah pengaturan Program Partner.' },
        { status: 403 }
      ),
    }
  }
  return { user, supabaseAdmin }
}

export async function GET(req: Request) {
  try {
    const auth = await verifySuperadmin(req)
    if ('error' in auth) return auth.error
    const { supabaseAdmin } = auth

    const { data, error } = await supabaseAdmin
      .from('partner_settings')
      .select('*')
      .eq('id', 1)
      .maybeSingle()

    if (error) {
      if (isMissingPartnerTablesError(error)) {
        return NextResponse.json({ migrationPending: true, settings: DEFAULT_PARTNER_SETTINGS })
      }
      throw error
    }

    return NextResponse.json({
      settings: data || DEFAULT_PARTNER_SETTINGS,
    })
  } catch (err: unknown) {
    console.error('[GET /api/platform/partner/settings] Error:', err)
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Gagal memuat pengaturan partner.' },
      { status: 500 }
    )
  }
}

export async function PATCH(req: Request) {
  try {
    const auth = await verifySuperadmin(req)
    if ('error' in auth) return auth.error
    const { user, supabaseAdmin } = auth

    const body = await req.json().catch(() => null)
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'Payload tidak valid.' }, { status: 400 })
    }

    const attributionModel = body.attribution_model === 'first_touch' ? 'first_touch' : 'last_touch'
    const paidAdsOverride = Boolean(body.paid_ads_override)
    const cookieWindowDays = Math.max(
      1,
      Math.min(365, parseNonNegativeInt(body.cookie_window_days, DEFAULT_COOKIE_WINDOW_DAYS))
    )
    const defaultMinPayoutAmount = parseNonNegativeInt(
      body.default_min_payout_amount,
      DEFAULT_MIN_PAYOUT_AMOUNT
    )

    const { data, error } = await supabaseAdmin
      .from('partner_settings')
      .upsert(
        {
          id: 1,
          attribution_model: attributionModel,
          paid_ads_override: paidAdsOverride,
          cookie_window_days: cookieWindowDays,
          default_min_payout_amount: defaultMinPayoutAmount,
          updated_by: user.id,
          updated_at: new Date().toISOString(),
        },
        { onConflict: 'id' }
      )
      .select('*')
      .single()

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 400 })
    }

    return NextResponse.json({ success: true, settings: data })
  } catch (err: unknown) {
    console.error('[PATCH /api/platform/partner/settings] Error:', err)
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Gagal menyimpan pengaturan atribusi partner.' },
      { status: 500 }
    )
  }
}
