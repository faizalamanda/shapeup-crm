import { NextResponse } from 'next/server'
import { getApiContext } from '@/lib/apiContext'
import { createDefaultQuickBoardConfig, sanitizeQuickBoardConfig, QuickBoardConfig } from '@/lib/pos/quickBoardStore'

export const preferredRegion = 'sin1'

const PLATFORM_NAME = 'pos_fnb_quickboard'
const STORE_URL = 'internal://pos_fnb_quickboard'
const CACHE_TTL_MS = 60_000

const serverConfigCache = new Map<string, { config: QuickBoardConfig; expiresAt: number }>()

function isUuid(val: unknown): val is string {
  return typeof val === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(val)
}

/**
 * Verify caller is Owner or assigned Staff of the requested business.
 * Both Owner/Admin and Staff/Cashiers are allowed to edit QuickBoard layouts.
 */
async function checkBusinessMember(businessId: string, userId: string, adminClient: any) {
  const [bizRes, staffRes] = await Promise.all([
    adminClient.from('businesses').select('id, owner_id').eq('id', businessId).maybeSingle(),
    adminClient
      .from('business_staff')
      .select('id, role')
      .eq('business_id', businessId)
      .eq('profile_id', userId)
      .maybeSingle()
  ])
  const isOwner = bizRes.data?.owner_id === userId
  const isStaff = Boolean(staffRes.data)
  return { isMember: isOwner || isStaff, isOwner, isStaff }
}

export async function GET(req: Request) {
  try {
    const url = new URL(req.url)
    const rawBizId = url.searchParams.get('business_id') || req.headers.get('x-business-id') || ''
    const requestedBusinessId = isUuid(rawBizId) ? rawBizId : undefined

    const ctx = await getApiContext({ req, requestedBusinessId })
    if (ctx.error) return ctx.error
    const { user, businessId, supabaseAdmin } = ctx

    if (!businessId || !isUuid(businessId)) {
      return NextResponse.json({ error: 'Unit bisnis aktif tidak ditemukan' }, { status: 400 })
    }

    const { isMember } = await checkBusinessMember(businessId, user.id, supabaseAdmin)
    if (!isMember) {
      return NextResponse.json({ error: 'Akses ditolak. Anda bukan anggota unit bisnis ini.' }, { status: 403 })
    }

    const now = Date.now()
    const cached = serverConfigCache.get(businessId)
    if (cached && cached.expiresAt > now) {
      return NextResponse.json({ success: true, config: cached.config, cached: true })
    }

    const { data: rows, error } = await supabaseAdmin
      .from('integrations')
      .select('api_credentials')
      .eq('platform_name', PLATFORM_NAME)
      .filter('api_credentials->>business_id', 'eq', businessId)
      .limit(1)

    if (error) {
      console.warn('[API /api/pos/quickboard GET] Query warning:', error.message)
    }

    const rawConfig = rows?.[0]?.api_credentials?.config
    const config = rawConfig ? sanitizeQuickBoardConfig(rawConfig) : createDefaultQuickBoardConfig()

    serverConfigCache.set(businessId, { config, expiresAt: now + CACHE_TTL_MS })
    return NextResponse.json({ success: true, config })
  } catch (err: any) {
    console.error('[API /api/pos/quickboard GET] Error:', err)
    return NextResponse.json({ error: err?.message || 'Internal server error' }, { status: 500 })
  }
}

export async function POST(req: Request) {
  try {
    const body = await req.json().catch(() => null)
    const url = new URL(req.url)
    const rawBizId =
      (isUuid(body?.business_id) ? body.business_id : '') ||
      url.searchParams.get('business_id') ||
      req.headers.get('x-business-id') ||
      ''
    const requestedBusinessId = isUuid(rawBizId) ? rawBizId : undefined

    const ctx = await getApiContext({ req, requestedBusinessId })
    if (ctx.error) return ctx.error
    const { user, businessId, supabaseAdmin } = ctx

    if (!businessId || !isUuid(businessId)) {
      return NextResponse.json({ error: 'Unit bisnis aktif tidak ditemukan' }, { status: 400 })
    }

    const { isMember } = await checkBusinessMember(businessId, user.id, supabaseAdmin)
    if (!isMember) {
      return NextResponse.json({ error: 'Akses ditolak. Anda bukan anggota unit bisnis ini.' }, { status: 403 })
    }

    if (!body || typeof body !== 'object' || !body.config) {
      return NextResponse.json({ error: 'Payload konfigurasi QuickBoard tidak valid' }, { status: 400 })
    }

    const cleanConfig = sanitizeQuickBoardConfig({
      ...body.config,
      updatedAt: new Date().toISOString()
    })

    const { data: existing } = await supabaseAdmin
      .from('integrations')
      .select('id')
      .eq('platform_name', PLATFORM_NAME)
      .filter('api_credentials->>business_id', 'eq', businessId)
      .limit(1)

    const payload = {
      user_id: user.id,
      platform_name: PLATFORM_NAME,
      store_url: STORE_URL,
      api_credentials: {
        business_id: businessId,
        config: cleanConfig,
        updated_by: user.id,
        updated_at: cleanConfig.updatedAt
      },
      is_active: true,
      last_sync_at: cleanConfig.updatedAt
    }

    if (existing && existing.length > 0) {
      const { error } = await supabaseAdmin
        .from('integrations')
        .update(payload)
        .eq('id', existing[0].id)
      if (error) {
        return NextResponse.json({ error: `Gagal memperbarui QuickBoard: ${error.message}` }, { status: 500 })
      }
    } else {
      const { error } = await supabaseAdmin
        .from('integrations')
        .insert(payload)
      if (error) {
        return NextResponse.json({ error: `Gagal menyimpan QuickBoard: ${error.message}` }, { status: 500 })
      }
    }

    serverConfigCache.set(businessId, { config: cleanConfig, expiresAt: Date.now() + CACHE_TTL_MS })
    return NextResponse.json({ success: true, config: cleanConfig })
  } catch (err: any) {
    console.error('[API /api/pos/quickboard POST] Error:', err)
    return NextResponse.json({ error: err?.message || 'Internal server error' }, { status: 500 })
  }
}
