export type PurchasePaymentAllocation = {
  id: string
  purchase_id: string
  purchase_number: string
  purchase_date: string | null
  purchase_grand_total: number
  transaction_id: string | null
  reversal_transaction_id: string | null
  amount: number
  write_off_amount: number
  is_advance: boolean
  is_supplier_credit: boolean
  status: 'posted' | 'void'
  voided_at: string | null
  void_reason: string | null
}

export type PurchasePaymentBatchItem = {
  id: string
  record_type: 'batch' | 'single'
  payment_number: string
  supplier_id: string | null
  supplier_name: string
  supplier_phone: string | null
  date: string
  payment_method_account_id: string | null
  account_code: string | null
  account_name: string
  is_supplier_credit: boolean
  total_amount: number
  active_amount: number
  voided_amount: number
  total_write_off: number
  reference_number: string | null
  attachment_url: string | null
  notes: string | null
  status: 'posted' | 'partial_void' | 'void'
  voided_at: string | null
  void_reason: string | null
  created_at: string
  allocations: PurchasePaymentAllocation[]
}

export type PurchasePaymentSummary = {
  paidThisMonth: number
  totalPayable: number
  overdueAmount: number
  overdueCount: number
  totalSupplierCredit: number
}

export type UnpaidBillItem = {
  id: string
  purchase_number: string
  supplier_reference: string | null
  supplier_id: string | null
  supplier_name: string
  supplier_phone: string | null
  date: string
  due_date: string | null
  grand_total: number
  amount_paid: number
  returned_payable_amount: number
  remaining: number
  payment_status: 'unpaid' | 'partial'
  receipt_status: string
  is_overdue: boolean
}

export type UnpaidVendorGroup = {
  supplier_id: string | null
  contact_id: string | null
  supplier_name: string
  supplier_phone: string | null
  bill_count: number
  overdue_count: number
  total_remaining: number
  overdue_amount: number
  nearest_due_date: string | null
  supplier_credit_balance: number
  bills: UnpaidBillItem[]
}

export type PaymentStatusView = 'all' | 'posted' | 'partial_void' | 'void' | 'credit'

export const PAYMENT_STATUS_VIEWS: { key: PaymentStatusView; label: string }[] = [
  { key: 'all', label: 'Semua Pembayaran' },
  { key: 'posted', label: 'Tercatat' },
  { key: 'partial_void', label: 'Sebagian Void' },
  { key: 'void', label: 'Void' },
  { key: 'credit', label: 'Kredit Pemasok' }
]
