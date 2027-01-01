/**
 * ─── Global Inventory Costing & Valuation Engine — Single Gateway Service ───
 *
 * Seluruh modul di ShapeUp CRM (Settings, Produk, Import, Pembelian, POS, Invoice,
 * WooCommerce, Retur, RMA, Opname, Merge Alias) WAJIB menggunakan modul ini
 * untuk membaca/mencatat metode penilaian persediaan dan kalkulasi HPP.
 */

import { SupabaseClient } from '@supabase/supabase-js'
import { isUuid } from '@/lib/utils'
import {
  CostingInBatchParams,
  CostingInBatchResultItem,
  CostingInParams,
  CostingInResult,
  CostingOutBatchParams,
  CostingOutBatchResultItem,
  CostingOutParams,
  CostingOutResult,
  ProductValuationDetail,
  safeValuationMethod,
  ValuationMethod
} from './types'

const CACHE_TTL_MS = 60_000

const businessDefaultValuationCache = new Map<
  string,
  { method: ValuationMethod; expiresAt: number }
>()

export function invalidateValuationConfigCache(businessId?: string) {
  if (businessId) {
    businessDefaultValuationCache.delete(businessId)
  } else {
    businessDefaultValuationCache.clear()
  }
}

/**
 * Membaca default_valuation_method milik unit bisnis (cache 60s, fallback aman 'AVERAGE').
 */
export async function getBusinessDefaultValuationMethod(
  businessId: string,
  supabase: SupabaseClient
): Promise<ValuationMethod> {
  if (!isUuid(businessId)) return 'AVERAGE'

  const now = Date.now()
  const cached = businessDefaultValuationCache.get(businessId)
  if (cached && cached.expiresAt > now) {
    return cached.method
  }

  try {
    const { data, error } = await supabase
      .from('businesses')
      .select('default_valuation_method')
      .eq('id', businessId)
      .maybeSingle()

    if (error) {
      // Tolerate unmigrated column (42703 / PGRST204) gracefully
      if (error.code !== '42703' && error.code !== 'PGRST204') {
        console.warn('[costingService] Failed to read default_valuation_method:', error.message)
      }
      return 'AVERAGE'
    }

    const method = safeValuationMethod((data as any)?.default_valuation_method, 'AVERAGE')
    businessDefaultValuationCache.set(businessId, { method, expiresAt: now + CACHE_TTL_MS })
    return method
  } catch (err) {
    console.warn('[costingService] Unexpected error reading default_valuation_method:', err)
    return 'AVERAGE'
  }
}

/**
 * Cek apakah metode penilaian HPP produk sudah terkunci (sudah memiliki riwayat stock_moves aktif).
 */
export async function isProductValuationLocked(
  supabase: SupabaseClient,
  businessId: string,
  productId: string
): Promise<boolean> {
  if (!isUuid(businessId) || !isUuid(productId)) return false

  const { data, error } = await supabase
    .from('stock_moves')
    .select('id')
    .eq('business_id', businessId)
    .eq('product_id', productId)
    .neq('status', 'cancelled')
    .limit(1)

  if (error) {
    console.warn('[costingService] Failed to check product lock status:', error.message)
    return false
  }

  return Array.isArray(data) && data.length > 0
}

/**
 * Single Gateway untuk seluruh barang MASUK ke Gudang Utama (bucket = 'main').
 * Memanggil ACID RPC `fn_costing_record_in` di PostgreSQL.
 */
export async function recordCostingIn(
  supabase: SupabaseClient,
  params: CostingInParams
): Promise<{ data: CostingInResult | null; error: string | null }> {
  if (!isUuid(params.businessId) || !isUuid(params.productId)) {
    return { data: null, error: 'Invalid businessId or productId' }
  }
  if (!Number.isFinite(params.qty) || params.qty <= 0) {
    return { data: { success: true, skipped: true }, error: null }
  }

  const { data, error } = await supabase.rpc('fn_costing_record_in', {
    p_business_id: params.businessId,
    p_product_id: params.productId,
    p_variant_id: isUuid(params.variantId) ? params.variantId : null,
    p_qty: params.qty,
    p_unit_cost: Math.max(0, Number(params.unitCost) || 0),
    p_source_type: params.sourceType,
    p_source_id: isUuid(params.sourceId) ? params.sourceId : null,
    p_stock_move_id: isUuid(params.stockMoveId) ? params.stockMoveId : null,
    p_reference: params.reference || null,
    p_received_at: params.receivedAt || new Date().toISOString(),
    p_qty_already_applied: params.qtyAlreadyApplied !== false,
    p_lot_number: params.lotNumber || null,
    p_expiry_date: params.expiryDate || null
  })

  if (error) {
    // Graceful fallback if SQL migration is not yet applied
    if (error.code === 'PGRST202' || error.code === '42883') {
      return { data: { success: true, skipped: true, method: 'AVERAGE' }, error: null }
    }
    console.error('[costingService] fn_costing_record_in error:', error.message)
    return { data: null, error: error.message }
  }

  return { data: data as CostingInResult, error: null }
}

/**
 * Semi-Modular ACID Batch Gateway untuk barang MASUK massal (1 round-trip, anti N+1).
 * Digunakan oleh Bulk Import & Stock Opname selisih lebih (Excess).
 */
export async function recordCostingInBatch(
  supabase: SupabaseClient,
  params: CostingInBatchParams
): Promise<{
  items: CostingInBatchResultItem[]
  byKey: Map<string, CostingInResult>
  error: string | null
}> {
  const byKey = new Map<string, CostingInResult>()
  if (!isUuid(params.businessId) || !Array.isArray(params.items) || params.items.length === 0) {
    return { items: [], byKey, error: null }
  }

  const sanitizedItems = params.items
    .filter(i => isUuid(i.productId) && Number.isFinite(i.qty) && i.qty > 0)
    .map(i => ({
      key: i.key || (isUuid(i.variantId) ? `${i.productId}_${i.variantId}` : i.productId),
      product_id: i.productId,
      variant_id: isUuid(i.variantId) ? i.variantId : null,
      qty: i.qty,
      unit_cost: Math.max(0, Number(i.unitCost) || 0),
      stock_move_id: isUuid(i.stockMoveId) ? i.stockMoveId : null,
      reference: i.reference || null,
      received_at: i.receivedAt || null,
      qty_already_applied: i.qtyAlreadyApplied !== undefined ? i.qtyAlreadyApplied : (params.qtyAlreadyApplied !== false),
      lot_number: i.lotNumber || null,
      expiry_date: i.expiryDate || null
    }))

  if (sanitizedItems.length === 0) {
    return { items: [], byKey, error: null }
  }

  const { data, error } = await supabase.rpc('fn_costing_record_in_batch', {
    payload: {
      business_id: params.businessId,
      source_type: params.sourceType,
      source_id: isUuid(params.sourceId) ? params.sourceId : null,
      reference: params.reference || null,
      received_at: params.receivedAt || new Date().toISOString(),
      qty_already_applied: params.qtyAlreadyApplied !== false,
      items: sanitizedItems
    }
  })

  if (error) {
    if (error.code === 'PGRST202' || error.code === '42883') {
      return { items: [], byKey, error: null }
    }
    console.error('[costingService] fn_costing_record_in_batch error:', error.message)
    return { items: [], byKey, error: error.message }
  }

  const resultItems: CostingInBatchResultItem[] = Array.isArray((data as any)?.items)
    ? (data as any).items
    : []

  for (const row of resultItems) {
    if (row?.key && row?.result) {
      byKey.set(row.key, row.result)
    }
  }

  return { items: resultItems, byKey, error: null }
}

/**
 * Single Gateway untuk 1 item barang KELUAR dari Gudang Utama (bucket = 'main').
 * Untuk multi-item (Order / Opname), WAJIB gunakan `recordCostingOutBatch()`.
 */
export async function recordCostingOut(
  supabase: SupabaseClient,
  params: CostingOutParams
): Promise<{ data: CostingOutResult | null; error: string | null }> {
  if (!isUuid(params.businessId) || !isUuid(params.productId)) {
    return { data: null, error: 'Invalid businessId or productId' }
  }
  if (!Number.isFinite(params.qty) || params.qty <= 0) {
    return {
      data: { success: true, skipped: true, total_cogs: 0, effective_unit_cost: 0, shortage_qty: 0, consumptions: [] },
      error: null
    }
  }

  const { data, error } = await supabase.rpc('fn_costing_record_out', {
    p_business_id: params.businessId,
    p_product_id: params.productId,
    p_variant_id: isUuid(params.variantId) ? params.variantId : null,
    p_qty: params.qty,
    p_source_type: params.sourceType,
    p_source_id: isUuid(params.sourceId) ? params.sourceId : null,
    p_stock_move_id: isUuid(params.stockMoveId) ? params.stockMoveId : null,
    p_reference: params.reference || null,
    p_consumed_at: params.consumedAt || new Date().toISOString(),
    p_preferred_source_id: isUuid(params.preferredSourceId) ? params.preferredSourceId : null
  })

  if (error) {
    if (error.code === 'PGRST202' || error.code === '42883') {
      return {
        data: { success: true, skipped: true, method: 'AVERAGE', total_cogs: 0, effective_unit_cost: 0, shortage_qty: 0, consumptions: [] },
        error: null
      }
    }
    console.error('[costingService] fn_costing_record_out error:', error.message)
    return { data: null, error: error.message }
  }

  return { data: data as CostingOutResult, error: null }
}

/**
 * Semi-Modular ACID Batch Gateway (1 round-trip, canonical lock ordering anti-deadlock).
 * Digunakan oleh POS / Invoice / WooCommerce (`orderLedger.ts`), Stock Opname, dan Bulk Import deficit.
 */
export async function recordCostingOutBatch(
  supabase: SupabaseClient,
  params: CostingOutBatchParams
): Promise<{
  items: CostingOutBatchResultItem[]
  byKey: Map<string, CostingOutResult>
  error: string | null
}> {
  const byKey = new Map<string, CostingOutResult>()
  if (!isUuid(params.businessId) || !Array.isArray(params.items) || params.items.length === 0) {
    return { items: [], byKey, error: null }
  }

  const sanitizedItems = params.items
    .filter(i => isUuid(i.productId) && Number.isFinite(i.qty) && i.qty > 0)
    .map(i => ({
      key: i.key || (isUuid(i.variantId) ? `${i.productId}_${i.variantId}` : i.productId),
      product_id: i.productId,
      variant_id: isUuid(i.variantId) ? i.variantId : null,
      qty: i.qty,
      stock_move_id: isUuid(i.stockMoveId) ? i.stockMoveId : null,
      preferred_source_id: isUuid(i.preferredSourceId) ? i.preferredSourceId : null
    }))

  if (sanitizedItems.length === 0) {
    return { items: [], byKey, error: null }
  }

  const { data, error } = await supabase.rpc('fn_costing_record_out_batch', {
    payload: {
      business_id: params.businessId,
      source_type: params.sourceType,
      source_id: isUuid(params.sourceId) ? params.sourceId : null,
      reference: params.reference || null,
      consumed_at: params.consumedAt || new Date().toISOString(),
      items: sanitizedItems
    }
  })

  if (error) {
    if (error.code === 'PGRST202' || error.code === '42883') {
      return { items: [], byKey, error: null }
    }
    console.error('[costingService] fn_costing_record_out_batch error:', error.message)
    return { items: [], byKey, error: error.message }
  }

  const resultItems: CostingOutBatchResultItem[] = Array.isArray((data as any)?.items)
    ? (data as any).items
    : []

  for (const row of resultItems) {
    if (row?.key && row?.result) {
      byKey.set(row.key, row.result)
    }
  }

  return { items: resultItems, byKey, error: null }
}

/**
 * Mengambil rincian valuasi produk (metode, status lock, HPP terdepan, harga beli terakhir, & active layers).
 */
export async function getProductValuationDetail(
  supabase: SupabaseClient,
  businessId: string,
  productId: string,
  variantId?: string | null
): Promise<{ data: ProductValuationDetail | null; error: string | null }> {
  if (!isUuid(businessId) || !isUuid(productId)) {
    return { data: null, error: 'Invalid businessId or productId' }
  }

  const { data, error } = await supabase.rpc('fn_costing_get_product_valuation', {
    p_business_id: businessId,
    p_product_id: productId,
    p_variant_id: isUuid(variantId) ? variantId : null
  })

  if (error) {
    // Graceful fallback if SQL migration is not yet applied
    if (error.code === 'PGRST202' || error.code === '42883') {
      const locked = await isProductValuationLocked(supabase, businessId, productId)
      const { data: prod } = await supabase
        .from('products')
        .select('cost_price, stock_quantity')
        .eq('id', productId)
        .eq('business_id', businessId)
        .maybeSingle()

      const cost = Number((prod as any)?.cost_price || 0)
      const qty = Number((prod as any)?.stock_quantity || 0)

      return {
        data: {
          product_id: productId,
          variant_id: isUuid(variantId) ? variantId : null,
          valuation_method: 'AVERAGE',
          is_locked: locked,
          total_qty: qty,
          total_valuation: Math.round(qty * cost),
          effective_unit_cost: cost,
          next_cogs_cost: cost,
          last_purchase_cost: cost,
          open_shortage_qty: 0,
          active_layers: []
        },
        error: null
      }
    }
    return { data: null, error: error.message }
  }

  return { data: data as ProductValuationDetail, error: null }
}
