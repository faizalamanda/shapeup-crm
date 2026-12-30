import type { TaxMode } from '@/lib/taxEngine'

export type Supplier = { id: string; name: string }

export type Account = { id: string; code: string; name: string; type: string }

export type PurchaseItem = {
  product_id?: string
  variant_id?: string | null
  name: string
  quantity: number
  price: number
  discount?: number
  tax_ids?: string[]
  is_physical: boolean
}

export type DocumentStatus = 'draft' | 'ordered' | 'void'
export type ReceiptStatus = 'none' | 'partial' | 'full'

export type PurchaseItemRow = {
  id: string
  product_id: string | null
  variant_id: string | null
  description: string
  quantity: number
  unit_price: number
  qty_received: number
  qty_returned?: number
  is_physical: boolean
  sort_order?: number | null
}

export type PurchaseReturnItem = {
  id: string
  purchase_item_id: string
  product_id: string | null
  variant_id: string | null
  description: string
  is_physical: boolean
  quantity: number
  unit_cost: number
  tax_amount: number
  line_total: number
}

export type PurchaseReturn = {
  id: string
  purchase_id: string
  return_number: string
  tax_return_number?: string | null
  return_date: string
  status: 'posted' | 'void'
  settlement_method: 'reduce_payable' | 'cash_refund' | 'supplier_credit'
  include_tax: boolean
  subtotal: number
  tax_amount: number
  total: number
  payable_reduced_amount: number
  cash_refund_amount: number
  supplier_credit_amount: number
  reason?: string | null
  notes?: string | null
  voided_at?: string | null
  void_reason?: string | null
  purchase_return_items?: PurchaseReturnItem[]
}

export type Purchase = {
  id: string
  business_id: string
  transaction_id: string | null
  supplier_id: string | null
  purchase_number: string
  supplier_reference?: string | null
  payment_terms?: string | null
  notes?: string | null
  date: string
  due_date: string | null
  subtotal: number
  discount_amount: number
  other_fees: number
  grand_total: number
  amount_paid: number
  returned_payable_amount?: number
  returned_total_amount?: number
  /** Single Source of Truth balance from GL COA 201000 (v_purchase_ledger_balances) */
  gl_payable_balance?: number
  document_status?: DocumentStatus
  receipt_status?: ReceiptStatus
  payment_status: 'unpaid' | 'partial' | 'paid'
  items_json: PurchaseItem[]
  purchase_items?: PurchaseItemRow[]
  purchase_returns?: PurchaseReturn[]
  attachment_url: string | null
  tax_mode?: TaxMode | null
  tax_creditable?: boolean | null
  tax_total?: number | null
  tax_lines?: Record<string, unknown>[] | null
  created_at: string
  suppliers?: { id: string; name: string; phone?: string | null; email?: string | null; address?: string | null } | null
}

/** List views (Zoho-style "View" dropdown). */
export type PurchaseView = 'all' | 'draft' | 'ordered' | 'awaiting_goods' | 'unpaid' | 'overdue' | 'completed' | 'returned' | 'void'

export const PURCHASE_VIEWS: { key: PurchaseView; label: string }[] = [
  { key: 'all', label: 'Semua Pembelian' },
  { key: 'draft', label: 'Draft' },
  { key: 'ordered', label: 'Dipesan' },
  { key: 'awaiting_goods', label: 'Menunggu Barang' },
  { key: 'unpaid', label: 'Belum Dibayar' },
  { key: 'overdue', label: 'Jatuh Tempo' },
  { key: 'completed', label: 'Selesai' },
  { key: 'returned', label: 'Ada Retur' },
  { key: 'void', label: 'Void' }
]

export type PurchaseSummary = {
  totalPayable: number
  overdueAmount: number
  overdueCount: number
  dueSoonAmount: number
  dueSoonCount: number
  paidThisMonth: number
}

export type PaymentTerm = 'custom' | 'cod' | 'net7' | 'net14' | 'net30' | 'net60'

export const PAYMENT_TERMS: { key: PaymentTerm; label: string; days: number | null }[] = [
  { key: 'cod', label: 'Tunai / COD', days: 0 },
  { key: 'net7', label: 'Net 7 hari', days: 7 },
  { key: 'net14', label: 'Net 14 hari', days: 14 },
  { key: 'net30', label: 'Net 30 hari', days: 30 },
  { key: 'net60', label: 'Net 60 hari', days: 60 },
  { key: 'custom', label: 'Tanggal kustom', days: null }
]

export const formatIDR = (val: number) =>
  new Intl.NumberFormat('id-ID', { style: 'currency', currency: 'IDR', minimumFractionDigits: 0, maximumFractionDigits: 0 }).format(
    Math.round(Number(val) || 0)
  )

/** Recognized payable balance: GL 201000 Single Source of Truth with safe fallback. */
export function getPurchaseBalance(
  p: Pick<Purchase, 'gl_payable_balance' | 'document_status' | 'grand_total' | 'amount_paid' | 'returned_payable_amount'>
): number {
  if (p.document_status === 'draft' || p.document_status === 'void') return 0
  if (typeof p.gl_payable_balance === 'number' && Number.isFinite(p.gl_payable_balance)) {
    return Math.max(0, p.gl_payable_balance)
  }
  return Math.max(0, p.grand_total - p.amount_paid - Number(p.returned_payable_amount || 0))
}

/** Adds days to a YYYY-MM-DD string using pure calendar math (no timezone shift). */
export function addDaysToDateString(date: string, days: number): string {
  const [y, m, d] = date.split('-').map(Number)
  if (!y || !m || !d) return ''
  const dt = new Date(Date.UTC(y, m - 1, d + days))
  return dt.toISOString().slice(0, 10)
}

/** Difference in whole days between two YYYY-MM-DD strings (a - b). */
export function diffDays(a: string, b: string): number {
  const toUtc = (s: string) => {
    const [y, m, d] = s.split('-').map(Number)
    return Date.UTC(y, (m || 1) - 1, d || 1)
  }
  return Math.round((toUtc(a) - toUtc(b)) / 86400000)
}

export type DerivedStatus = {
  label: string
  tone: 'gray' | 'blue' | 'purple' | 'amber' | 'red' | 'green'
  overdueDays: number
}

export type PurchaseReturnStatus = {
  level: 'none' | 'partial' | 'full'
  label: string
  returnedTotal: number
  returnedPayable: number
}

/**
 * Safely derives return status for both legacy rows (where returned_* may be null/undefined)
 * and new rows with active posted returns. Excludes draft/void documents.
 */
export function getPurchaseReturnStatus(
  p: Pick<Purchase, 'document_status' | 'grand_total' | 'other_fees' | 'returned_total_amount' | 'returned_payable_amount'>
): PurchaseReturnStatus {
  const doc = p.document_status || 'ordered'
  if (doc === 'draft' || doc === 'void') {
    return { level: 'none', label: '', returnedTotal: 0, returnedPayable: 0 }
  }
  const returnedPayable = Math.max(0, Number(p.returned_payable_amount || 0))
  const returnedTotal = Math.max(returnedPayable, Number(p.returned_total_amount || 0))
  if (returnedTotal <= 0.01) {
    return { level: 'none', label: '', returnedTotal: 0, returnedPayable: 0 }
  }
  const grandTotal = Math.max(0, Number(p.grand_total || 0))
  const otherFees = Math.max(0, Number(p.other_fees || 0))
  // Other fees (e.g. shipping) are not part of item returns; compare against returnable goods+tax base
  const returnableBase = Math.max(0, grandTotal - otherFees)
  const isFull = returnableBase > 0 ? returnedTotal >= returnableBase - 1 : returnedTotal >= grandTotal - 1
  return {
    level: isFull ? 'full' : 'partial',
    label: isFull ? 'Diretur Penuh' : 'Diretur Sebagian',
    returnedTotal,
    returnedPayable
  }
}

/**
 * Combined display status derived from document_status + receipt_status + payment_status + due_date.
 */
export function derivePurchaseStatus(
  p: Pick<Purchase, 'document_status' | 'receipt_status' | 'payment_status' | 'due_date'>,
  today: string
): DerivedStatus {
  const doc = p.document_status || 'ordered'
  const rec = p.receipt_status || 'full'
  if (doc === 'draft') return { label: 'Draft', tone: 'gray', overdueDays: 0 }
  if (doc === 'void') return { label: 'Void', tone: 'gray', overdueDays: 0 }
  if (rec === 'full' && p.payment_status === 'paid') return { label: 'Selesai', tone: 'green', overdueDays: 0 }
  if (p.due_date && p.due_date < today && p.payment_status !== 'paid') {
    const days = diffDays(today, p.due_date)
    return { label: `Jatuh Tempo ${days} hari`, tone: 'red', overdueDays: days }
  }
  if (rec === 'none') return { label: 'Dipesan', tone: 'blue', overdueDays: 0 }
  if (rec === 'partial') return { label: 'Diterima Sebagian', tone: 'purple', overdueDays: 0 }
  return { label: p.payment_status === 'partial' ? 'Dibayar Sebagian' : 'Belum Dibayar', tone: 'amber', overdueDays: 0 }
}

export const TONE_CLASSES: Record<DerivedStatus['tone'], string> = {
  gray: 'text-gray-700 bg-gray-100 border-gray-200',
  blue: 'text-blue-700 bg-blue-50 border-blue-100',
  purple: 'text-purple-700 bg-purple-50 border-purple-100',
  amber: 'text-amber-700 bg-amber-50 border-amber-100',
  red: 'text-red-700 bg-red-50 border-red-100',
  green: 'text-emerald-700 bg-emerald-50 border-emerald-100'
}

export const DUPLICATE_PURCHASE_KEY = 'duplicatePurchaseData'

