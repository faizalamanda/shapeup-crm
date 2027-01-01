import { NextResponse } from 'next/server'
import { getApiContext } from '@/lib/apiContext'
import { invalidateIntegrationConfigCache } from '@/lib/orderLedger'
import {
  getBusinessDefaultValuationMethod,
  invalidateValuationConfigCache,
  normalizeValuationMethodInput,
  ValuationMethod
} from '@/lib/costing'

export const preferredRegion = 'sin1'

// GET: Fetch business global inventory, stock reduction, and default HPP valuation settings
export async function GET(req: Request) {
  try {
    const ctx = await getApiContext({ req })
    if (ctx.error) return ctx.error
    const { businessId: activeBid, supabaseAdmin: admin } = ctx

    const [integrationRes, defaultValuationMethod] = await Promise.all([
      admin
        .from('integrations')
        .select('*')
        .eq('platform_name', 'global')
        .filter('api_credentials->>business_id', 'eq', activeBid),
      getBusinessDefaultValuationMethod(activeBid, admin)
    ])

    if (integrationRes.error) throw integrationRes.error

    const rows = integrationRes.data
    const globalRecord = rows && rows.length > 0 ? rows[0] : null
    const creds = globalRecord?.api_credentials || {}

    return NextResponse.json({
      success: true,
      activeBusinessId: activeBid,
      settings: {
        global_stock_reduction_status: creds.global_stock_reduction_status || ['shipped', 'completed'],
        global_journal_hpp_status: creds.global_journal_hpp_status || ['shipped', 'completed'],
        global_default_hpp_percentage: typeof creds.global_default_hpp_percentage === 'number' ? creds.global_default_hpp_percentage : 0,
        default_valuation_method: defaultValuationMethod,
        updated_at: creds.updated_at || null
      }
    })
  } catch (err: any) {
    console.error('Fetch Global Inventory Settings Error:', err)
    return NextResponse.json({ error: err.message || 'Internal Server Error' }, { status: 500 })
  }
}

// POST: Save business global inventory, stock reduction, and default HPP valuation settings
export async function POST(req: Request) {
  try {
    const body = await req.json().catch(() => null)
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'Payload JSON tidak valid.' }, { status: 400 })
    }

    const ctx = await getApiContext({
      req,
      requestedBusinessId: typeof body.business_id === 'string' ? body.business_id : undefined
    })
    if (ctx.error) return ctx.error
    const { user, businessId: activeBid, supabaseAdmin: admin } = ctx

    // RBAC Guard (Rule 14): Only Owner or Admin/full_access staff may modify global inventory settings
    const [bizRes, staffRes] = await Promise.all([
      admin
        .from('businesses')
        .select('id, owner_id, default_valuation_method')
        .eq('id', activeBid)
        .maybeSingle(),
      admin
        .from('business_staff')
        .select('role, permissions')
        .eq('business_id', activeBid)
        .eq('profile_id', user.id)
        .maybeSingle()
    ])

    let bizData: any = bizRes.data
    let valuationColumnAvailable = true
    if (bizRes.error && (bizRes.error.code === '42703' || bizRes.error.code === 'PGRST204')) {
      valuationColumnAvailable = false
      const fallbackBiz = await admin
        .from('businesses')
        .select('id, owner_id')
        .eq('id', activeBid)
        .maybeSingle()
      bizData = fallbackBiz.data
    }

    const isOwner = bizData?.owner_id === user.id
    const staffRole = staffRes.data?.role
    const staffPerms: string[] = Array.isArray(staffRes.data?.permissions) ? staffRes.data.permissions : []
    const isAdminOrFullAccess = staffRole === 'admin' || staffPerms.includes('full_access')

    if (!isOwner && !isAdminOrFullAccess) {
      return NextResponse.json(
        { error: 'Akses ditolak: Hanya Pemilik atau Admin yang dapat mengubah pengaturan stok & HPP global.' },
        { status: 403 }
      )
    }

    const {
      global_stock_reduction_status,
      global_journal_hpp_status,
      global_default_hpp_percentage,
      default_valuation_method
    } = body

    const previousMethod: ValuationMethod =
      normalizeValuationMethodInput(bizData?.default_valuation_method) || 'AVERAGE'
    const parsedValuationMethod: ValuationMethod =
      default_valuation_method !== undefined
        ? normalizeValuationMethodInput(default_valuation_method) || 'AVERAGE'
        : previousMethod

    // Check if global integrations record already exists
    const { data: existingRows } = await admin
      .from('integrations')
      .select('id, api_credentials')
      .eq('platform_name', 'global')
      .filter('api_credentials->>business_id', 'eq', activeBid)

    const existing = existingRows && existingRows.length > 0 ? existingRows[0] : null

    const apiCredentials = {
      ...(existing?.api_credentials || {}),
      business_id: activeBid,
      global_stock_reduction_status: Array.isArray(global_stock_reduction_status) && global_stock_reduction_status.length > 0
        ? global_stock_reduction_status
        : ['shipped', 'completed'],
      global_journal_hpp_status: Array.isArray(global_journal_hpp_status) && global_journal_hpp_status.length > 0
        ? global_journal_hpp_status
        : ['shipped', 'completed'],
      global_default_hpp_percentage: typeof global_default_hpp_percentage === 'number' && !isNaN(global_default_hpp_percentage)
        ? Math.max(0, Math.min(100, global_default_hpp_percentage))
        : 0,
      default_valuation_method: parsedValuationMethod,
      updated_at: new Date().toISOString()
    }

    let resultData = null
    if (existing) {
      const { data: updated, error: updateErr } = await admin
        .from('integrations')
        .update({
          api_credentials: apiCredentials,
          is_active: true,
          last_sync_at: new Date().toISOString()
        })
        .eq('id', existing.id)
        .select()
        .single()

      if (updateErr) throw updateErr
      resultData = updated
    } else {
      const { data: inserted, error: insertErr } = await admin
        .from('integrations')
        .insert({
          user_id: user.id,
          platform_name: 'global',
          store_url: 'global://settings',
          api_credentials: apiCredentials,
          is_active: true,
          last_sync_at: new Date().toISOString()
        })
        .select()
        .single()

      if (insertErr) throw insertErr
      resultData = inserted
    }

    // Persist canonical default_valuation_method on public.businesses & log audit trail if changed
    if (valuationColumnAvailable && default_valuation_method !== undefined) {
      const { error: bizUpdateErr } = await admin
        .from('businesses')
        .update({ default_valuation_method: parsedValuationMethod })
        .eq('id', activeBid)

      if (bizUpdateErr && bizUpdateErr.code !== '42703' && bizUpdateErr.code !== 'PGRST204') {
        throw bizUpdateErr
      }

      if (parsedValuationMethod !== previousMethod) {
        await admin
          .from('inventory_valuation_audit_log')
          .insert({
            business_id: activeBid,
            product_id: null,
            scope: 'business_default',
            old_value: previousMethod,
            new_value: parsedValuationMethod,
            reason: 'Perubahan metode HPP default unit bisnis via Pengaturan Inventory',
            changed_by: user.id
          })
          .then(({ error: logErr }) => {
            if (logErr && logErr.code !== '42P01') {
              console.warn('[settings/inventory] Failed to write valuation audit log:', logErr.message)
            }
          })
      }
    }

    // Invalidate in-memory caches
    invalidateIntegrationConfigCache(activeBid)
    invalidateValuationConfigCache(activeBid)

    return NextResponse.json({
      success: true,
      settings: {
        ...(resultData?.api_credentials || apiCredentials),
        default_valuation_method: parsedValuationMethod
      }
    })
  } catch (err: any) {
    console.error('Save Global Inventory Settings Error:', err)
    return NextResponse.json({ error: err.message || 'Internal Server Error' }, { status: 500 })
  }
}
