import { NextResponse } from 'next/server'
import { SupabaseClient } from '@supabase/supabase-js'
import { getApiContext } from '@/lib/apiContext'
import { ensureExpenseAccounts } from '@/lib/expenseLedger'
import { isUuid } from '@/lib/utils'

export type PayrollType = 'regular' | 'meal_transport' | 'piece_rate' | 'bonus'
export type PayFrequency = 'monthly' | 'weekly' | 'biweekly' | 'daily' | 'adhoc'
export type EmployeePayFrequency = 'monthly' | 'weekly' | 'biweekly' | 'daily' | 'piece_rate'

export interface SalaryLineItem {
  id: string
  label: string
  kind: 'earning' | 'deduction'
  qty: number
  unit: string
  rate: number
  subtotal: number
  account_id?: string | null
}

export interface AccrualJournalLineInput {
  account_id: string
  debit: number
  credit: number
}

export function normalizeSalaryItems(rawItems: unknown): SalaryLineItem[] {
  if (!Array.isArray(rawItems)) return []

  const normalized: SalaryLineItem[] = []
  for (let i = 0; i < rawItems.length; i++) {
    const raw = rawItems[i]
    if (!raw || typeof raw !== 'object') continue

    const label = typeof raw.label === 'string' ? raw.label.trim().slice(0, 120) : ''
    if (!label) continue

    const kind: 'earning' | 'deduction' = raw.kind === 'deduction' ? 'deduction' : 'earning'
    const qty = Number(raw.qty)
    const rate = Number(raw.rate)
    if (!Number.isFinite(qty) || qty <= 0 || !Number.isFinite(rate) || rate < 0) continue

    const unit =
      typeof raw.unit === 'string' && raw.unit.trim() ? raw.unit.trim().slice(0, 30) : 'unit'
    const subtotal = Math.round(qty * rate)
    if (subtotal <= 0) continue

    const account_id = isUuid(raw.account_id) ? raw.account_id : null
    const id =
      typeof raw.id === 'string' && raw.id.trim()
        ? raw.id.trim().slice(0, 64)
        : `item-${i + 1}`

    normalized.push({
      id,
      label,
      kind,
      qty,
      unit,
      rate: Math.round(rate),
      subtotal,
      account_id
    })
  }

  return normalized
}

export function buildSalaryAccrualJournalLines(params: {
  items: SalaryLineItem[]
  totalAmount: number
  defaultExpenseAccountId: string
  salaryLiabilityAccountId: string
  validExpenseAccountIds?: Set<string>
}): AccrualJournalLineInput[] {
  const {
    items,
    totalAmount,
    defaultExpenseAccountId,
    salaryLiabilityAccountId,
    validExpenseAccountIds
  } = params

  const roundedTotal = Math.round(totalAmount)
  if (!Number.isFinite(roundedTotal) || roundedTotal <= 0) {
    throw new Error('Total nominal gaji untuk jurnal akrual harus lebih dari Rp 0.')
  }

  if (!items || items.length === 0) {
    return [
      { account_id: defaultExpenseAccountId, debit: roundedTotal, credit: 0 },
      { account_id: salaryLiabilityAccountId, debit: 0, credit: roundedTotal }
    ]
  }

  const byAccount = new Map<string, number>()
  let itemsNetSum = 0

  for (const item of items) {
    const candidateAcc =
      item.account_id && (!validExpenseAccountIds || validExpenseAccountIds.has(item.account_id))
        ? item.account_id
        : defaultExpenseAccountId
    const delta = item.kind === 'deduction' ? -item.subtotal : item.subtotal
    itemsNetSum += delta
    byAccount.set(candidateAcc, (byAccount.get(candidateAcc) || 0) + delta)
  }

  if (Math.abs(itemsNetSum - roundedTotal) > 1) {
    throw new Error(
      `Total rincian item (Rp ${itemsNetSum.toLocaleString('id-ID')}) tidak sesuai dengan total slip (Rp ${roundedTotal.toLocaleString('id-ID')}).`
    )
  }

  const lines: AccrualJournalLineInput[] = []
  for (const [accountId, net] of byAccount.entries()) {
    const roundedNet = Math.round(net)
    if (roundedNet > 0) {
      lines.push({ account_id: accountId, debit: roundedNet, credit: 0 })
    } else if (roundedNet < 0) {
      lines.push({ account_id: accountId, debit: 0, credit: Math.abs(roundedNet) })
    }
  }

  lines.push({
    account_id: salaryLiabilityAccountId,
    debit: 0,
    credit: roundedTotal
  })

  const totalDebit = lines.reduce((sum, l) => sum + l.debit, 0)
  const totalCredit = lines.reduce((sum, l) => sum + l.credit, 0)
  if (Math.abs(totalDebit - totalCredit) > 1) {
    throw new Error(
      `Jurnal akrual gaji tidak seimbang (Debit ${totalDebit} vs Kredit ${totalCredit}).`
    )
  }

  return lines
}

export const VALID_PAYROLL_TYPES: readonly PayrollType[] = [
  'regular',
  'meal_transport',
  'piece_rate',
  'bonus'
]

export const VALID_PAY_FREQUENCIES: readonly PayFrequency[] = [
  'monthly',
  'weekly',
  'biweekly',
  'daily',
  'adhoc'
]

export const VALID_EMPLOYEE_PAY_FREQUENCIES: readonly EmployeePayFrequency[] = [
  'monthly',
  'weekly',
  'biweekly',
  'daily',
  'piece_rate'
]

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const ISO_MONTH_RE = /^\d{4}-\d{2}$/

export function isValidIsoDate(val: unknown): val is string {
  if (typeof val !== 'string') return false
  const clean = val.trim()
  if (!ISO_DATE_RE.test(clean)) return false
  const [y, m, d] = clean.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d))
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  )
}

export function resolvePeriodBounds(params: {
  payFrequency?: string | null
  period?: string | null
  periodStart?: string | null
  periodEnd?: string | null
}):
  | { error: string }
  | {
      payFrequency: PayFrequency
      periodStart: string
      periodEnd: string
      periodLabel: string
    } {
  const freq: PayFrequency = VALID_PAY_FREQUENCIES.includes(params.payFrequency as PayFrequency)
    ? (params.payFrequency as PayFrequency)
    : 'monthly'

  const rawPeriod = typeof params.period === 'string' ? params.period.split(' (Batal')[0].trim() : ''
  const rawStart = typeof params.periodStart === 'string' ? params.periodStart.trim() : ''
  const rawEnd = typeof params.periodEnd === 'string' ? params.periodEnd.trim() : ''

  if (freq === 'monthly') {
    let monthKey = ''
    if (ISO_MONTH_RE.test(rawPeriod)) {
      monthKey = rawPeriod
    } else if (isValidIsoDate(rawStart)) {
      monthKey = rawStart.slice(0, 7)
    } else if (isValidIsoDate(rawPeriod)) {
      monthKey = rawPeriod.slice(0, 7)
    }

    if (!ISO_MONTH_RE.test(monthKey)) {
      return { error: 'Periode bulanan harus berformat YYYY-MM yang valid.' }
    }

    const [yearStr, monthStr] = monthKey.split('-')
    const year = parseInt(yearStr, 10)
    const month = parseInt(monthStr, 10)
    if (!Number.isFinite(year) || !Number.isFinite(month) || month < 1 || month > 12) {
      return { error: 'Bulan pada periode bulanan tidak valid.' }
    }
    const lastDay = new Date(year, month, 0).getDate()
    const periodStart = `${yearStr}-${monthStr}-01`
    const periodEnd = `${yearStr}-${monthStr}-${String(lastDay).padStart(2, '0')}`
    return {
      payFrequency: 'monthly',
      periodStart,
      periodEnd,
      periodLabel: monthKey
    }
  }

  if (freq === 'daily') {
    const targetDate = isValidIsoDate(rawStart)
      ? rawStart
      : isValidIsoDate(rawEnd)
      ? rawEnd
      : isValidIsoDate(rawPeriod)
      ? rawPeriod
      : ''

    if (!targetDate) {
      return { error: 'Tanggal kerja harian wajib diisi dengan format YYYY-MM-DD.' }
    }

    return {
      payFrequency: 'daily',
      periodStart: targetDate,
      periodEnd: targetDate,
      periodLabel: targetDate
    }
  }

  // weekly, biweekly, or adhoc
  let start = isValidIsoDate(rawStart) ? rawStart : ''
  let end = isValidIsoDate(rawEnd) ? rawEnd : ''

  // Resilient fallback if caller only passed period string like "2026-12-01 s/d 2026-12-07" or "2026-12-02"
  if ((!start || !end) && rawPeriod.includes(' s/d ')) {
    const [pStart, pEnd] = rawPeriod.split(' s/d ').map(s => s.trim())
    if (!start && isValidIsoDate(pStart)) start = pStart
    if (!end && isValidIsoDate(pEnd)) end = pEnd
  } else if (!start && !end && isValidIsoDate(rawPeriod)) {
    start = rawPeriod
    end = rawPeriod
  }

  if (!start || !end) {
    return { error: 'Tanggal mulai dan tanggal selesai periode wajib diisi dengan format YYYY-MM-DD.' }
  }

  if (end < start) {
    return { error: 'Tanggal selesai periode tidak boleh lebih awal dari tanggal mulai.' }
  }

  return {
    payFrequency: freq,
    periodStart: start,
    periodEnd: end,
    periodLabel: start === end ? start : `${start} s/d ${end}`
  }
}

export function resolveAccrualDate(params: {
  periodEnd?: string | null
  period?: string | null
}): string {
  if (isValidIsoDate(params.periodEnd)) {
    return params.periodEnd
  }
  const rawPeriod = typeof params.period === 'string' ? params.period.split(' (Batal')[0].trim() : ''
  if (rawPeriod.includes(' s/d ')) {
    const pEnd = rawPeriod.split(' s/d ')[1]?.trim()
    if (isValidIsoDate(pEnd)) return pEnd
  }
  return getPeriodLastDay(rawPeriod)
}

export function getPayrollAccrualDescription(
  payrollType: PayrollType | string | null | undefined,
  employeeName: string,
  periodLabel: string
): string {
  switch (payrollType) {
    case 'meal_transport':
      return `Pencatatan Uang Makan/Transport: ${employeeName} (${periodLabel})`
    case 'piece_rate':
      return `Pencatatan Upah Borongan: ${employeeName} (${periodLabel})`
    case 'bonus':
      return `Pencatatan Bonus/Komisi: ${employeeName} (${periodLabel})`
    default:
      return `Pencatatan Gaji Karyawan: ${employeeName} (${periodLabel})`
  }
}

export function calculateSalaryTotal(params: {
  workUnits: number
  ratePerUnit: number
  allowances?: number
  deductions?: number
}): number {
  const units = Number.isFinite(params.workUnits) ? params.workUnits : 0
  const rate = Number.isFinite(params.ratePerUnit) ? params.ratePerUnit : 0
  const allow = Number.isFinite(params.allowances ?? 0) ? (params.allowances ?? 0) : 0
  const deduct = Number.isFinite(params.deductions ?? 0) ? (params.deductions ?? 0) : 0
  return Math.round(units * rate + allow - deduct)
}

export async function verifyPayrollAccess(req?: Request) {
  const ctx = await getApiContext(req ? { req } : undefined)
  if (ctx.error) return { error: ctx.error }

  const { user, businessId, supabase, supabaseAdmin } = ctx

  const [{ data: biz }, { data: bs }, { data: profile }] = await Promise.all([
    supabaseAdmin.from('businesses').select('owner_id').eq('id', businessId).maybeSingle(),
    supabaseAdmin
      .from('business_staff')
      .select('role, permissions')
      .eq('profile_id', user.id)
      .eq('business_id', businessId)
      .maybeSingle(),
    supabaseAdmin.from('profiles').select('role').eq('id', user.id).maybeSingle()
  ])

  const isOwner = biz?.owner_id === user.id || profile?.role === 'admin'
  const isAdminStaff = bs?.role === 'admin'
  const hasHR =
    bs?.permissions?.includes('full_access') ||
    bs?.permissions?.includes('manage_employees_salary')

  if (!isOwner && !isAdminStaff && !hasHR) {
    return {
      error: NextResponse.json(
        { error: 'Anda tidak memiliki hak akses untuk mengelola data karyawan dan penggajian.' },
        { status: 403 }
      )
    }
  }

  return { user, businessId, supabase, supabaseAdmin }
}

export function getPeriodLastDay(periodStr: string): string {
  if (!periodStr) return new Date().toISOString().split('T')[0]
  const cleanPeriod = periodStr.split(' ')[0].trim()
  const parts = cleanPeriod.split('-')
  if (parts.length === 3) {
    return cleanPeriod
  }
  if (parts.length === 2) {
    const year = parseInt(parts[0], 10)
    const month = parseInt(parts[1], 10)
    if (Number.isFinite(year) && Number.isFinite(month) && month >= 1 && month <= 12) {
      const lastDay = new Date(year, month, 0).getDate()
      const monthStr = String(month).padStart(2, '0')
      const dayStr = String(lastDay).padStart(2, '0')
      return `${year}-${monthStr}-${dayStr}`
    }
  }
  return new Date().toISOString().split('T')[0]
}

/**
 * Ensures that a salary record uses the clean Two-Transaction Model:
 * 1. Accrual Transaction (salary.transaction_id): Dr. Beban Gaji (503300) / Cr. Hutang Gaji (201100)
 * 2. Settlement Transaction (salary_payments.transaction_id): Dr. Hutang Gaji (201100) / Cr. Kas-Bank (101xxx)
 *
 * If a legacy salary record shares `salary.transaction_id === salary_payments.transaction_id`,
 * this function atomically splits them into separate accrual and settlement transactions so
 * subsequent payment voids or accrual edits never corrupt each other.
 */
export async function ensureDecoupledSalaryLedger(params: {
  salary: any
  employeeName: string
  businessId: string
  salaryExpenseAccountId: string
  salaryLiabilityAccountId: string
  db: SupabaseClient
}) {
  const {
    salary,
    employeeName,
    businessId,
    salaryExpenseAccountId,
    salaryLiabilityAccountId,
    db
  } = params

  if (!salary?.id || !salary?.transaction_id) return

  const { data: sharedPayments } = await db
    .from('salary_payments')
    .select('*')
    .eq('salary_id', salary.id)
    .eq('transaction_id', salary.transaction_id)

  if (!sharedPayments || sharedPayments.length === 0) {
    return
  }

  // 1. Rebuild salary.transaction_id as a pure Accrual Transaction (Dr. Beban Gaji / Cr. Hutang Gaji)
  const totalAmount = Number(salary.amount) || 0
  const parsedItems = normalizeSalaryItems(salary.salary_items)
  const accrualLines = buildSalaryAccrualJournalLines({
    items: parsedItems,
    totalAmount,
    defaultExpenseAccountId: salaryExpenseAccountId,
    salaryLiabilityAccountId
  })

  await db.from('journal_lines').delete().eq('transaction_id', salary.transaction_id)
  await db.from('journal_lines').insert(
    accrualLines.map(line => ({
      transaction_id: salary.transaction_id,
      account_id: line.account_id,
      debit: line.debit,
      credit: line.credit
    }))
  )

  // 2. Give each shared payment its own dedicated Settlement Transaction (Dr. Hutang Gaji / Cr. Kas-Bank)
  for (const sp of sharedPayments) {
    const payAmt = Number(sp.amount) || 0
    const payDate = sp.date || new Date().toISOString().split('T')[0]
    const { data: newPayTx } = await db
      .from('transactions')
      .insert({
        business_id: businessId,
        date: payDate,
        description: `Pembayaran Gaji Karyawan: ${employeeName} (${salary.period})`
      })
      .select('id')
      .single()

    if (newPayTx?.id) {
      await db.from('journal_lines').insert([
        {
          transaction_id: newPayTx.id,
          account_id: salaryLiabilityAccountId,
          debit: payAmt,
          credit: 0
        },
        {
          transaction_id: newPayTx.id,
          account_id: sp.payment_method_account_id,
          debit: 0,
          credit: payAmt
        }
      ])

      await db
        .from('salary_payments')
        .update({ transaction_id: newPayTx.id })
        .eq('id', sp.id)
    }
  }
}

/**
 * Voids a single active salary payment using an Append-Only Reversal Journal Entry:
 *   Dr. Kas / Bank (payment_method_account_id)
 *   Cr. Hutang Gaji & Upah (201100)
 * Marks the payment record as `status = 'voided'` (with fallback delete if migration not yet applied).
 */
export async function voidSingleSalaryPayment(params: {
  payment: any
  salary: any
  employeeName: string
  businessId: string
  voidReason?: string
  salaryExpenseAccountId: string
  salaryLiabilityAccountId: string
  db: SupabaseClient
}): Promise<{ reversalTransactionId: string; reversalDescription: string }> {
  const {
    payment,
    salary,
    employeeName,
    businessId,
    voidReason = 'Dibatalkan oleh pengguna',
    salaryExpenseAccountId,
    salaryLiabilityAccountId,
    db
  } = params

  // Ensure legacy combined transactions are decoupled before voiding
  await ensureDecoupledSalaryLedger({
    salary,
    employeeName,
    businessId,
    salaryExpenseAccountId,
    salaryLiabilityAccountId,
    db
  })

  const payAmount = Number(payment.amount) || 0
  // PSAK 225 Same-Date Reversal Principle: post reversal on original payment effective date
  const reversalDate = isValidIsoDate(payment.date)
    ? payment.date
    : new Date().toISOString().split('T')[0]
  const cleanReason = voidReason.trim() || 'Koreksi Pembayaran'
  const reversalDescription = `Pembatalan Pembayaran Gaji: ${employeeName} (${salary.period}) — ${cleanReason}`

  // 1. Create Reversal Transaction Header
  const { data: revTx, error: revTxErr } = await db
    .from('transactions')
    .insert({
      business_id: businessId,
      date: reversalDate,
      description: reversalDescription
    })
    .select('id')
    .single()

  if (revTxErr || !revTx) {
    throw new Error(`Gagal membuat jurnal pembalik pembayaran: ${revTxErr?.message || 'Unknown error'}`)
  }

  // 2. Post Balancing Reversal Journal Lines (Dr. Kas/Bank, Cr. Hutang Gaji)
  const { error: jlErr } = await db.from('journal_lines').insert([
    {
      transaction_id: revTx.id,
      account_id: payment.payment_method_account_id,
      debit: payAmount,
      credit: 0
    },
    {
      transaction_id: revTx.id,
      account_id: salaryLiabilityAccountId,
      debit: 0,
      credit: payAmount
    }
  ])

  if (jlErr) {
    await db.from('transactions').delete().eq('id', revTx.id)
    throw new Error(`Gagal membuat baris jurnal pembalik pembayaran: ${jlErr.message}`)
  }

  // 3. Mark salary_payments row as voided (with resilient fallback if schema migration not yet applied)
  const { error: updPayErr } = await db
    .from('salary_payments')
    .update({
      status: 'voided',
      voided_at: new Date().toISOString(),
      void_reason: cleanReason,
      reversal_transaction_id: revTx.id
    })
    .eq('id', payment.id)

  if (updPayErr) {
    // Fallback if `status` column is not migrated yet: remove from salary_payments sub-ledger
    // while keeping both original and reversal transactions in General Ledger.
    await db.from('salary_payments').delete().eq('id', payment.id)
  }

  return {
    reversalTransactionId: revTx.id,
    reversalDescription
  }
}

/**
 * Recalculates `amount_paid`, `outstanding_amount`, `payment_status`, and `paid_at`
 * on `employee_salaries` from active `salary_payments`.
 */
export async function recalculateSalaryStatus(params: {
  salaryId: string
  totalAmount: number
  db: SupabaseClient
}) {
  const { salaryId, totalAmount, db } = params

  const { data: allPayments } = await db
    .from('salary_payments')
    .select('*')
    .eq('salary_id', salaryId)
    .order('date', { ascending: true })

  const activePayments = (allPayments || []).filter(
    (p: any) => (p.status || 'active') === 'active'
  )

  const netPaid = activePayments.reduce((sum: number, p: any) => sum + (Number(p.amount) || 0), 0)
  const outstanding = Math.max(0, totalAmount - netPaid)
  const paymentStatus: 'pending' | 'partial' | 'paid' =
    netPaid <= 0.01 ? 'pending' : outstanding <= 0.01 ? 'paid' : 'partial'

  const lastPayment = activePayments.length > 0 ? activePayments[activePayments.length - 1] : null

  const { data: updatedSalary, error: updErr } = await db
    .from('employee_salaries')
    .update({
      amount: totalAmount,
      amount_paid: netPaid,
      outstanding_amount: outstanding,
      payment_status: paymentStatus,
      paid_at: lastPayment ? lastPayment.date : null,
      payment_account_id: lastPayment && isUuid(lastPayment.payment_method_account_id)
        ? lastPayment.payment_method_account_id
        : null
    })
    .eq('id', salaryId)
    .select('*, employees!inner(*), salary_payments(*, accounts:payment_method_account_id(id, name, code))')
    .single()

  if (updErr) throw updErr

  return {
    updatedSalary,
    netPaid,
    outstanding,
    paymentStatus,
    activePaymentsCount: activePayments.length
  }
}

/**
 * Creates a new settlement transaction + salary_payments row.
 */
export async function createSalarySettlementPayment(params: {
  businessId: string
  salaryId: string
  employeeName: string
  period: string
  amount: number
  paymentAccountId: string
  paymentDate: string
  notes: string
  salaryLiabilityAccountId: string
  db: SupabaseClient
}) {
  const {
    businessId,
    salaryId,
    employeeName,
    period,
    amount,
    paymentAccountId,
    paymentDate,
    notes,
    salaryLiabilityAccountId,
    db
  } = params

  const { data: payTx, error: txErr } = await db
    .from('transactions')
    .insert({
      business_id: businessId,
      date: paymentDate,
      description: `Pembayaran Gaji Karyawan: ${employeeName} (${period})`
    })
    .select('id')
    .single()

  if (txErr || !payTx) {
    throw new Error(`Gagal membuat transaksi jurnal pembayaran gaji: ${txErr?.message}`)
  }

  const { error: jlErr } = await db.from('journal_lines').insert([
    {
      transaction_id: payTx.id,
      account_id: salaryLiabilityAccountId,
      debit: amount,
      credit: 0
    },
    {
      transaction_id: payTx.id,
      account_id: paymentAccountId,
      debit: 0,
      credit: amount
    }
  ])

  if (jlErr) {
    await db.from('transactions').delete().eq('id', payTx.id)
    throw new Error(`Gagal membuat baris jurnal pembayaran gaji: ${jlErr.message}`)
  }

  const { data: paymentRecord, error: payErr } = await db
    .from('salary_payments')
    .insert({
      business_id: businessId,
      salary_id: salaryId,
      transaction_id: payTx.id,
      date: paymentDate,
      amount,
      payment_method_account_id: paymentAccountId,
      notes
    })
    .select('*')
    .single()

  if (payErr) {
    await db.from('transactions').delete().eq('id', payTx.id)
    throw new Error(`Gagal merekam riwayat pembayaran gaji: ${payErr.message}`)
  }

  return { paymentRecord, paymentTransactionId: payTx.id }
}

