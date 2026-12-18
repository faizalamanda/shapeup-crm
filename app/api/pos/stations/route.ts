// API Route: /api/pos/stations - Manage Custom Production Stations & POS Mode
import { getApiContext } from '@/lib/apiContext'
import { sanitizePaperSize } from '@/lib/pos/printerAdapter'
import { NextResponse } from 'next/server'

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID_RE.test(v)

// GET /api/pos/stations - Fetch stations and mapped categories for active business
export async function GET(req: Request) {
  try {
    const ctx = await getApiContext({ req })
    if (ctx.error) return ctx.error
    const { businessId, supabase, supabaseAdmin } = ctx
    const dbClient = supabaseAdmin || supabase

    // Run all 4 independent business queries in parallel for minimal latency
    const [stRes, catRes, bizRes, prtRes] = await Promise.all([
      dbClient
        .from('pos_production_stations')
        .select('*')
        .eq('business_id', businessId)
        .order('sort_order', { ascending: true })
        .order('created_at', { ascending: true }),
      dbClient
        .from('categories')
        .select('id, name, production_station_id')
        .eq('business_id', businessId)
        .order('name', { ascending: true }),
      dbClient
        .from('businesses')
        .select('pos_mode, industry')
        .eq('id', businessId)
        .maybeSingle(),
      dbClient
        .from('pos_printer_devices')
        .select('id, name, connection_type, paper_size, address, is_default')
        .eq('business_id', businessId)
        .order('name', { ascending: true })
    ])

    if (stRes.error && !stRes.error.message?.includes('does not exist')) {
      return NextResponse.json({ error: stRes.error.message }, { status: 500 })
    }

    let categories: any[] | null = catRes.data
    let catErr = catRes.error

    // Resilient fallback if production_station_id migration has not been run yet
    if (catErr && (catErr.message?.includes('production_station_id') || catErr.message?.includes('does not exist'))) {
      const { data: fallbackCats } = await dbClient
        .from('categories')
        .select('id, name')
        .eq('business_id', businessId)
        .order('name', { ascending: true })
      categories = (fallbackCats || []).map((c: any) => ({ id: c.id, name: c.name, production_station_id: null }))
      catErr = null
    }

    if (catErr) {
      return NextResponse.json({ error: catErr.message }, { status: 500 })
    }

    const hasPersistedMode = !bizRes.error && Boolean(bizRes.data?.pos_mode)
    return NextResponse.json({
      stations: stRes.data || [],
      categories: categories || [],
      printers: prtRes.data || [],
      posMode: hasPersistedMode ? bizRes.data!.pos_mode : null,
      posModePersisted: hasPersistedMode,
      industry: bizRes.data?.industry || 'retail'
    })
  } catch (err: any) {
    return NextResponse.json({ error: err.message || 'Terjadi kesalahan server' }, { status: 500 })
  }
}

// POST /api/pos/stations - Upsert, delete station or update POS mode
export async function POST(req: Request) {
  try {
    const ctx = await getApiContext({ req })
    if (ctx.error) return ctx.error
    const { businessId, supabase, supabaseAdmin } = ctx
    const dbClient = supabaseAdmin || supabase

    const body = await req.json().catch(() => null)
    if (!body) {
      return NextResponse.json({ error: 'Body permintaan tidak valid' }, { status: 400 })
    }

    const { action } = body

    // 1. Update POS Mode on business ('retail' | 'fnb' | 'custom')
    if (action === 'update_pos_mode') {
      const mode = String(body.pos_mode || 'retail').toLowerCase()
      if (!['retail', 'fnb', 'custom'].includes(mode)) {
        return NextResponse.json({ error: 'Mode POS tidak valid' }, { status: 400 })
      }

      const { error: updErr } = await dbClient
        .from('businesses')
        .update({ pos_mode: mode })
        .eq('id', businessId)

      if (updErr) {
        return NextResponse.json({ error: 'Gagal memperbarui mode POS: ' + updErr.message }, { status: 500 })
      }

      return NextResponse.json({ success: true, posMode: mode })
    }

    // 1b. Update Category Production Station Mapping
    if (action === 'update_category_station') {
      const { category_id, station_id } = body
      if (!isUuid(category_id)) {
        return NextResponse.json({ error: 'ID kategori tidak valid' }, { status: 400 })
      }
      const targetStationId = isUuid(station_id) ? station_id : null

      const { data: updatedCat, error: catErr } = await dbClient
        .from('categories')
        .update({ production_station_id: targetStationId })
        .eq('id', category_id)
        .eq('business_id', businessId)
        .select('id, production_station_id')
        .maybeSingle()

      if (catErr) {
        const msg = catErr.message || ''
        if (msg.includes('production_station_id') || msg.includes('does not exist') || msg.includes('schema cache')) {
          return NextResponse.json(
            {
              error:
                'Kolom stasiun produksi di database belum aktif. Jalankan migrasi SQL pos_production_stations lalu reload schema.'
            },
            { status: 500 }
          )
        }
        return NextResponse.json({ error: 'Gagal memperbarui stasiun kategori: ' + msg }, { status: 500 })
      }

      if (!updatedCat) {
        return NextResponse.json(
          { error: 'Kategori tidak ditemukan pada unit bisnis aktif.' },
          { status: 404 }
        )
      }

      return NextResponse.json({ success: true, category_id, station_id: updatedCat.production_station_id ?? targetStationId })
    }

    // 2. Delete station
    if (action === 'delete') {
      const stationId = body.id
      if (!isUuid(stationId)) {
        return NextResponse.json({ error: 'ID stasiun tidak valid' }, { status: 400 })
      }

      // Decouple categories first defensively
      await dbClient
        .from('categories')
        .update({ production_station_id: null })
        .eq('production_station_id', stationId)
        .eq('business_id', businessId)

      const { error: delErr } = await dbClient
        .from('pos_production_stations')
        .delete()
        .eq('id', stationId)
        .eq('business_id', businessId)

      if (delErr) {
        return NextResponse.json({ error: 'Gagal menghapus stasiun: ' + delErr.message }, { status: 500 })
      }

      return NextResponse.json({ success: true, message: 'Stasiun berhasil dihapus' })
    }

    // 3. Save / Upsert Station
    const {
      id: rawId,
      name,
      code,
      icon = '🍳',
      paper_size = '58mm',
      printer_device_id,
      printer_connection_type = 'same_as_cashier',
      printer_name,
      sound_buzzer = true,
      auto_cut = true,
      is_active = true,
      category_ids
    } = body

    const cleanName = String(name || '').trim()
    if (!cleanName) {
      return NextResponse.json({ error: 'Nama stasiun wajib diisi' }, { status: 400 })
    }

    const stationId = isUuid(rawId) ? rawId : undefined
    const cleanPrinterId = isUuid(printer_device_id) ? printer_device_id : null
    let savedStation: any = null

    const safePaperSize = sanitizePaperSize(paper_size)

    const stationPayload: Record<string, any> = {
      name: cleanName,
      code: code ? String(code).trim().toUpperCase() : null,
      icon: String(icon || '🍳'),
      paper_size: safePaperSize,
      printer_device_id: cleanPrinterId,
      printer_connection_type: ['same_as_cashier', 'system', 'bluetooth', 'lan'].includes(printer_connection_type) 
        ? printer_connection_type 
        : 'same_as_cashier',
      printer_name: printer_name ? String(printer_name).trim() : null,
      sound_buzzer: Boolean(sound_buzzer),
      auto_cut: Boolean(auto_cut),
      is_active: Boolean(is_active)
    }

    if (stationId) {
      // Update existing station
      let { data, error: updErr } = await dbClient
        .from('pos_production_stations')
        .update({
          ...stationPayload,
          updated_at: new Date().toISOString()
        })
        .eq('id', stationId)
        .eq('business_id', businessId)
        .select()
        .single()

      // Resilient fallback if extra columns not yet in DB
      if (updErr && updErr.message?.includes('does not exist')) {
        const { data: fallbackData, error: fbErr } = await dbClient
          .from('pos_production_stations')
          .update({
            name: cleanName,
            code: code ? String(code).trim().toUpperCase() : null,
            icon: String(icon || '🍳'),
            paper_size: safePaperSize,
            printer_device_id: cleanPrinterId,
            is_active: Boolean(is_active),
            updated_at: new Date().toISOString()
          })
          .eq('id', stationId)
          .eq('business_id', businessId)
          .select()
          .single()
        data = fallbackData
        updErr = fbErr
      }

      if (updErr) {
        return NextResponse.json({ error: 'Gagal memperbarui stasiun: ' + updErr.message }, { status: 500 })
      }
      savedStation = data
    } else {
      // Insert new station
      let { data, error: insErr } = await dbClient
        .from('pos_production_stations')
        .insert({
          business_id: businessId,
          ...stationPayload
        })
        .select()
        .single()

      // Resilient fallback if extra columns not yet in DB
      if (insErr && insErr.message?.includes('does not exist')) {
        const { data: fallbackData, error: fbErr } = await dbClient
          .from('pos_production_stations')
          .insert({
            business_id: businessId,
            name: cleanName,
            code: code ? String(code).trim().toUpperCase() : null,
            icon: String(icon || '🍳'),
            paper_size: safePaperSize,
            printer_device_id: cleanPrinterId,
            is_active: Boolean(is_active)
          })
          .select()
          .single()
        data = fallbackData
        insErr = fbErr
      }

      if (insErr) {
        return NextResponse.json({ error: 'Gagal menambahkan stasiun: ' + insErr.message }, { status: 500 })
      }
      savedStation = data
    }

    // 4. Update Category Mappings atomically
    const targetStationId = savedStation.id
    if (Array.isArray(category_ids)) {
      const validCategoryIds = category_ids.filter((cid: any) => isUuid(cid))

      // Unassign categories previously on this station that are no longer checked
      await dbClient
        .from('categories')
        .update({ production_station_id: null })
        .eq('production_station_id', targetStationId)
        .eq('business_id', businessId)

      // Assign selected categories
      if (validCategoryIds.length > 0) {
        await dbClient
          .from('categories')
          .update({ production_station_id: targetStationId })
          .in('id', validCategoryIds)
          .eq('business_id', businessId)
      }
    }

    return NextResponse.json({ success: true, station: savedStation })
  } catch (err: any) {
    return NextResponse.json({ error: err.message || 'Terjadi kesalahan server' }, { status: 500 })
  }
}

