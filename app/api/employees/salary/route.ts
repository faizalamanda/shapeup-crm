import { NextResponse } from 'next/server'
import { ensureExpenseAccounts } from '@/lib/expenseLedger'
import { isUuid } from '@/lib/utils'
import {
  verifyPayrollAccess,
  ensureDecoupledSalaryLedger,
  voidSingleSalaryPayment,
  recalculateSalaryStatus,
  createSalarySettlementPayment,
  resolvePeriodBounds,
  resolveAccrualDate,
  getPayrollAccrualDescription,
  calculateSalaryTotal,
  normalizeSalaryItems,
  buildSalaryAccrualJournalLines,
  isValidIsoDate,
  VALID_PAYROLL_TYPES,
  VALID_PAY_FREQUENCIES,
  type PayrollType,
  type PayFrequency,
  type SalaryLineItem
} from '@/lib/payrollLedger'

type NormalizedUpfrontPayment = {
  amount: number
  accountId: string
  date: string
  notes: string
}

function normalizeUpfrontPayments(params: {
  rawPayments?: unknown
  paymentStatus?: string | null
  amountPaid?: unknown
  paymentAccountId?: string | null
  paymentDate?: unknown
  totalAmount: number
}): { error?: string; payments: NormalizedUpfrontPayment[]; totalPaid: number } {
  const {
    rawPayments,
    paymentStatus,
    amountPaid,
    paymentAccountId,
    paymentDate,
    totalAmount
  } = params

  if (Array.isArray(rawPayments)) {
    const result: NormalizedUpfrontPayment[] = []
    let sum = 0
    for (let i = 0; i < rawPayments.length; i++) {
      const p = rawPayments[i]
      if (!p || typeof p !== 'object') continue
      const amt = Math.round(Number(p.amount))
      if (!Number.isFinite(amt) || amt <= 0) {
        return { error: `Nominal pembayaran tahap ${i + 1} harus lebih dari Rp 0.`, payments: [], totalPaid: 0 }
      }
      const accId = isUuid(p.payment_method_account_id) ? p.payment_method_account_id : null
      if (!accId) {
        return { error: `Rekening Kas/Bank tahap ${i + 1} wajib dipilih.`, payments: [], totalPaid: 0 }
      }
      const pDate = isValidIsoDate(p.date) ? p.date.trim() : new Date().toISOString().split('T')[0]
      const pNotes =
        typeof p.notes === 'string' && p.notes.trim()
          ? p.notes.trim().slice(0, 200)
          : rawPayments.length > 1
          ? `Pembayaran Tahap ${i + 1}`
          : 'Pelunasan Gaji Saat Pencatatan'
      result.push({ amount: amt, accountId: accId, date: pDate, notes: pNotes })
      sum += amt
    }

    if (sum > totalAmount + 0.01) {
      return {
        error: `Total pembayaran (${sum.toLocaleString('id-ID')}) melebihi total slip (${totalAmount.toLocaleString('id-ID')}).`,
        payments: [],
        totalPaid: 0
      }
    }

    return { payments: result, totalPaid: sum }
  }

  // Legacy single-payment fallback
  const status = paymentStatus || 'pending'
  const numAmountPaid =
    status === 'paid'
      ? totalAmount
      : status === 'pending'
      ? 0
      : Math.round(Number(amountPaid || 0))

  if (!Number.isFinite(numAmountPaid) || numAmountPaid < 0 || numAmountPaid > totalAmount + 0.01) {
    return { error: 'Jumlah nominal terbayar tidak valid.', payments: [], totalPaid: 0 }
  }

  if (numAmountPaid <= 0) {
    return { payments: [], totalPaid: 0 }
  }

  if (!paymentAccountId) {
    return {
      error: 'Akun pembayaran (Kas/Bank) wajib dipilih untuk status Lunas atau Sebagian.',
      payments: [],
      totalPaid: 0
    }
  }

  const pDate = isValidIsoDate(paymentDate)
    ? String(paymentDate).trim()
    : new Date().toISOString().split('T')[0]

  return {
    payments: [
      {
        amount: numAmountPaid,
        accountId: paymentAccountId,
        date: pDate,
        notes:
          status === 'paid'
            ? 'Pelunasan Gaji Saat Pencatatan'
            : 'Pembayaran Sebagian Saat Pencatatan'
      }
    ],
    totalPaid: numAmountPaid
  }
}

async function resolveValidExpenseAccounts(
  businessId: string,
  items: SalaryLineItem[],
  supabaseAdmin: any
): Promise<Set<string> | undefined> {
  const hasCustomAcc = items.some(it => Boolean(it.account_id))
  if (!hasCustomAcc) return undefined

  const { data: expAccs } = await supabaseAdmin
    .from('accounts')
    .select('id')
    .eq('business_id', businessId)
    .eq('type', 'EXPENSE')

  return new Set((expAccs || []).map((a: any) => a.id))
}

function getDefaultUnitLabel(payrollType: PayrollType, payFrequency: PayFrequency): string {
  if (payrollType === 'piece_rate') return 'pcs'
  if (payrollType === 'meal_transport') return 'hari'
  if (payrollType === 'bonus') return 'paket'
  switch (payFrequency) {
    case 'daily':
      return 'hari'
    case 'weekly':
    case 'biweekly':
      return 'minggu'
    case 'adhoc':
      return 'kali'
    default:
      return 'bulan'
  }
}

export async function GET(req: Request) {
  const access = await verifyPayrollAccess(req)
  if (access.error) return access.error

  const { businessId, supabaseAdmin } = access

  try {
    const { data: salaries, error: fetchErr } = await supabaseAdmin
      .from('employee_salaries')
      .select('*, employees!inner(*), salary_payments(*, accounts:payment_method_account_id(id, name, code))')
      .eq('employees.business_id', businessId)
      .order('period_end', { ascending: false, nullsFirst: false })
      .order('period', { ascending: false })
      .order('created_at', { ascending: false })

    if (fetchErr) throw fetchErr

    return NextResponse.json(salaries || [])
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 })
  }
}

export async function POST(req: Request) {
  const access = await verifyPayrollAccess(req)
  if (access.error) return access.error

  const { businessId, supabaseAdmin } = access

  let body: any
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'Payload JSON tidak valid atau kosong.' }, { status: 400 })
  }

  const {
    employee_id,
    amount,
    period,
    payroll_type,
    pay_frequency,
    period_start,
    period_end,
    work_units,
    unit_label,
    rate_per_unit,
    allowances,
    deductions,
    notes,
    slip_title,
    salary_items,
    payments,
    payment_status,
    payment_account_id,
    amount_paid,
    payment_date
  } = body

  const cleanEmployeeId = isUuid(employee_id) ? employee_id : null
  const cleanPaymentAccountId = isUuid(payment_account_id) ? payment_account_id : null
  const cleanSlipTitle =
    typeof slip_title === 'string' && slip_title.trim() ? slip_title.trim().slice(0, 120) : null
  const normalizedItems = normalizeSalaryItems(salary_items)

  const cleanPayrollType: PayrollType = VALID_PAYROLL_TYPES.includes(payroll_type as PayrollType)
    ? (payroll_type as PayrollType)
    : 'regular'

  const cleanPayFrequency: PayFrequency = VALID_PAY_FREQUENCIES.includes(pay_frequency as PayFrequency)
    ? (pay_frequency as PayFrequency)
    : cleanPayrollType === 'piece_rate' || cleanPayrollType === 'bonus'
    ? 'adhoc'
    : 'monthly'

  if (!cleanEmployeeId) {
    return NextResponse.json(
      { error: 'Karyawan penerima wajib dipilih.' },
      { status: 400 }
    )
  }

  const bounds = resolvePeriodBounds({
    payFrequency: cleanPayFrequency,
    period,
    periodStart: period_start,
    periodEnd: period_end
  })

  if ('error' in bounds) {
    return NextResponse.json({ error: bounds.error }, { status: 400 })
  }

  let numWorkUnits = work_units !== undefined && work_units !== null && work_units !== '' ? Number(work_units) : 1
  let numAllowances = allowances !== undefined && allowances !== null && allowances !== '' ? Number(allowances) : 0
  let numDeductions = deductions !== undefined && deductions !== null && deductions !== '' ? Number(deductions) : 0
  let rawRate = rate_per_unit !== undefined && rate_per_unit !== null && rate_per_unit !== '' ? Number(rate_per_unit) : 0

  if (normalizedItems.length > 0) {
    const earningsSum = normalizedItems
      .filter(it => it.kind === 'earning')
      .reduce((sum, it) => sum + it.subtotal, 0)
    const deductionsSum = normalizedItems
      .filter(it => it.kind === 'deduction')
      .reduce((sum, it) => sum + it.subtotal, 0)
    const earningsList = normalizedItems.filter(it => it.kind === 'earning')

    numWorkUnits = earningsList.length === 1 ? earningsList[0].qty : 1
    rawRate = earningsList.length === 1 ? earningsList[0].rate : earningsSum
    numAllowances =
      earningsList.length > 1
        ? earningsList.slice(1).reduce((sum, it) => sum + it.subtotal, 0)
        : 0
    numDeductions = deductionsSum
  }

  if (
    !Number.isFinite(numWorkUnits) ||
    numWorkUnits <= 0 ||
    !Number.isFinite(numAllowances) ||
    numAllowances < 0 ||
    !Number.isFinite(numDeductions) ||
    numDeductions < 0 ||
    !Number.isFinite(rawRate) ||
    rawRate < 0
  ) {
    return NextResponse.json(
      { error: 'Unit kerja (> 0), tarif, tambahan, dan potongan harus bernilai angka yang valid.' },
      { status: 400 }
    )
  }

  const explicitAmount = amount !== undefined && amount !== null && amount !== '' ? Number(amount) : NaN
  const computedAmount =
    normalizedItems.length > 0
      ? normalizedItems.reduce(
          (sum, it) => sum + (it.kind === 'deduction' ? -it.subtotal : it.subtotal),
          0
        )
      : calculateSalaryTotal({
          workUnits: numWorkUnits,
          ratePerUnit: rawRate,
          allowances: numAllowances,
          deductions: numDeductions
        })

  const numAmount =
    normalizedItems.length > 0
      ? Math.round(computedAmount)
      : Number.isFinite(explicitAmount) && explicitAmount > 0
      ? Math.round(explicitAmount)
      : computedAmount

  const effectiveRatePerUnit =
    rawRate > 0 ? Math.round(rawRate) : Math.max(0, Math.round((numAmount - numAllowances + numDeductions) / numWorkUnits))

  if (!Number.isFinite(numAmount) || numAmount <= 0) {
    return NextResponse.json(
      { error: 'Nominal gaji bersih harus valid dan lebih dari Rp 0.' },
      { status: 400 }
    )
  }

  const firstEarning = normalizedItems.find(it => it.kind === 'earning')
  const cleanUnitLabel =
    typeof unit_label === 'string' && unit_label.trim()
      ? unit_label.trim().slice(0, 30)
      : firstEarning?.unit || getDefaultUnitLabel(cleanPayrollType, bounds.payFrequency)

  const cleanNotes = typeof notes === 'string' && notes.trim() ? notes.trim().slice(0, 500) : null

  try {
    // 1. Verify employee belongs to this business
    const { data: employee, error: empErr } = await supabaseAdmin
      .from('employees')
      .select('id, name')
      .eq('id', cleanEmployeeId)
      .eq('business_id', businessId)
      .single()

    if (empErr || !employee) {
      return NextResponse.json(
        { error: 'Karyawan tidak ditemukan di unit bisnis ini.' },
        { status: 404 }
      )
    }

    // 2. Smart Duplicate Check:
    //    Only block duplicate active slips for routine types ('regular' | 'meal_transport')
    //    with the same slip_title key on the exact same period bounds.
    if (cleanPayrollType === 'regular' || cleanPayrollType === 'meal_transport') {
      const { data: existingInPeriod } = await supabaseAdmin
        .from('employee_salaries')
        .select('id, payment_status, period, slip_title')
        .eq('business_id', businessId)
        .eq('employee_id', cleanEmployeeId)
        .eq('payroll_type', cleanPayrollType)
        .eq('pay_frequency', bounds.payFrequency)
        .eq('period_start', bounds.periodStart)
        .eq('period_end', bounds.periodEnd)

      const targetTitleKey = (cleanSlipTitle || cleanPayrollType).toLowerCase()
      const activeExisting = (existingInPeriod || []).find(
        (r: any) =>
          r.payment_status !== 'cancelled' &&
          (String(r.slip_title || '').trim() || cleanPayrollType).toLowerCase() === targetTitleKey
      )
      if (activeExisting) {
        const typeDesc = cleanSlipTitle || (cleanPayrollType === 'meal_transport' ? 'uang makan/transport' : 'gaji')
        return NextResponse.json(
          {
            error: `Slip "${typeDesc}" untuk ${employee.name} pada periode ${bounds.periodLabel} sudah terdaftar. Silakan gunakan tombol Edit/Bayar atau gunakan judul slip yang berbeda.`
          },
          { status: 400 }
        )
      }
    }

    // Resilient fallback if database still has legacy unconditional UNIQUE(employee_id, period)
    const { data: legacyCancelled } = await supabaseAdmin
      .from('employee_salaries')
      .select('id, payment_status')
      .eq('business_id', businessId)
      .eq('employee_id', cleanEmployeeId)
      .eq('period', bounds.periodLabel)
      .eq('payment_status', 'cancelled')

    for (const canc of legacyCancelled || []) {
      const shortCode = String(canc.id).slice(0, 4).toUpperCase()
      await supabaseAdmin
        .from('employee_salaries')
        .update({ period: `${bounds.periodLabel} (Batal #${shortCode})` })
        .eq('id', canc.id)
    }

    const upfront = normalizeUpfrontPayments({
      rawPayments: payments,
      paymentStatus: payment_status,
      amountPaid: amount_paid,
      paymentAccountId: cleanPaymentAccountId,
      paymentDate: payment_date,
      totalAmount: numAmount
    })

    if (upfront.error) {
      return NextResponse.json({ error: upfront.error }, { status: 400 })
    }

    const numAmountPaid = upfront.totalPaid
    const numOutstanding = Math.max(0, numAmount - numAmountPaid)
    const derivedStatus: 'paid' | 'partial' | 'pending' =
      numAmountPaid <= 0.01 ? 'pending' : numOutstanding <= 0.01 ? 'paid' : 'partial'
    const lastStagePayment =
      upfront.payments.length > 0 ? upfront.payments[upfront.payments.length - 1] : null

    // 3. Ensure Double-Entry Accounts exist & validate optional custom expense COAs
    const accountMap = await ensureExpenseAccounts(businessId, supabaseAdmin)
    const salaryExpenseAccountId = accountMap['503300'] // Beban Gaji & Upah
    const salaryLiabilityAccountId = accountMap['201100'] // Hutang Gaji & Upah

    if (!salaryExpenseAccountId || !salaryLiabilityAccountId) {
      return NextResponse.json(
        { error: 'Akun Beban Gaji (503300) atau Hutang Gaji (201100) belum tersedia.' },
        { status: 400 }
      )
    }

    const validExpenseAccountIds = await resolveValidExpenseAccounts(
      businessId,
      normalizedItems,
      supabaseAdmin
    )

    const accrualLines = buildSalaryAccrualJournalLines({
      items: normalizedItems,
      totalAmount: numAmount,
      defaultExpenseAccountId: salaryExpenseAccountId,
      salaryLiabilityAccountId,
      validExpenseAccountIds
    })

    // 4. PHASE 1 (ACCRUAL): Create pure Accrual Journal Transaction on period_end date
    const accrualDate = resolveAccrualDate({
      periodEnd: bounds.periodEnd,
      period: bounds.periodLabel
    })
    const baseDesc = getPayrollAccrualDescription(
      cleanPayrollType,
      employee.name,
      bounds.periodLabel
    )
    const accrualDescription = cleanSlipTitle ? `${baseDesc} — ${cleanSlipTitle}` : baseDesc

    const { data: accrualTx, error: txErr } = await supabaseAdmin
      .from('transactions')
      .insert({
        business_id: businessId,
        date: accrualDate,
        description: accrualDescription
      })
      .select('id')
      .single()

    if (txErr || !accrualTx) {
      return NextResponse.json(
        { error: `Gagal membuat transaksi jurnal akrual gaji: ${txErr?.message}` },
        { status: 500 }
      )
    }

    const { error: jlErr } = await supabaseAdmin.from('journal_lines').insert(
      accrualLines.map(line => ({
        transaction_id: accrualTx.id,
        account_id: line.account_id,
        debit: line.debit,
        credit: line.credit
      }))
    )

    if (jlErr) {
      await supabaseAdmin.from('transactions').delete().eq('id', accrualTx.id)
      return NextResponse.json(
        { error: `Gagal membuat baris jurnal akrual gaji: ${jlErr.message}` },
        { status: 500 }
      )
    }

    // 5. Insert employee_salaries record
    const { data: salaryRecord, error: insErr } = await supabaseAdmin
      .from('employee_salaries')
      .insert({
        business_id: businessId,
        employee_id: cleanEmployeeId,
        amount: numAmount,
        period: bounds.periodLabel,
        payroll_type: cleanPayrollType,
        pay_frequency: bounds.payFrequency,
        period_start: bounds.periodStart,
        period_end: bounds.periodEnd,
        work_units: numWorkUnits,
        unit_label: cleanUnitLabel,
        rate_per_unit: effectiveRatePerUnit,
        allowances: Math.round(numAllowances),
        deductions: Math.round(numDeductions),
        notes: cleanNotes,
        slip_title: cleanSlipTitle,
        salary_items: normalizedItems,
        payment_status: derivedStatus,
        payment_account_id: lastStagePayment ? lastStagePayment.accountId : null,
        paid_at: lastStagePayment ? lastStagePayment.date : null,
        transaction_id: accrualTx.id,
        amount_paid: numAmountPaid,
        outstanding_amount: numOutstanding
      })
      .select('*')
      .single()

    if (insErr || !salaryRecord) {
      await supabaseAdmin.from('transactions').delete().eq('id', accrualTx.id)
      throw insErr
    }

    // 6. PHASE 2 (SETTLEMENT): Create 1 or 2 Settlement Transactions & salary_payments rows
    for (const stage of upfront.payments) {
      await createSalarySettlementPayment({
        businessId,
        salaryId: salaryRecord.id,
        employeeName: employee.name,
        period: bounds.periodLabel,
        amount: stage.amount,
        paymentAccountId: stage.accountId,
        paymentDate: stage.date,
        notes: stage.notes,
        salaryLiabilityAccountId,
        db: supabaseAdmin
      })
    }

    const { data: hydratedRecord } = await supabaseAdmin
      .from('employee_salaries')
      .select('*, employees!inner(*), salary_payments(*, accounts:payment_method_account_id(id, name, code))')
      .eq('id', salaryRecord.id)
      .single()

    return NextResponse.json({
      ...(hydratedRecord || salaryRecord),
      auditSummary: {
        action: 'created',
        accrualDate,
        accrualAmount: numAmount,
        paidAmount: numAmountPaid,
        outstandingAmount: numOutstanding,
        paymentsCount: upfront.payments.length
      }
    })
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 })
  }
}

export async function PUT(req: Request) {
  const access = await verifyPayrollAccess(req)
  if (access.error) return access.error

  const { businessId, supabaseAdmin } = access
  const url = new URL(req.url)
  const id = url.searchParams.get('id')

  if (!isUuid(id)) {
    return NextResponse.json({ error: 'ID catatan gaji tidak valid.' }, { status: 400 })
  }

  let body: any
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'Payload JSON tidak valid atau kosong.' }, { status: 400 })
  }

  const {
    employee_id,
    amount,
    period,
    payroll_type,
    pay_frequency,
    period_start,
    period_end,
    work_units,
    unit_label,
    rate_per_unit,
    allowances,
    deductions,
    notes,
    slip_title,
    salary_items,
    payments,
    payment_status,
    payment_account_id,
    amount_paid,
    payment_date,
    cancel_reason,
    edit_reason,
    reset_payments
  } = body

  try {
    // 1. Fetch existing salary record with employee & payment history
    const { data: existing, error: getErr } = await supabaseAdmin
      .from('employee_salaries')
      .select('*, employees!inner(id, name, business_id), salary_payments(*)')
      .eq('id', id)
      .eq('employees.business_id', businessId)
      .single()

    if (getErr || !existing) {
      return NextResponse.json(
        { error: 'Catatan gaji tidak ditemukan atau Anda tidak memiliki akses.' },
        { status: 404 }
      )
    }

    if (existing.payment_status === 'cancelled') {
      return NextResponse.json(
        { error: 'Catatan gaji yang sudah dibatalkan tidak dapat diubah kembali. Silakan buat catatan gaji baru.' },
        { status: 400 }
      )
    }

    // 2. Load Double-Entry Accounts
    const accountMap = await ensureExpenseAccounts(businessId, supabaseAdmin)
    const salaryExpenseAccountId = accountMap['503300'] // Beban Gaji & Upah
    const salaryLiabilityAccountId = accountMap['201100'] // Hutang Gaji & Upah

    if (!salaryExpenseAccountId || !salaryLiabilityAccountId) {
      return NextResponse.json(
        { error: 'Akun pembukuan gaji (503300 / 201100) belum lengkap.' },
        { status: 400 }
      )
    }

    // 3. Ensure legacy combined transaction (if any) is decoupled into pure Accrual + Settlement
    await ensureDecoupledSalaryLedger({
      salary: existing,
      employeeName: existing.employees.name,
      businessId,
      salaryExpenseAccountId,
      salaryLiabilityAccountId,
      db: supabaseAdmin
    })

    // Re-fetch payments after potential decoupling
    const { data: currentPayments } = await supabaseAdmin
      .from('salary_payments')
      .select('*')
      .eq('salary_id', id)
      .order('date', { ascending: true })

    const activePayments = (currentPayments || []).filter(
      (p: any) => (p.status || 'active') === 'active'
    )

    // ═══════════════════════════════════════════════════════════════════════════
    // CASE 1: ONE-CLICK CASCADE CANCELLATION (Batal Slip Gaji & Seluruh Pembayarannya)
    // ═══════════════════════════════════════════════════════════════════════════
    if (payment_status === 'cancelled') {
      const cleanCancelReason = cancel_reason ? String(cancel_reason).trim() : 'Pembatalan Slip Gaji'
      let reversedPaymentsCount = 0
      let reversedCashTotal = 0

      // Step 1A: Void all active payments (Dr. Kas/Bank, Cr. Hutang Gaji)
      for (const actPay of activePayments) {
        await voidSingleSalaryPayment({
          payment: actPay,
          salary: existing,
          employeeName: existing.employees.name,
          businessId,
          voidReason: cleanCancelReason,
          salaryExpenseAccountId,
          salaryLiabilityAccountId,
          db: supabaseAdmin
        })
        reversedPaymentsCount++
        reversedCashTotal += Number(actPay.amount) || 0
      }

      // Step 1B: Post Exact Mirror Accrual Reversal Transaction (reverses all expense COA lines + 201100)
      const reversalDate = resolveAccrualDate({
        periodEnd: existing.period_end,
        period: existing.period
      })
      const reversalDesc = `Pembatalan Gaji Karyawan: ${existing.employees.name} (${existing.period})`

      const { data: revTx, error: revTxErr } = await supabaseAdmin
        .from('transactions')
        .insert({
          business_id: businessId,
          date: reversalDate,
          description: reversalDesc
        })
        .select('id')
        .single()

      if (revTxErr || !revTx) {
        return NextResponse.json(
          { error: `Gagal membuat transaksi jurnal pembalik gaji: ${revTxErr?.message}` },
          { status: 500 }
        )
      }

      const fullSalaryAmount = Number(existing.amount) || 0
      const { data: origAccrualLines } = existing.transaction_id
        ? await supabaseAdmin
            .from('journal_lines')
            .select('account_id, debit, credit')
            .eq('transaction_id', existing.transaction_id)
        : { data: null }

      const reversalLines =
        origAccrualLines && origAccrualLines.length > 0
          ? origAccrualLines.map((l: any) => ({
              transaction_id: revTx.id,
              account_id: l.account_id,
              debit: Number(l.credit) || 0,
              credit: Number(l.debit) || 0
            }))
          : [
              {
                transaction_id: revTx.id,
                account_id: salaryLiabilityAccountId,
                debit: fullSalaryAmount,
                credit: 0
              },
              {
                transaction_id: revTx.id,
                account_id: salaryExpenseAccountId,
                debit: 0,
                credit: fullSalaryAmount
              }
            ]

      const { error: jlErr } = await supabaseAdmin.from('journal_lines').insert(reversalLines)

      if (jlErr) {
        await supabaseAdmin.from('transactions').delete().eq('id', revTx.id)
        return NextResponse.json(
          { error: `Gagal membuat jurnal pembalik beban gaji: ${jlErr.message}` },
          { status: 500 }
        )
      }

      // Step 1C: Update employee_salaries status to cancelled
      const { data: cancelledRecord, error: updErr } = await supabaseAdmin
        .from('employee_salaries')
        .update({
          payment_status: 'cancelled',
          paid_at: null,
          amount_paid: 0,
          outstanding_amount: 0
        })
        .eq('id', id)
        .select('*, employees!inner(*), salary_payments(*, accounts:payment_method_account_id(id, name, code))')
        .single()

      if (updErr) {
        await supabaseAdmin.from('transactions').delete().eq('id', revTx.id)
        throw updErr
      }

      return NextResponse.json({
        ...cancelledRecord,
        auditSummary: {
          action: 'cancelled',
          reversedAccrualAmount: fullSalaryAmount,
          reversedPaymentsCount,
          reversedCashTotal,
          reversalTransactionId: revTx.id
        }
      })
    }

    // ═══════════════════════════════════════════════════════════════════════════
    // CASE 2: SMART EDIT & REVISION (Ubah Gaji / Koreksi Pembayaran)
    // ═══════════════════════════════════════════════════════════════════════════
    const newEmployeeId = isUuid(employee_id) ? employee_id : existing.employee_id
    const newPayrollType: PayrollType = VALID_PAYROLL_TYPES.includes(payroll_type as PayrollType)
      ? (payroll_type as PayrollType)
      : VALID_PAYROLL_TYPES.includes(existing.payroll_type as PayrollType)
      ? (existing.payroll_type as PayrollType)
      : 'regular'
    const newPayFreqInput: PayFrequency = VALID_PAY_FREQUENCIES.includes(pay_frequency as PayFrequency)
      ? (pay_frequency as PayFrequency)
      : VALID_PAY_FREQUENCIES.includes(existing.pay_frequency as PayFrequency)
      ? (existing.pay_frequency as PayFrequency)
      : 'monthly'

    const bounds = resolvePeriodBounds({
      payFrequency: newPayFreqInput,
      period: period ?? existing.period,
      periodStart: period_start ?? existing.period_start,
      periodEnd: period_end ?? existing.period_end
    })

    if ('error' in bounds) {
      return NextResponse.json({ error: bounds.error }, { status: 400 })
    }

    const newPeriod = bounds.periodLabel
    const newSlipTitle =
      slip_title !== undefined
        ? typeof slip_title === 'string' && slip_title.trim()
          ? slip_title.trim().slice(0, 120)
          : null
        : existing.slip_title ?? null

    const hasExplicitItems = Array.isArray(salary_items)
    const normalizedItems = hasExplicitItems
      ? normalizeSalaryItems(salary_items)
      : normalizeSalaryItems(existing.salary_items)

    let numWorkUnits =
      work_units !== undefined && work_units !== null && work_units !== ''
        ? Number(work_units)
        : Number(existing.work_units) || 1
    let numAllowances =
      allowances !== undefined && allowances !== null && allowances !== ''
        ? Number(allowances)
        : Number(existing.allowances) || 0
    let numDeductions =
      deductions !== undefined && deductions !== null && deductions !== ''
        ? Number(deductions)
        : Number(existing.deductions) || 0
    let rawRate =
      rate_per_unit !== undefined && rate_per_unit !== null && rate_per_unit !== ''
        ? Number(rate_per_unit)
        : Number(existing.rate_per_unit) || 0

    if (hasExplicitItems && normalizedItems.length > 0) {
      const earningsList = normalizedItems.filter(it => it.kind === 'earning')
      const earningsSum = earningsList.reduce((sum, it) => sum + it.subtotal, 0)
      const deductionsSum = normalizedItems
        .filter(it => it.kind === 'deduction')
        .reduce((sum, it) => sum + it.subtotal, 0)

      numWorkUnits = earningsList.length === 1 ? earningsList[0].qty : 1
      rawRate = earningsList.length === 1 ? earningsList[0].rate : earningsSum
      numAllowances =
        earningsList.length > 1
          ? earningsList.slice(1).reduce((sum, it) => sum + it.subtotal, 0)
          : 0
      numDeductions = deductionsSum
    }

    if (
      !Number.isFinite(numWorkUnits) ||
      numWorkUnits <= 0 ||
      !Number.isFinite(numAllowances) ||
      numAllowances < 0 ||
      !Number.isFinite(numDeductions) ||
      numDeductions < 0 ||
      !Number.isFinite(rawRate) ||
      rawRate < 0
    ) {
      return NextResponse.json(
        { error: 'Unit kerja (> 0), tarif, tambahan, dan potongan harus bernilai angka yang valid.' },
        { status: 400 }
      )
    }

    const explicitNewAmount =
      amount !== undefined && amount !== null && amount !== '' ? Number(amount) : NaN
    const itemsNetAmount =
      normalizedItems.length > 0
        ? normalizedItems.reduce(
            (sum, it) => sum + (it.kind === 'deduction' ? -it.subtotal : it.subtotal),
            0
          )
        : NaN
    const computedNewAmount = calculateSalaryTotal({
      workUnits: numWorkUnits,
      ratePerUnit: rawRate,
      allowances: numAllowances,
      deductions: numDeductions
    })
    const newAmount =
      hasExplicitItems && normalizedItems.length > 0
        ? Math.round(itemsNetAmount)
        : Number.isFinite(explicitNewAmount) && explicitNewAmount > 0
        ? Math.round(explicitNewAmount)
        : computedNewAmount > 0
        ? computedNewAmount
        : Number(existing.amount)
    const effectiveRatePerUnit =
      rawRate > 0
        ? Math.round(rawRate)
        : Math.max(0, Math.round((newAmount - numAllowances + numDeductions) / numWorkUnits))

    const firstEarning = normalizedItems.find(it => it.kind === 'earning')
    const newUnitLabel =
      typeof unit_label === 'string' && unit_label.trim()
        ? unit_label.trim().slice(0, 30)
        : firstEarning?.unit || existing.unit_label || getDefaultUnitLabel(newPayrollType, bounds.payFrequency)
    const newNotes =
      notes !== undefined
        ? typeof notes === 'string' && notes.trim()
          ? notes.trim().slice(0, 500)
          : null
        : existing.notes ?? null

    const requestedStatus: 'paid' | 'partial' | 'pending' = payment_status || existing.payment_status
    const cleanPaymentAccountId = isUuid(payment_account_id)
      ? payment_account_id
      : isUuid(existing.payment_account_id)
      ? existing.payment_account_id
      : null

    if (!Number.isFinite(newAmount) || newAmount <= 0) {
      return NextResponse.json(
        { error: 'Nominal gaji harus valid dan lebih dari Rp 0.' },
        { status: 400 }
      )
    }

    // Smart duplicate guard for routine types ('regular' | 'meal_transport')
    if (newPayrollType === 'regular' || newPayrollType === 'meal_transport') {
      const { data: conflictRows } = await supabaseAdmin
        .from('employee_salaries')
        .select('id, payment_status, slip_title')
        .eq('business_id', businessId)
        .eq('employee_id', newEmployeeId)
        .eq('payroll_type', newPayrollType)
        .eq('pay_frequency', bounds.payFrequency)
        .eq('period_start', bounds.periodStart)
        .eq('period_end', bounds.periodEnd)
        .neq('id', id)

      const targetTitleKey = (newSlipTitle || newPayrollType).toLowerCase()
      const activeConflict = (conflictRows || []).find(
        (r: any) =>
          r.payment_status !== 'cancelled' &&
          (String(r.slip_title || '').trim() || newPayrollType).toLowerCase() === targetTitleKey
      )
      if (activeConflict) {
        return NextResponse.json(
          { error: `Karyawan tersebut sudah memiliki catatan aktif untuk judul/jenis dan periode ${newPeriod}.` },
          { status: 400 }
        )
      }
    }

    // Resolve employee name
    let employeeName = existing.employees.name
    if (newEmployeeId !== existing.employee_id) {
      const { data: newEmp, error: newEmpErr } = await supabaseAdmin
        .from('employees')
        .select('name')
        .eq('id', newEmployeeId)
        .eq('business_id', businessId)
        .single()

      if (newEmpErr || !newEmp) {
        return NextResponse.json({ error: 'Karyawan baru tidak ditemukan.' }, { status: 404 })
      }
      employeeName = newEmp.name
    }

    const currentActivePaid = activePayments.reduce(
      (sum: number, p: any) => sum + (Number(p.amount) || 0),
      0
    )

    const upfront = Array.isArray(payments)
      ? normalizeUpfrontPayments({ rawPayments: payments, totalAmount: newAmount })
      : normalizeUpfrontPayments({
          paymentStatus: requestedStatus,
          amountPaid: amount_paid !== undefined ? amount_paid : currentActivePaid,
          paymentAccountId: cleanPaymentAccountId,
          paymentDate: payment_date,
          totalAmount: newAmount
        })

    if (upfront.error) {
      return NextResponse.json({ error: upfront.error }, { status: 400 })
    }

    const requestedAmountPaid = upfront.totalPaid

    // Determine if existing active payments need to be voided & replaced
    let paymentsDiffer = false
    if (Array.isArray(payments)) {
      if (upfront.payments.length !== activePayments.length) {
        paymentsDiffer = true
      } else {
        for (let i = 0; i < upfront.payments.length; i++) {
          const target = upfront.payments[i]
          const curr = activePayments[i]
          if (
            Math.abs(target.amount - (Number(curr.amount) || 0)) > 0.01 ||
            target.accountId !== curr.payment_method_account_id ||
            target.date !== curr.date
          ) {
            paymentsDiffer = true
            break
          }
        }
      }
    } else {
      const singleActivePay = activePayments.length === 1 ? activePayments[0] : null
      const accountChanged =
        singleActivePay &&
        cleanPaymentAccountId &&
        singleActivePay.payment_method_account_id !== cleanPaymentAccountId
      const dateChanged =
        singleActivePay &&
        payment_date &&
        singleActivePay.date !== payment_date
      paymentsDiffer =
        requestedStatus === 'pending' ||
        newAmount < currentActivePaid - 0.01 ||
        Math.abs(requestedAmountPaid - currentActivePaid) > 0.01 ||
        Boolean(accountChanged) ||
        Boolean(dateChanged)
    }

    const shouldResetPayments =
      Boolean(reset_payments) ||
      (activePayments.length > 0 && (newEmployeeId !== existing.employee_id || paymentsDiffer))

    let voidedOldPaymentsCount = 0
    let voidedOldCashTotal = 0

    if (shouldResetPayments && activePayments.length > 0) {
      const reason = edit_reason
        ? String(edit_reason).trim()
        : 'Koreksi / Perubahan Data Gaji'

      for (const actPay of activePayments) {
        await voidSingleSalaryPayment({
          payment: actPay,
          salary: existing,
          employeeName: existing.employees.name,
          businessId,
          voidReason: reason,
          salaryExpenseAccountId,
          salaryLiabilityAccountId,
          db: supabaseAdmin
        })
        voidedOldPaymentsCount++
        voidedOldCashTotal += Number(actPay.amount) || 0
      }
    }

    // Validate custom expense accounts and build balanced multi-COA accrual lines
    const validExpenseAccountIds = await resolveValidExpenseAccounts(
      businessId,
      normalizedItems,
      supabaseAdmin
    )

    const accrualLines = buildSalaryAccrualJournalLines({
      items: normalizedItems,
      totalAmount: newAmount,
      defaultExpenseAccountId: salaryExpenseAccountId,
      salaryLiabilityAccountId,
      validExpenseAccountIds
    })

    // Update or create Accrual Transaction
    let accrualTxId = existing.transaction_id
    const accrualDate = resolveAccrualDate({
      periodEnd: bounds.periodEnd,
      period: newPeriod
    })
    const baseDesc = getPayrollAccrualDescription(newPayrollType, employeeName, newPeriod)
    const accrualDesc = newSlipTitle ? `${baseDesc} — ${newSlipTitle}` : baseDesc

    if (!accrualTxId) {
      const { data: newTx, error: txErr } = await supabaseAdmin
        .from('transactions')
        .insert({
          business_id: businessId,
          date: accrualDate,
          description: accrualDesc
        })
        .select('id')
        .single()

      if (txErr || !newTx) {
        return NextResponse.json(
          { error: `Gagal membuat transaksi jurnal akrual: ${txErr?.message}` },
          { status: 500 }
        )
      }
      accrualTxId = newTx.id
    } else {
      await supabaseAdmin
        .from('transactions')
        .update({
          date: accrualDate,
          description: accrualDesc
        })
        .eq('id', accrualTxId)

      await supabaseAdmin.from('journal_lines').delete().eq('transaction_id', accrualTxId)
    }

    const { error: accrualJlErr } = await supabaseAdmin.from('journal_lines').insert(
      accrualLines.map(line => ({
        transaction_id: accrualTxId,
        account_id: line.account_id,
        debit: line.debit,
        credit: line.credit
      }))
    )

    if (accrualJlErr) {
      return NextResponse.json(
        { error: `Gagal memperbarui baris jurnal beban gaji: ${accrualJlErr.message}` },
        { status: 500 }
      )
    }

    // Update core employee_salaries fields first
    await supabaseAdmin
      .from('employee_salaries')
      .update({
        employee_id: newEmployeeId,
        amount: newAmount,
        period: newPeriod,
        payroll_type: newPayrollType,
        pay_frequency: bounds.payFrequency,
        period_start: bounds.periodStart,
        period_end: bounds.periodEnd,
        work_units: numWorkUnits,
        unit_label: newUnitLabel,
        rate_per_unit: effectiveRatePerUnit,
        allowances: Math.round(numAllowances),
        deductions: Math.round(numDeductions),
        notes: newNotes,
        slip_title: newSlipTitle,
        salary_items: normalizedItems,
        transaction_id: accrualTxId
      })
      .eq('id', id)

    // Record new Settlement Payments (1 or 2 stages) if none remain active
    const hasRemainingActivePayments = !shouldResetPayments && activePayments.length > 0
    if (!hasRemainingActivePayments && upfront.payments.length > 0) {
      for (const stage of upfront.payments) {
        await createSalarySettlementPayment({
          businessId,
          salaryId: id,
          employeeName,
          period: newPeriod,
          amount: stage.amount,
          paymentAccountId: stage.accountId,
          paymentDate: stage.date,
          notes:
            voidedOldPaymentsCount > 0
              ? `${stage.notes} (Revisi)`
              : stage.notes,
          salaryLiabilityAccountId,
          db: supabaseAdmin
        })
      }
    }

    // Recalculate final status & totals from active salary_payments
    const { updatedSalary, netPaid, outstanding, paymentStatus } = await recalculateSalaryStatus({
      salaryId: id,
      totalAmount: newAmount,
      db: supabaseAdmin
    })

    return NextResponse.json({
      ...updatedSalary,
      auditSummary: {
        action: 'updated',
        newAmount,
        netPaid,
        outstanding,
        paymentStatus,
        voidedOldPaymentsCount,
        voidedOldCashTotal
      }
    })
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 })
  }
}

export async function DELETE(req: Request) {
  const access = await verifyPayrollAccess(req)
  if (access.error) return access.error

  const { businessId, supabaseAdmin } = access
  const url = new URL(req.url)
  const id = url.searchParams.get('id')

  if (!isUuid(id)) {
    return NextResponse.json({ error: 'ID catatan gaji tidak valid.' }, { status: 400 })
  }

  try {
    const { data: existing, error: getErr } = await supabaseAdmin
      .from('employee_salaries')
      .select('*, employees!inner(name, business_id), salary_payments(*)')
      .eq('id', id)
      .eq('employees.business_id', businessId)
      .single()

    if (getErr || !existing) {
      return NextResponse.json(
        { error: 'Catatan gaji tidak ditemukan atau Anda tidak memiliki akses.' },
        { status: 404 }
      )
    }

    const allPayments = existing.salary_payments || []
    const activePayments = allPayments.filter(
      (p: any) => (p.status || 'active') === 'active'
    )

    if (activePayments.length > 0 && existing.payment_status !== 'cancelled') {
      return NextResponse.json(
        {
          error:
            'Catatan gaji ini masih memiliki pembayaran aktif. Silakan klik tombol "Batal" pada daftar gaji (untuk membalik jurnal otomatis) atau batalkan pembayarannya terlebih dahulu.'
        },
        { status: 400 }
      )
    }

    // Collect all related transaction IDs (accrual, payments, and payment reversals)
    const txIdsToDelete = new Set<string>()
    if (isUuid(existing.transaction_id)) {
      txIdsToDelete.add(existing.transaction_id)
    }
    for (const p of allPayments) {
      if (isUuid(p.transaction_id)) txIdsToDelete.add(p.transaction_id)
      if (isUuid(p.reversal_transaction_id)) txIdsToDelete.add(p.reversal_transaction_id)
    }

    // 1. Delete salary record
    const { error: delSalErr } = await supabaseAdmin
      .from('employee_salaries')
      .delete()
      .eq('id', id)

    if (delSalErr) {
      return NextResponse.json(
        { error: `Gagal menghapus catatan gaji: ${delSalErr.message}` },
        { status: 500 }
      )
    }

    // 2. Delete collected transactions
    if (txIdsToDelete.size > 0) {
      await supabaseAdmin
        .from('transactions')
        .delete()
        .in('id', Array.from(txIdsToDelete))
    }

    // 3. Delete any accrual reversal transactions if cancelled
    const cleanPeriod = String(existing.period).split(' (Batal')[0]
    const reversalDescPrefix = `Pembatalan Gaji Karyawan: ${existing.employees.name} (${cleanPeriod})`
    await supabaseAdmin
      .from('transactions')
      .delete()
      .eq('business_id', businessId)
      .ilike('description', `${reversalDescPrefix}%`)

    return NextResponse.json({
      success: true,
      auditSummary: {
        action: 'deleted',
        employeeName: existing.employees.name,
        period: existing.period
      }
    })
  } catch (err: any) {
    return NextResponse.json({ error: err.message }, { status: 500 })
  }
}
