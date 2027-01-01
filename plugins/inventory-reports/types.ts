export type LocationType = 'internal' | 'vendor' | 'customer' | 'inventory_loss'

export interface InventoryLocation {
  id: string
  business_id: string
  name: string
  type: LocationType
  code: string
  is_default: boolean
  created_at: string
}

export type MoveType = 'receipt' | 'delivery' | 'transfer' | 'adjustment'
export type MoveStatus = 'done' | 'pending' | 'cancelled' | 'transferred' | 'in_transit'

export interface StockMove {
  id: string
  business_id: string
  product_id: string
  product_name?: string
  product_sku?: string | null
  reference: string
  origin_location_id: string | null
  origin_location_name?: string
  destination_location_id: string | null
  destination_location_name?: string
  qty: number
  system_stock?: number
  quarantine_stock?: number
  in_transit_stock?: number
  unit_cost: number
  lot_number?: string | null
  status: MoveStatus
  type: MoveType
  source_type?: string | null
  source_id?: string | null
  bucket?: string
  bucket_label?: string
  created_at: string
}

export interface ProductVariantItem {
  id: string
  name: string
  sku: string | null
  price: number
  costPrice: number
  stockQuantity: number
}

export interface StockReportItem {
  productId: string
  productName: string
  sku: string | null
  categoryName: string
  unit: string
  onHandQty: number
  availableQty: number
  reservedQty: number
  unitCost: number
  price?: number
  description?: string | null
  hppType?: string | null
  valuationMethod?: 'AVERAGE' | 'FIFO' | 'LIFO'
  lastPurchaseCost?: number | null
  totalValue: number
  incomingShipments: number
  outgoingItems: number
  quarantineQty?: number
  inTransitQty?: number
  variants?: ProductVariantItem[]
  locationBreakdown: Record<string, { locationName: string; qty: number; reserved: number }>
}

export interface LocationReportSummary {
  locationId: string
  locationName: string
  locationCode: string
  locationType: LocationType
  isDefault: boolean
  totalProductsCount: number
  totalQty: number
  reservedQty: number
  availableQty: number
  totalValue: number
  incomingQty: number
  outgoingQty: number
}

export interface ValuationMethodResult {
  method: 'FIFO' | 'LIFO' | 'AVCO' | 'STANDARD'
  methodName: string
  description: string
  totalValuation: number
  itemBreakdown: Array<{
    productId: string
    productName: string
    sku: string | null
    qtyOnHand: number
    unitCostCalculated: number
    totalValueCalculated: number
    standardCost: number
    varianceVsStandard: number
  }>
}

export interface PivotGroupRow {
  groupKey: string
  groupLabel: string
  subRows?: PivotGroupRow[]
  totalQtyIn: number
  totalQtyOut: number
  netMovement: number
  totalValue: number
  moveCount: number
}

export interface InventoryReportsFilter {
  searchQuery: string
  categoryId: string
  locationId: string
  statusFilter: MoveStatus | 'all'
  lotNumberFilter: string
  dateFrom: string
  dateTo: string
  valuationMethod: 'FIFO' | 'LIFO' | 'AVCO' | 'STANDARD'
}

export interface InventoryReportMetrics {
  totalProducts: number
  totalStockQty: number
  totalValuation: number
  outOfStockCount: number
  lowStockCount: number
  totalOnHand: number
  totalAvailable: number
  totalReserved: number
  totalIncoming: number
  totalOutgoing: number
}

export interface PaginationMeta {
  page: number
  limit: number
  totalItems: number
  totalPages: number
}

export interface QuarantineReturnItem {
  move_id: string
  business_id: string
  product_id: string
  variant_id?: string | null
  variant_name?: string | null
  reference: string
  return_qty: number
  return_date: string
  product_name: string
  product_sku: string | null
  product_unit: string
  cost_price: number
  status: 'pending' | 'received' | 'lost' | 'rtv'
  status_label: string
  resolved_at: string | null
  resolution_reference: string | null
  is_actionable: boolean
}

