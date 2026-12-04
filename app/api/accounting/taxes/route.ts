import { NextResponse } from 'next/server'
import { getApiContext } from '@/lib/apiContext'
import {
  getActivePaymentAccounts,
  getOrCreateDefaultAccounts,
  resolvePaymentAccountFromCOA
} from '@/lib/accountHelper'
import { postJournalTransaction } from '@/lib/journalHelper'
import { getBusinessTimezone, getUtcTimestampInTimezone } from '@/lib/localzone'
import { validateBalancedJournalLines } from '@/lib/taxEngine'
import { getOrSeedBusinessTaxes } from '@/lib/taxServerHelper'
import { isUuid } from '@/lib/utils'

function getCurrentLocalMonth(timezone: string): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  })
    .format(new Date())
    .slice(0, 7)
}

function getMonthBounds(periodMonth: string, timezone: string) {
  const [yStr, mStr] = periodMonth.split('-')
  const year = Number(yStr) || new Date().getFullYear()
  const month = Number(mStr) || 1
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate()
  const startDateStr = `${yStr}-${mStr}-01`
  const endDateStr = `${yStr}-${mStr}-${String(lastDay).padStart(2, '0')}`
  return {
    startDateStr,
    endDateStr,
    startISO: getUtcTimestampInTimezone(startDateStr, '00:00:00.000', timezone),
    endISO: getUtcTimestampInTimezone(endDateStr, '23:59:59.999', timezone)
  }
}

export async function GET(req: Request) {
  try {
    const ctx = await getApiContext({ req })
    if (ctx.error) return ctx.error
    const { businessId, supabaseAdmin } = ctx

    const url = new URL(req.url)
    const rawPeriod = url.searchParams.get('period_month') || ''

    const { data: biz } = await supabaseAdmin
      .from('businesses')
      .select('timezone, country_code')
      .eq('id', businessId)
      .maybeSingle()

    const tz = getBusinessTimezone(biz?.timezone)
    const periodMonth = /^\d{4}-\d{2}$/.test(rawPeriod) ? rawPeriod : getCurrentLocalMonth(tz)
    const { startISO, endISO } = getMonthBounds(periodMonth, tz)

    const [
      accountsRes,
      cumLedgerRes,
      periodLedgerRes,
      paymentAccounts,
      businessTaxes,
      taxPaymentsRes
    ] = await Promise.all([
      supabaseAdmin
        .from('accounts')
        .select('id, code, name, type, sub_type')
        .eq('business_id', businessId)
        .order('code', { ascending: true }),
      supabaseAdmin.rpc('get_ledger_balances', {
        p_business_id: businessId,
        p_start_date: null,
        p_end_date: getUtcTimestampInTimezone('2099-12-31', '23:59:59.999', tz),
        p_basis: 'accrual'
      }),
      supabaseAdmin.rpc('get_ledger_balances', {
        p_business_id: businessId,
        p_start_date: startISO,
        p_end_date: endISO,
        p_basis: 'accrual'
      }),
      getActivePaymentAccounts(businessId, supabaseAdmin),
      getOrSeedBusinessTaxes(businessId, supabaseAdmin),
      supabaseAdmin
        .from('tax_payments')
        .select('*')
        .eq('business_id', businessId)
        .order('payment_date', { ascending: false })
        .order('created_at', { ascending: false })
        .limit(100)
    ])

    if (accountsRes.error) throw accountsRes.error

    let migrationPending = false
    let payments: any[] = []
    if (taxPaymentsRes.error) {
      if (
        taxPaymentsRes.error.code === '42P01' ||
        taxPaymentsRes.error.message?.includes('does not exist')
      ) {
        migrationPending = true
      } else {
        throw taxPaymentsRes.error
      }
    } else {
      payments = taxPaymentsRes.data || []
    }

    const cumMap = new Map<string, { debit: number; credit: number }>()
    if (Array.isArray(cumLedgerRes.data)) {
      for (const r of cumLedgerRes.data) {
        cumMap.set(r.account_id, {
          debit: parseFloat(r.debit_sum || 0),
          credit: parseFloat(r.credit_sum || 0)
        })
      }
    }

    const periodMap = new Map<string, { debit: number; credit: number }>()
    if (Array.isArray(periodLedgerRes.data)) {
      for (const r of periodLedgerRes.data) {
        periodMap.set(r.account_id, {
          debit: parseFloat(r.debit_sum || 0),
          credit: parseFloat(r.credit_sum || 0)
        })
      }
    }

    const accounts = accountsRes.data || []
    const salesTaxPayableAccounts: any[] = []
    const prepaidTaxAccounts: any[] = []
    const incomeTaxAccounts: any[] = []

    let salesTaxPayableBalance = 0
    let prepaidTaxBalance = 0
    let periodIncomeTaxRecorded = 0
    let periodOperatingRevenue = 0
    let periodTotalRevenue = 0
    let periodPreTaxExpenses = 0

    for (const acc of accounts) {
      const code = String(acc.code || '').trim()
      const nameLower = String(acc.name || '').toLowerCase()
      const subType = String(acc.sub_type || '').trim()
      const cum = cumMap.get(acc.id) || { debit: 0, credit: 0 }
      const per = periodMap.get(acc.id) || { debit: 0, credit: 0 }

      // Liability Tax Payable (strictly exclude 202000 Unearned Revenue / Store Credit)
      if (
        acc.type === 'LIABILITY' &&
        code !== '202000' &&
        (code === '201200' ||
          code.startsWith('2012') ||
          (subType === 'current_liabilities' && nameLower.includes('pajak')))
      ) {
        const bal = Math.round(cum.credit - cum.debit)
        salesTaxPayableBalance += bal
        salesTaxPayableAccounts.push({ ...acc, balance: bal })
      }

      // Prepaid / Input Tax Asset (supports both new 105100 and legacy 104000)
      if (
        acc.type === 'ASSET' &&
        (code === '105100' ||
          code === '104000' ||
          nameLower.includes('ppn masukan') ||
          nameLower.includes('pajak dibayar di muka') ||
          (subType === 'current_assets' && nameLower.includes('pajak')))
      ) {
        const bal = Math.round(cum.debit - cum.credit)
        prepaidTaxBalance += bal
        prepaidTaxAccounts.push({ ...acc, balance: bal })
      }

      const isIncomeTaxAccount =
        acc.type === 'EXPENSE' &&
        (subType === 'income_tax' ||
          code === '506000' ||
          nameLower.includes('pajak penghasilan'))

      // Income Tax Expense (506000 / income_tax)
      if (isIncomeTaxAccount) {
        const perBal = Math.round(per.debit - per.credit)
        periodIncomeTaxRecorded += perBal
        incomeTaxAccounts.push({ ...acc, period_balance: perBal })
      } else if (acc.type === 'EXPENSE') {
        periodPreTaxExpenses += per.debit - per.credit
      }

      // Revenue & Operating Revenue (for EBT & UMKM 0.5% estimation)
      if (acc.type === 'REVENUE') {
        const netRev = per.credit - per.debit
        periodTotalRevenue += netRev
        if (
          subType !== 'other_income' &&
          !code.startsWith('403') &&
          !nameLower.includes('lain-lain')
        ) {
          periodOperatingRevenue += netRev
        }
      }
    }

    const cleanOperatingRev = Math.round(Math.max(0, periodOperatingRevenue))
    const periodEbt = Math.round(periodTotalRevenue - periodPreTaxExpenses)
    const estimatedUmkmPph = Math.round(cleanOperatingRev * 0.005)
    const netSalesTaxDue = Math.max(
      0,
      Math.round(salesTaxPayableBalance - Math.max(0, prepaidTaxBalance))
    )

    return NextResponse.json({
      success: true,
      period_month: periodMonth,
      timezone: tz,
      country_code: String(biz?.country_code || 'ID').toUpperCase(),
      migration_pending: migrationPending,
      summary: {
        sales_tax_payable_balance: salesTaxPayableBalance,
        prepaid_tax_balance: prepaidTaxBalance,
        net_sales_tax_due: netSalesTaxDue,
        period_operating_revenue: cleanOperatingRev,
        period_ebt: periodEbt,
        estimated_umkm_pph: estimatedUmkmPph,
        period_income_tax_recorded: periodIncomeTaxRecorded
      },
      tax_accounts: {
        liability: salesTaxPayableAccounts,
        prepaid: prepaidTaxAccounts,
        income_tax: incomeTaxAccounts
      },
      payment_accounts: paymentAccounts,
      business_taxes: businessTaxes,
      payments
    })
  } catch (err: any) {
    console.error('GET /api/accounting/taxes error:', err)
    return NextResponse.json(
      { error: err.message || 'Gagal memuat ringkasan pajak' },
      { status: 500 }
    )
  }
}

export async function POST(req: Request) {
  try {
    const body = await req.json().catch(() => null)
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'Payload JSON tidak valid atau kosong' }, { status: 400 })
    }

    const reqBizId = typeof body?.business_id === 'string' ? body.business_id : undefined
    const ctx = await getApiContext({ req, requestedBusinessId: reqBizId })
    if (ctx.error) return ctx.error
    const { user, businessId, supabaseAdmin } = ctx

    // Zero-Orphan Pre-check: ensure tax_payments table exists BEFORE posting any journal
    const { error: probeErr } = await supabaseAdmin
      .from('tax_payments')
      .select('id')
      .eq('business_id', businessId)
      .limit(1)

    if (probeErr && (probeErr.code === '42P01' || probeErr.message?.includes('does not exist'))) {
      return NextResponse.json(
        {
          error:
            'Tabel tax_payments belum dimigrasikan ke database. Jalankan migrasi SQL Tahap 3 terlebih dahulu.'
        },
        { status: 503 }
      )
    }
    if (probeErr) throw probeErr

    const taxCategory = body.tax_category === 'income_tax' ? 'income_tax' : 'sales_tax'
    const taxName = String(body.tax_name || '').trim()
    if (!taxName) {
      return NextResponse.json({ error: 'Nama jenis pajak wajib diisi' }, { status: 400 })
    }

    const periodMonth = String(body.period_month || '').trim()
    if (!/^\d{4}-\d{2}$/.test(periodMonth)) {
      return NextResponse.json({ error: 'Format masa pajak harus YYYY-MM' }, { status: 400 })
    }

    const paymentDate = String(body.payment_date || '').trim()
    if (!/^\d{4}-\d{2}-\d{2}$/.test(paymentDate)) {
      return NextResponse.json({ error: 'Format tanggal bayar harus YYYY-MM-DD' }, { status: 400 })
    }

    const settlementMode =
      taxCategory === 'income_tax' && body.settlement_mode === 'accrual_only'
        ? 'accrual_only'
        : 'cash_payment'

    const grossTaxAmount = Math.round(Number(body.gross_tax_amount) || 0)
    if (grossTaxAmount <= 0) {
      return NextResponse.json({ error: 'Nominal pajak harus lebih besar dari Rp 0' }, { status: 400 })
    }

    const creditOffsetAmount = Math.round(Math.max(0, Number(body.credit_offset_amount) || 0))
    if (creditOffsetAmount > grossTaxAmount) {
      return NextResponse.json(
        { error: 'Nominal kredit / netting tidak boleh melebihi nominal pajak' },
        { status: 400 }
      )
    }

    const cashAmount = grossTaxAmount - creditOffsetAmount
    const ntpnReference = String(body.ntpn_reference || '').trim() || null
    const notes = String(body.notes || '').trim() || null

    const [{ data: biz }, accountMap, paymentAccounts, { data: bizAccounts }] = await Promise.all([
      supabaseAdmin.from('businesses').select('timezone').eq('id', businessId).maybeSingle(),
      getOrCreateDefaultAccounts(businessId, supabaseAdmin),
      cashAmount > 0 && settlementMode === 'cash_payment'
        ? getActivePaymentAccounts(businessId, supabaseAdmin)
        : Promise.resolve([]),
      supabaseAdmin
        .from('accounts')
        .select('id, code, type')
        .eq('business_id', businessId)
    ])

    const tz = getBusinessTimezone(biz?.timezone)
    const bizAccIds = new Set((bizAccounts || []).map((a: any) => a.id))

    const defaultTaxAccId =
      taxCategory === 'income_tax' ? accountMap['506000'] : accountMap['201200']
    const resolvedTaxAccId =
      isUuid(body.tax_account_id) && bizAccIds.has(body.tax_account_id)
        ? body.tax_account_id
        : defaultTaxAccId

    if (!resolvedTaxAccId) {
      return NextResponse.json({ error: 'Akun pajak COA tidak ditemukan' }, { status: 400 })
    }

    let resolvedOffsetAccId: string | null = null
    if (creditOffsetAmount > 0) {
      if (isUuid(body.offset_account_id) && bizAccIds.has(body.offset_account_id)) {
        resolvedOffsetAccId = body.offset_account_id
      } else {
        // Prefer 105100, fallback to legacy 104000 if 105100 has 0 balance and 104000 exists
        const acc104 = (bizAccounts || []).find((a: any) => a.code === '104000' && a.type === 'ASSET')
        resolvedOffsetAccId = accountMap['105100'] || acc104?.id || null
      }
      if (!resolvedOffsetAccId) {
        return NextResponse.json(
          { error: 'Akun Pajak Dibayar di Muka (105100) tidak ditemukan untuk netting' },
          { status: 400 }
        )
      }
    }

    let resolvedPayAccId: string | null = null
    let resolvedPayMethod: string | null = null
    if (cashAmount > 0 && settlementMode === 'cash_payment') {
      const matchedPayAcc = resolvePaymentAccountFromCOA(
        paymentAccounts,
        body.payment_method,
        isUuid(body.payment_method_account_id) ? body.payment_method_account_id : null
      )
      if (!matchedPayAcc?.id) {
        return NextResponse.json(
          { error: 'Pilih akun Kas/Bank pembayaran yang valid terlebih dahulu' },
          { status: 400 }
        )
      }
      resolvedPayAccId = matchedPayAcc.id
      resolvedPayMethod = matchedPayAcc.name
    } else if (settlementMode === 'accrual_only') {
      resolvedPayMethod = 'Akrual Hutang Pajak'
    } else {
      resolvedPayMethod = 'Kompensasi / Netting'
    }

    // Generate unique sequential document number: TAX-YYYYMM-XXX
    const monthPrefix = `TAX-${periodMonth.replace('-', '')}-`
    const { data: existingDocs } = await supabaseAdmin
      .from('tax_payments')
      .select('document_number')
      .eq('business_id', businessId)
      .like('document_number', `${monthPrefix}%`)

    let maxSeq = 0
    for (const row of existingDocs || []) {
      const suffix = String(row.document_number || '').replace(monthPrefix, '')
      const n = parseInt(suffix, 10)
      if (Number.isFinite(n) && n > maxSeq) maxSeq = n
    }
    const documentNumber = `${monthPrefix}${String(maxSeq + 1).padStart(3, '0')}`

    // Build Double-Entry Journal Lines
    const journalLines: Array<{ account_id: string; debit: number; credit: number }> = []
    if (taxCategory === 'sales_tax') {
      journalLines.push({ account_id: resolvedTaxAccId, debit: grossTaxAmount, credit: 0 })
      if (creditOffsetAmount > 0 && resolvedOffsetAccId) {
        journalLines.push({ account_id: resolvedOffsetAccId, debit: 0, credit: creditOffsetAmount })
      }
      if (cashAmount > 0 && resolvedPayAccId) {
        journalLines.push({ account_id: resolvedPayAccId, debit: 0, credit: cashAmount })
      }
    } else {
      journalLines.push({ account_id: resolvedTaxAccId, debit: grossTaxAmount, credit: 0 })
      if (creditOffsetAmount > 0 && resolvedOffsetAccId) {
        journalLines.push({ account_id: resolvedOffsetAccId, debit: 0, credit: creditOffsetAmount })
      }
      if (cashAmount > 0) {
        if (settlementMode === 'accrual_only') {
          journalLines.push({ account_id: accountMap['201200'], debit: 0, credit: cashAmount })
        } else if (resolvedPayAccId) {
          journalLines.push({ account_id: resolvedPayAccId, debit: 0, credit: cashAmount })
        }
      }
    }

    const balCheck = validateBalancedJournalLines(journalLines)
    if (!balCheck.balanced) {
      return NextResponse.json(
        { error: `Jurnal pajak tidak seimbang (selisih Rp ${balCheck.diff})` },
        { status: 400 }
      )
    }

    const txDateIso = getUtcTimestampInTimezone(paymentDate, '12:00:00.000', tz)
    const txDesc =
      settlementMode === 'accrual_only'
        ? `Pengakuan Akrual ${taxName} (${periodMonth}) #${documentNumber}`
        : `Setoran Pajak ${taxName} (${periodMonth}) #${documentNumber}${ntpnReference ? ` [${ntpnReference}]` : ''}`

    const txRes = await postJournalTransaction(
      businessId,
      null,
      txDateIso,
      txDesc,
      journalLines,
      supabaseAdmin,
      true // Always insert new journal per unique documentNumber
    )

    if (!txRes.transactionId) {
      throw new Error('Gagal membuat transaksi jurnal pajak')
    }

    const cashOutflowRecorded = settlementMode === 'cash_payment' ? cashAmount : 0

    const { data: created, error: insErr } = await supabaseAdmin
      .from('tax_payments')
      .insert({
        business_id: businessId,
        document_number: documentNumber,
        tax_category: taxCategory,
        tax_name: taxName,
        period_month: periodMonth,
        payment_date: paymentDate,
        settlement_mode: settlementMode,
        gross_tax_amount: grossTaxAmount,
        credit_offset_amount: creditOffsetAmount,
        amount: cashOutflowRecorded,
        payment_method: resolvedPayMethod,
        payment_method_account_id: resolvedPayAccId,
        tax_account_id: resolvedTaxAccId,
        offset_account_id: resolvedOffsetAccId,
        ntpn_reference: ntpnReference,
        notes,
        transaction_id: txRes.transactionId,
        status: 'active',
        created_by: user.id
      })
      .select('*')
      .single()

    if (insErr) {
      // Rollback orphan journal transaction if sub-ledger insert failed
      await supabaseAdmin.from('transactions').delete().eq('id', txRes.transactionId)
      throw insErr
    }

    return NextResponse.json({ success: true, payment: created })
  } catch (err: any) {
    console.error('POST /api/accounting/taxes error:', err)
    return NextResponse.json(
      { error: err.message || 'Gagal mencatat setoran pajak' },
      { status: 500 }
    )
  }
}

