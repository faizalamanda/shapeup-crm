export type PayrollType = 'regular' | 'meal_transport' | 'piece_rate' | 'bonus'
export type PayFrequency = 'monthly' | 'weekly' | 'biweekly' | 'daily' | 'adhoc'
export type EmployeePayFrequency = 'monthly' | 'weekly' | 'biweekly' | 'daily' | 'piece_rate'

export type Employee = {
  id: string
  name: string
  position: string | null
  email: string | null
  phone: string | null
  status: 'active' | 'inactive'
  pay_frequency?: EmployeePayFrequency
  base_rate?: number
  default_unit_label?: string
  daily_allowance_rate?: number
  piece_rate_default?: number
}

export type Account = {
  id: string
  code: string
  name: string
  type: string
}

export type SalaryPayment = {
  id: string
  salary_id: string
  transaction_id: string
  reversal_transaction_id?: string | null
  date: string
  amount: number
  payment_method_account_id: string
  notes: string | null
  status?: 'active' | 'voided'
  voided_at?: string | null
  void_reason?: string | null
  accounts: Account | null
}

export type SalaryLineItem = {
  id: string
  label: string
  kind: 'earning' | 'deduction'
  qty: number
  unit: string
  rate: number
  subtotal: number
  account_id?: string | null
}

export type SalaryItemPreset = {
  key: string
  label: string
  kind: 'earning' | 'deduction'
  defaultUnit: string
  icon: string
}

export const SALARY_ITEM_PRESETS: SalaryItemPreset[] = [
  { key: 'gaji_pokok', label: 'Gaji Pokok', kind: 'earning', defaultUnit: 'bulan', icon: '💼' },
  { key: 'uang_makan', label: 'Uang Makan', kind: 'earning', defaultUnit: 'hari', icon: '🍱' },
  { key: 'uang_transport', label: 'Uang Transport', kind: 'earning', defaultUnit: 'hari', icon: '🛵' },
  { key: 'borongan', label: 'Upah Borongan', kind: 'earning', defaultUnit: 'pcs', icon: '📦' },
  { key: 'lembur', label: 'Lembur', kind: 'earning', defaultUnit: 'jam', icon: '⏱️' },
  { key: 'bonus', label: 'Bonus / Komisi', kind: 'earning', defaultUnit: 'paket', icon: '🎁' },
  { key: 'potongan', label: 'Potongan', kind: 'deduction', defaultUnit: 'kali', icon: '➖' }
]

export type SalaryRecord = {
  id: string
  employee_id: string
  amount: number
  period: string
  payroll_type?: PayrollType
  pay_frequency?: PayFrequency
  period_start?: string | null
  period_end?: string | null
  work_units?: number
  unit_label?: string | null
  rate_per_unit?: number
  allowances?: number
  deductions?: number
  notes?: string | null
  slip_title?: string | null
  salary_items?: SalaryLineItem[]
  payment_status: 'paid' | 'pending' | 'partial' | 'cancelled'
  payment_account_id: string | null
  paid_at: string | null
  transaction_id: string | null
  amount_paid: number
  outstanding_amount: number
  employees: Employee
  salary_payments?: SalaryPayment[]
}

export const PAYROLL_TYPE_META: Record<
  PayrollType,
  { label: string; shortLabel: string; icon: string; badgeClass: string; defaultUnit: string }
> = {
  regular: {
    label: 'Gaji / Upah Pokok',
    shortLabel: 'Gaji Pokok',
    icon: '💼',
    badgeClass: 'bg-blue-50 text-blue-700 border-blue-200',
    defaultUnit: 'bulan'
  },
  meal_transport: {
    label: 'Uang Makan / Transport',
    shortLabel: 'Uang Makan',
    icon: '🍱',
    badgeClass: 'bg-amber-50 text-amber-700 border-amber-200',
    defaultUnit: 'hari'
  },
  piece_rate: {
    label: 'Upah Borongan / Target',
    shortLabel: 'Borongan',
    icon: '📦',
    badgeClass: 'bg-purple-50 text-purple-700 border-purple-200',
    defaultUnit: 'pcs'
  },
  bonus: {
    label: 'Bonus / Komisi / THR',
    shortLabel: 'Bonus',
    icon: '🎁',
    badgeClass: 'bg-emerald-50 text-emerald-700 border-emerald-200',
    defaultUnit: 'paket'
  }
}

export const PAY_FREQUENCY_LABELS: Record<PayFrequency | EmployeePayFrequency, string> = {
  monthly: 'Bulanan',
  weekly: 'Mingguan',
  biweekly: '2 Mingguan',
  daily: 'Harian',
  adhoc: 'Insidental',
  piece_rate: 'Borongan'
}

export function getPayrollTypeMeta(type?: string | null) {
  if (type && type in PAYROLL_TYPE_META) {
    return PAYROLL_TYPE_META[type as PayrollType]
  }
  return PAYROLL_TYPE_META.regular
}

export function getPayFrequencyLabel(freq?: string | null): string {
  if (freq && freq in PAY_FREQUENCY_LABELS) {
    return PAY_FREQUENCY_LABELS[freq as keyof typeof PAY_FREQUENCY_LABELS]
  }
  return 'Bulanan'
}

export function getTodayStr(): string {
  const now = new Date()
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  const d = String(now.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

export function getCurrentMonthStr(): string {
  const now = new Date()
  const y = now.getFullYear()
  const m = String(now.getMonth() + 1).padStart(2, '0')
  return `${y}-${m}`
}

export function formatIsoDateLocal(dt: Date): string {
  const y = dt.getFullYear()
  const m = String(dt.getMonth() + 1).padStart(2, '0')
  const d = String(dt.getDate()).padStart(2, '0')
  return `${y}-${m}-${d}`
}

/**
 * Returns Monday..Sunday (or Monday..Saturday/Today) bounds for weekly presets.
 */
export function getWeekBounds(offsetWeeks = 0): { start: string; end: string } {
  const now = new Date()
  const day = now.getDay() // 0 Sun .. 6 Sat
  const diffToMonday = day === 0 ? -6 : 1 - day
  const monday = new Date(now.getFullYear(), now.getMonth(), now.getDate() + diffToMonday + offsetWeeks * 7)
  const sunday = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate() + 6)
  return {
    start: formatIsoDateLocal(monday),
    end: formatIsoDateLocal(sunday)
  }
}

export function formatShortDateID(isoDate?: string | null): string {
  if (!isoDate) return '-'
  const clean = isoDate.split('T')[0]
  const parts = clean.split('-').map(Number)
  if (parts.length !== 3 || parts.some(n => !Number.isFinite(n))) return isoDate
  const dt = new Date(parts[0], parts[1] - 1, parts[2])
  return dt.toLocaleDateString('id-ID', { day: 'numeric', month: 'short', year: 'numeric' })
}

export function formatPeriodDisplay(sal: Pick<SalaryRecord, 'period' | 'pay_frequency' | 'period_start' | 'period_end'>): string {
  const clean = String(sal.period || '').split(' (Batal')[0].trim()
  const isCancelledSuffix = String(sal.period || '').includes('(Batal')
    ? ` (${String(sal.period).split(' (')[1]}`
    : ''

  if (sal.pay_frequency === 'daily' || (sal.period_start && sal.period_start === sal.period_end)) {
    return `${formatShortDateID(sal.period_start || clean)}${isCancelledSuffix}`
  }

  if (sal.period_start && sal.period_end && sal.pay_frequency !== 'monthly') {
    return `${formatShortDateID(sal.period_start)} – ${formatShortDateID(sal.period_end)}${isCancelledSuffix}`
  }

  return sal.period
}

export function doesSalaryMatchMonth(
  sal: Pick<SalaryRecord, 'period' | 'period_start' | 'period_end'>,
  monthStr: string
): boolean {
  if (sal.period_end && sal.period_end.startsWith(monthStr)) return true
  if (sal.period_start && sal.period_start.startsWith(monthStr)) return true
  const clean = String(sal.period || '').split(' (Batal')[0].trim()
  return clean.startsWith(monthStr)
}

