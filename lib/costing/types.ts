/**
 * ─── Global Inventory Costing & Valuation Engine — Canonical Types ──────────
 *
 * Single Source of Truth untuk seluruh modul ShapeUp CRM yang berinteraksi
 * dengan metode penilaian persediaan (AVERAGE / FIFO / LIFO), layer biaya,
 * dan kalkulasi HPP.
 */

export type ValuationMethod = 'AVERAGE' | 'FIFO' | 'LIFO'

export interface ValuationMethodOption {
  value: ValuationMethod
  label: string
  shortLabel: string
  description: string
  recommendedFor: string
  psakCompliant: boolean
  isAdvanced?: boolean
  badgeText: string
}

export const VALUATION_METHOD_OPTIONS: ValuationMethodOption[] = [
  {
    value: 'AVERAGE',
    label: 'Rata-Rata Bergerak (Average / WAC)',
    shortLabel: 'Average (WAC)',
    description: 'Harga modal dihitung otomatis dari rata-rata seluruh stok yang tersedia setiap kali ada pembelian baru.',
    recommendedFor: 'Paling praktis & stabil — cocok untuk mayoritas toko retail, grosir, dan UMKM.',
    psakCompliant: true,
    badgeText: 'Direkomendasikan · Sesuai PSAK'
  },
  {
    value: 'FIFO',
    label: 'FIFO (First In, First Out)',
    shortLabel: 'FIFO',
    description: 'Stok yang masuk lebih dulu akan digunakan sebagai HPP lebih dulu. Setiap pembelian tersimpan dalam layer harga terpisah.',
    recommendedFor: 'Cocok untuk F&B, produk kedaluwarsa, atau barang dengan harga beli yang fluktuatif.',
    psakCompliant: true,
    badgeText: 'Sesuai PSAK'
  },
  {
    value: 'LIFO',
    label: 'LIFO (Last In, First Out)',
    shortLabel: 'LIFO',
    description: 'Stok yang masuk terakhir akan digunakan sebagai HPP lebih dulu.',
    recommendedFor: 'Khusus analisa internal / US GAAP. Tidak diakui untuk laporan pajak & PSAK 202 di Indonesia.',
    psakCompliant: false,
    isAdvanced: true,
    badgeText: 'Non-PSAK · Analisa Internal'
  }
]

export const VALUATION_METHOD_MAP: Record<ValuationMethod, ValuationMethodOption> = {
  AVERAGE: VALUATION_METHOD_OPTIONS[0],
  FIFO: VALUATION_METHOD_OPTIONS[1],
  LIFO: VALUATION_METHOD_OPTIONS[2]
}

/**
 * Normalisasi input metode valuasi (termasuk alias umum pada impor Excel/CSV).
 * Mengembalikan null bila nilai tidak dikenali (agar validator impor dapat melaporkan baris gagal).
 */
export function normalizeValuationMethodInput(raw: unknown): ValuationMethod | null {
  if (raw === null || raw === undefined) return null
  const normalized = String(raw).trim().toUpperCase()
  if (!normalized) return null

  if (
    normalized === 'AVERAGE' ||
    normalized === 'AVCO' ||
    normalized === 'WAC' ||
    normalized === 'AVG' ||
    normalized === 'RATA-RATA' ||
    normalized === 'RATA RATA' ||
    normalized === 'WEIGHTED AVERAGE'
  ) {
    return 'AVERAGE'
  }

  if (normalized === 'FIFO' || normalized === 'FIRST IN FIRST OUT' || normalized === 'FIRST-IN FIRST-OUT') {
    return 'FIFO'
  }

  if (normalized === 'LIFO' || normalized === 'LAST IN FIRST OUT' || normalized === 'LAST-IN FIRST-OUT') {
    return 'LIFO'
  }

  return null
}

/**
 * Fallback aman ke 'AVERAGE' untuk pembacaan konfigurasi bisnis/produk.
 */
export function safeValuationMethod(raw: unknown, fallback: ValuationMethod = 'AVERAGE'): ValuationMethod {
  return normalizeValuationMethodInput(raw) ?? fallback
}

export type CostingInSourceType =
  | 'purchase'
  | 'opening'
  | 'import'
  | 'opname'
  | 'sales_return'
  | 'rma_receive'
  | 'purchase_return_void'
  | 'merge'

export type CostingOutSourceType =
  | 'order'
  | 'opname'
  | 'purchase_return'
  | 'purchase_void'
  | 'pos_exchange'
  | 'rma_exchange'
  | 'import'
  | 'merge'

export interface CostingInParams {
  businessId: string
  productId: string
  variantId?: string | null
  qty: number
  unitCost: number
  sourceType: CostingInSourceType
  sourceId?: string | null
  stockMoveId?: string | null
  reference?: string | null
  receivedAt?: string | null
  /** True apabila stock_moves sudah di-insert lebih dulu sehingga trigger stok telah menaikkan stock_quantity */
  qtyAlreadyApplied?: boolean
  lotNumber?: string | null
  expiryDate?: string | null
}

export interface CostingInResult {
  success: boolean
  skipped?: boolean
  idempotent_hit?: boolean
  method?: ValuationMethod
  layer_id?: string | null
  new_cost_price?: number
  effective_unit_cost?: number
  shortage_settled_qty?: number
  shortage_variance?: number
}

export interface CostingInBatchItem {
  key?: string
  productId: string
  variantId?: string | null
  qty: number
  unitCost: number
  stockMoveId?: string | null
  reference?: string | null
  receivedAt?: string | null
  qtyAlreadyApplied?: boolean
  lotNumber?: string | null
  expiryDate?: string | null
}

export interface CostingInBatchParams {
  businessId: string
  sourceType: CostingInSourceType
  sourceId?: string | null
  reference?: string | null
  receivedAt?: string | null
  qtyAlreadyApplied?: boolean
  items: CostingInBatchItem[]
}

export interface CostingInBatchResultItem {
  key: string
  product_id: string
  variant_id: string | null
  qty: number
  result: CostingInResult
}

export interface CostingOutParams {
  businessId: string
  productId: string
  variantId?: string | null
  qty: number
  sourceType: CostingOutSourceType
  sourceId?: string | null
  stockMoveId?: string | null
  reference?: string | null
  consumedAt?: string | null
  /** Opsional (khusus Retur Pembelian): prioritaskan pemotongan layer milik PO asal */
  preferredSourceId?: string | null
}

export interface CostingConsumptionSlice {
  layer_id: string | null
  reference: string | null
  qty: number
  unit_cost: number
  total_cost: number
  is_shortage: boolean
}

export interface CostingOutResult {
  success: boolean
  skipped?: boolean
  idempotent_hit?: boolean
  method?: ValuationMethod
  total_cogs: number
  effective_unit_cost: number
  shortage_qty: number
  consumptions: CostingConsumptionSlice[]
}

export interface CostingOutBatchItem {
  key?: string
  productId: string
  variantId?: string | null
  qty: number
  stockMoveId?: string | null
  preferredSourceId?: string | null
}

export interface CostingOutBatchParams {
  businessId: string
  sourceType: CostingOutSourceType
  sourceId?: string | null
  reference?: string | null
  consumedAt?: string | null
  items: CostingOutBatchItem[]
}

export interface CostingOutBatchResultItem {
  key: string
  product_id: string
  variant_id: string | null
  qty: number
  result: CostingOutResult
}

export interface CostLayerRow {
  id: string
  source_type: string
  source_id: string | null
  reference: string | null
  received_at: string
  qty_initial: number
  qty_remaining: number
  unit_cost: number
  total_value: number
  lot_number: string | null
  expiry_date: string | null
}

export interface ProductValuationDetail {
  product_id: string
  variant_id: string | null
  valuation_method: ValuationMethod
  is_locked: boolean
  total_qty: number
  total_valuation: number
  effective_unit_cost: number
  next_cogs_cost: number
  last_purchase_cost: number
  open_shortage_qty: number
  active_layers: CostLayerRow[]
}
