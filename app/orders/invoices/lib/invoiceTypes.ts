import type { BusinessTaxRate } from '@/lib/taxEngine'

export type InvoiceDocStatus = 'pending' | 'processing' | 'shipped' | 'completed' | 'cancelled'
export type InvoicePayStatus = 'unpaid' | 'partial' | 'paid'

export type InvoiceItem = {
  product_id?: string | null
  variant_id?: string | null
  cost_price?: number | null
  name: string
  sku: string
  description?: string
  price: number
  quantity: number
  discount: number
  tax_ids?: string[]
  is_manual_price?: boolean
  applied_wholesale_min_qty?: number | null
  unit?: string | null
  pricing_type?: 'unit' | 'area' | null
  dimensions?: {
    width?: number
    length?: number
    qty_pcs?: number
    area_sqm?: number
    unit?: string
  } | null
}

export type COAAccount = {
  id: string
  code: string
  name: string
  type: string
  sub_type: string | null
}

export type InvoiceCustomOptions = {
  custom_channels: string[]
  custom_couriers: string[]
  custom_utm_sources: string[]
  custom_utm_campaigns: string[]
}

export type InvoiceLookupData = {
  paymentAccounts: COAAccount[]
  customOptions: InvoiceCustomOptions
  businessTaxes: BusinessTaxRate[]
  defaultTaxInclusive: boolean
  isPkp: boolean
}

export type InvoiceRecord = {
  id: string
  order_number: string
  order_date: string
  customer_id?: string | null
  subtotal?: number
  discount_amount?: number
  shipping_cost?: number
  other_fees?: number
  tax_total?: number
  grand_total: number
  status: InvoiceDocStatus
  payment_status?: InvoicePayStatus
  amount_paid?: number
  source_platform?: string
  payment_method: string | null
  payment_method_account_id?: string | null
  items_json?: InvoiceItem[]
  raw_source_data?: Record<string, any> | null
  customers?: {
    id: string
    name: string
    phone?: string | null
    email?: string | null
    tax_id?: string | null
    address_data?: any
    metadata?: any
  } | null
  user_id?: string | null
  creator?: {
    id: string
    full_name: string
    email: string
  } | null
}

export const STANDARD_INVOICE_CHANNELS = [
  'Invoice',
  'WhatsApp',
  'Instagram',
  'Manual',
  'Shopee',
  'Tokopedia',
  'TikTok',
  'WooCommerce'
]

export const STANDARD_INVOICE_COURIERS = [
  'JNE',
  'J&T Express',
  'SiCepat',
  'AnterAja',
  'Pos Indonesia',
  'Tiki',
  'Wahana',
  'SPX',
  'GoSend',
  'GrabExpress',
  'Lalamove',
  'Ambil di Toko'
]

export const PAYMENT_TERMS_OPTIONS = [
  { id: 'due_on_receipt', label: 'Saat Diterima (COD)', days: 0 },
  { id: 'net-7', label: 'Net 7 (7 Hari)', days: 7 },
  { id: 'net-15', label: 'Net 15 (15 Hari)', days: 15 },
  { id: 'net-30', label: 'Net 30 (30 Hari)', days: 30 },
  { id: 'net-60', label: 'Net 60 (60 Hari)', days: 60 },
  { id: 'custom', label: 'Kustom Tanggal', days: 0 }
] as const

export const formatIDR = (value: number): string =>
  new Intl.NumberFormat('id-ID', {
    style: 'currency',
    currency: 'IDR',
    maximumFractionDigits: 0
  }).format(Number(value) || 0)

