import { SupabaseClient } from '@supabase/supabase-js'
import { getAdminSupabase } from '@/lib/supabaseServer'
import {
  BusinessTaxRate,
  calculatePurchaseTaxes,
  PurchaseTaxLineSnapshot,
  TaxMode,
  validateBalancedJournalLines
} from '@/lib/taxEngine'
import {
  filterValidBusinessAccountIds,
  getOrSeedBusinessTaxes
} from '@/lib/taxServerHelper'
import { formatTransactionDate } from '@/lib/timeUtils'
import { isUuid } from '@/lib/utils'

const expenseAccountCache: Record<string, Record<string, string>> = {}

/**
 * Ensures default expense, CAPEX, inventory, payable, and tax accounts are created for a business.
 * Returns a mapping of account codes to their UUIDs.
 */
export async function ensureExpenseAccounts(
  businessId: string,
  supabase: SupabaseClient
): Promise<Record<string, string>> {
  let accountMap = expenseAccountCache[businessId]
  if (accountMap && accountMap['105100'] && accountMap['105200'] && accountMap['201200'] && accountMap['102200']) {
    return accountMap
  }

  const defaultAccounts = [
    { code: '105100', name: 'Pajak Dibayar di Muka (PPN Masukan / PPh 23)', type: 'ASSET', sub_type: 'current_assets', business_id: businessId },
    { code: '105200', name: 'Kredit / Uang Muka Pemasok', type: 'ASSET', sub_type: 'current_assets', business_id: businessId },
    { code: '201000', name: 'Hutang Usaha', type: 'LIABILITY', sub_type: 'payable', business_id: businessId },
    { code: '201100', name: 'Hutang Gaji & Upah', type: 'LIABILITY', sub_type: 'payable', business_id: businessId },
    { code: '201200', name: 'Hutang Pajak (PPN/PPh)', type: 'LIABILITY', sub_type: 'current_liabilities', business_id: businessId },
    { code: '502000', name: 'Penyesuaian Persediaan', type: 'EXPENSE', sub_type: 'expense', business_id: businessId },
    { code: '503000', name: 'Beban Operasional', type: 'EXPENSE', sub_type: 'expense', business_id: businessId },
    { code: '102000', name: 'Persediaan Barang', type: 'ASSET', sub_type: 'current_assets', business_id: businessId },
    { code: '102200', name: 'Persediaan Dalam Perjalanan', type: 'ASSET', sub_type: 'current_assets', business_id: businessId },
    { code: '503100', name: 'Beban Pemasaran & Promosi', type: 'EXPENSE', sub_type: 'expense', business_id: businessId },
    { code: '503200', name: 'Beban Utilitas (Listrik/Air/Internet)', type: 'EXPENSE', sub_type: 'expense', business_id: businessId },
    { code: '503300', name: 'Beban Gaji & Upah', type: 'EXPENSE', sub_type: 'expense', business_id: businessId },
    { code: '503400', name: 'Beban Perlengkapan Kantor / ATK', type: 'EXPENSE', sub_type: 'expense', business_id: businessId },
    { code: '503500', name: 'Beban Transportasi & Perjalanan Dinas', type: 'EXPENSE', sub_type: 'expense', business_id: businessId },
    { code: '503600', name: 'Beban Sewa Tempat', type: 'EXPENSE', sub_type: 'expense', business_id: businessId },
    { code: '503700', name: 'Beban Pemeliharaan & Perbaikan', type: 'EXPENSE', sub_type: 'expense', business_id: businessId },
    { code: '503800', name: 'Beban Pajak & Perizinan', type: 'EXPENSE', sub_type: 'expense', business_id: businessId },
    { code: '503900', name: 'Beban Konsumsi & Hiburan', type: 'EXPENSE', sub_type: 'expense', business_id: businessId },
    { code: '504000', name: 'Beban Bunga & Administrasi Bank', type: 'EXPENSE', sub_type: 'interest', business_id: businessId },
    { code: '120000', name: 'Peralatan & Inventaris Kantor', type: 'ASSET', sub_type: 'fixed_assets', business_id: businessId }
  ]

  // Fetch existing accounts for this business
  const { data: existingAccounts, error: fetchErr } = await supabase
    .from('accounts')
    .select('id, code')
    .eq('business_id', businessId)

  if (fetchErr) {
    throw new Error(`Failed to fetch existing accounts: ${fetchErr.message}`)
  }

  const existingCodes = existingAccounts ? existingAccounts.map(a => a.code) : []
  const accountsToCreate = defaultAccounts.filter(a => !existingCodes.includes(a.code))

  const targetCodes = defaultAccounts.map(a => a.code)

  if (accountsToCreate.length > 0) {
    let { error: insAccErr } = await supabase.from('accounts').insert(accountsToCreate)

    if (insAccErr && !insAccErr.message.includes('duplicate key')) {
      try {
        const admin = getAdminSupabase()
        const adminRes = await admin.from('accounts').insert(accountsToCreate)
        insAccErr = adminRes.error
      } catch (adminErr) {
        console.warn('[ExpenseLedger] Admin fallback failed:', adminErr)
      }
    }

    if (insAccErr && !insAccErr.message.includes('duplicate key')) {
      throw new Error(`Failed to create default accounts: ${insAccErr.message}`)
    }

    // Refetch accounts to build the mapping only when we inserted new ones
    let { data: allAccounts, error: refetchAccErr } = await supabase
      .from('accounts')
      .select('id, code')
      .eq('business_id', businessId)
      .in('code', targetCodes)

    if (refetchAccErr || !allAccounts || allAccounts.length < targetCodes.length) {
      try {
        const admin = getAdminSupabase()
        const adminRes = await admin
          .from('accounts')
          .select('id, code')
          .eq('business_id', businessId)
          .in('code', targetCodes)
        if (adminRes.data && adminRes.data.length > 0) {
          allAccounts = adminRes.data
          refetchAccErr = null
        }
      } catch {
        // ignore
      }
    }

    if (refetchAccErr || !allAccounts) {
      throw new Error(`Failed to refetch ledger accounts: ${refetchAccErr?.message || 'unknown'}`)
    }

    accountMap = {}
    allAccounts.forEach(a => {
      accountMap[a.code] = a.id
    })
  } else {
    // Build mapping directly from existingAccounts without an extra database query
    accountMap = {}
    if (existingAccounts) {
      existingAccounts.forEach(a => {
        if (targetCodes.includes(a.code)) {
          accountMap[a.code] = a.id
        }
      })
    }
  }

  expenseAccountCache[businessId] = accountMap
  return accountMap
}

export type ExpenseLedgerInput = {
  category_account_id?: unknown
  payment_account_id?: unknown
  amount?: unknown
  date?: unknown
  description?: unknown
  vendor_name?: unknown
  attachment_url?: unknown
  payment_status?: unknown
  due_date?: unknown
  amount_paid?: unknown
  tax_ids?: unknown
  tax_mode?: unknown
  tax_creditable?: unknown
}

export type ExpenseJournalLine = {
  account_id: string
  debit: number
  credit: number
}

export type PreparedExpenseLedger = {
  business_id: string
  category_account_id: string
  payment_account_id: string
  payment_method_account_id: string | null
  amount: number
  subtotal: number
  tax_mode: TaxMode
  tax_creditable: boolean
  tax_total: number
  tax_lines: PurchaseTaxLineSnapshot[]
  date: string
  tx_date: string
  tx_description: string
  description: string | null
  vendor_name: string | null
  attachment_url: string | null
  payment_status: 'paid' | 'unpaid' | 'partial'
  due_date: string | null
  amount_paid: number
  outstanding_amount: number
  journal_lines: ExpenseJournalLine[]
}

/**
 * Centralized validation, COA resolution, optional input/withholding tax math, and balancing journal line builder
 * for expense creation, editing, and bulk import.
 */
export async function prepareExpenseLedgerData(
  input: ExpenseLedgerInput,
  businessId: string,
  supabase: SupabaseClient,
  preloadedHutangAccountId?: string
): Promise<
  | { ok: true; data: PreparedExpenseLedger }
  | { ok: false; error: string; status: number }
> {
  const categoryAccountId = isUuid(input.category_account_id) ? input.category_account_id : null
  const paymentAccountId = isUuid(input.payment_account_id) ? input.payment_account_id : null
  const dateStr = typeof input.date === 'string' ? input.date.trim() : ''

  if (!categoryAccountId || input.amount === undefined || input.amount === null || !dateStr) {
    return { ok: false, error: 'Missing required fields', status: 400 }
  }

  const rawInputAmount = parseFloat(String(input.amount))
  if (isNaN(rawInputAmount) || rawInputAmount < 0) {
    return { ok: false, error: 'Invalid amount', status: 400 }
  }

  const rawStatus = typeof input.payment_status === 'string' ? input.payment_status : 'paid'
  const status: 'paid' | 'unpaid' | 'partial' =
    rawStatus === 'unpaid' || rawStatus === 'partial' ? rawStatus : 'paid'

  if (status !== 'unpaid' && !paymentAccountId) {
    return { ok: false, error: 'Missing payment account for paid/partial expense', status: 400 }
  }

  const selectedTaxIds = Array.isArray(input.tax_ids)
    ? Array.from(new Set(input.tax_ids.filter((id): id is string => isUuid(id))))
    : []
  const taxMode: TaxMode = input.tax_mode === 'inclusive' ? 'inclusive' : 'exclusive'
  const taxCreditable = input.tax_creditable !== false

  let costDebitAmount = rawInputAmount
  let netPayableAmount = rawInputAmount
  let subtotalAmount = Math.round(rawInputAmount)
  let creditableVatAmount = 0
  let withholdingAmount = 0
  let netTaxTotal = 0
  let stampedTaxLines: PurchaseTaxLineSnapshot[] = []
  let resolvedAccountMap: Record<string, string> | null = null

  if (selectedTaxIds.length > 0) {
    const [accountMap, availableTaxes] = await Promise.all([
      ensureExpenseAccounts(businessId, supabase),
      getOrSeedBusinessTaxes(businessId, supabase)
    ])
    resolvedAccountMap = accountMap

    const taxCalc = calculatePurchaseTaxes({
      baseAmount: rawInputAmount,
      availableTaxes,
      selectedTaxIds,
      taxMode,
      taxCreditable
    })

    if (taxCalc.rawGrandTotalBeforeClamp < 0) {
      return {
        ok: false,
        error: 'Total potongan pajak tidak boleh melebihi total tagihan pengeluaran.',
        status: 400
      }
    }

    const accPrepaidTax = accountMap['105100']
    const accTaxPayable = accountMap['201200']

    if (taxCalc.creditableInputVatTotal > 0 && !accPrepaidTax) {
      return { ok: false, error: 'Akun Pajak Dibayar di Muka (105100) belum tersedia.', status: 500 }
    }
    if (taxCalc.withholdingTaxTotal > 0 && !accTaxPayable) {
      return { ok: false, error: 'Akun Hutang Pajak (201200) belum tersedia.', status: 500 }
    }

    const validCustomTaxAccounts = await filterValidBusinessAccountIds(
      businessId,
      taxCalc.taxLines.map(l => l.account_id),
      supabase
    )

    costDebitAmount = taxCalc.costBaseTotal
    netPayableAmount = taxCalc.grandTotal
    subtotalAmount = taxCalc.grossBase
    creditableVatAmount = taxCalc.creditableInputVatTotal
    withholdingAmount = taxCalc.withholdingTaxTotal
    netTaxTotal = taxCalc.netTaxTotal
    stampedTaxLines = taxCalc.taxLines.map(line => ({
      ...line,
      account_id:
        line.tax_type === 'withholding_tax'
          ? (line.account_id && validCustomTaxAccounts.has(line.account_id)
              ? line.account_id
              : (accTaxPayable || null))
          : (line.is_creditable
              ? (line.account_id && validCustomTaxAccounts.has(line.account_id)
                  ? line.account_id
                  : (accPrepaidTax || null))
              : null)
    }))
  }

  const numAmountPaid =
    status === 'paid'
      ? netPayableAmount
      : status === 'unpaid'
        ? 0
        : (selectedTaxIds.length > 0
            ? Math.round(parseFloat(String(input.amount_paid ?? 0)))
            : parseFloat(String(input.amount_paid ?? 0)))

  if (isNaN(numAmountPaid) || numAmountPaid < 0 || numAmountPaid > netPayableAmount) {
    return { ok: false, error: 'Invalid amount paid', status: 400 }
  }

  const numOutstanding = netPayableAmount - numAmountPaid

  // Only resolve Hutang Usaha (201000) when there is an outstanding/unpaid balance
  let hutangAccountId = preloadedHutangAccountId || resolvedAccountMap?.['201000']
  if ((numOutstanding > 0 || status === 'unpaid') && !hutangAccountId) {
    const accountMap = resolvedAccountMap || (await ensureExpenseAccounts(businessId, supabase))
    hutangAccountId = accountMap['201000']
  }

  if ((numOutstanding > 0 || status === 'unpaid') && !hutangAccountId) {
    return { ok: false, error: 'Hutang Usaha account (201000) not found', status: 400 }
  }

  const descriptionStr = typeof input.description === 'string' ? input.description : null
  const vendorNameStr = typeof input.vendor_name === 'string' ? input.vendor_name : null
  const attachmentUrlStr = typeof input.attachment_url === 'string' && input.attachment_url.trim()
    ? input.attachment_url.trim()
    : null
  const dueDateStr = status !== 'paid' && typeof input.due_date === 'string' && input.due_date.trim()
    ? input.due_date.trim()
    : null

  const journalLines: ExpenseJournalLine[] = []
  if (costDebitAmount > 0 || selectedTaxIds.length === 0) {
    journalLines.push({
      account_id: categoryAccountId,
      debit: costDebitAmount,
      credit: 0
    })
  }

  if (stampedTaxLines.length > 0) {
    const vatDebitByAcc = new Map<string, number>()
    const whtCreditByAcc = new Map<string, number>()
    for (const sLine of stampedTaxLines) {
      if (sLine.tax_amount <= 0 || !sLine.account_id) continue
      if (sLine.tax_type === 'sales_tax' && sLine.is_creditable) {
        vatDebitByAcc.set(sLine.account_id, (vatDebitByAcc.get(sLine.account_id) || 0) + sLine.tax_amount)
      } else if (sLine.tax_type === 'withholding_tax') {
        whtCreditByAcc.set(sLine.account_id, (whtCreditByAcc.get(sLine.account_id) || 0) + sLine.tax_amount)
      }
    }
    for (const [accId, amt] of vatDebitByAcc.entries()) {
      if (amt > 0) journalLines.push({ account_id: accId, debit: amt, credit: 0 })
    }
    for (const [accId, amt] of whtCreditByAcc.entries()) {
      if (amt > 0) journalLines.push({ account_id: accId, debit: 0, credit: amt })
    }
  } else {
    if (creditableVatAmount > 0 && resolvedAccountMap?.['105100']) {
      journalLines.push({
        account_id: resolvedAccountMap['105100'],
        debit: creditableVatAmount,
        credit: 0
      })
    }

    if (withholdingAmount > 0 && resolvedAccountMap?.['201200']) {
      journalLines.push({
        account_id: resolvedAccountMap['201200'],
        debit: 0,
        credit: withholdingAmount
      })
    }
  }

  if (numAmountPaid > 0 && paymentAccountId) {
    journalLines.push({
      account_id: paymentAccountId,
      debit: 0,
      credit: numAmountPaid
    })
  }

  if (numOutstanding > 0 && hutangAccountId) {
    journalLines.push({
      account_id: hutangAccountId,
      debit: 0,
      credit: numOutstanding
    })
  }

  if (selectedTaxIds.length > 0) {
    const check = validateBalancedJournalLines(journalLines)
    if (!check.balanced) {
      return {
        ok: false,
        error: `Jurnal pengeluaran tidak seimbang (selisih Rp ${check.diff})`,
        status: 500
      }
    }
  }

  return {
    ok: true,
    data: {
      business_id: businessId,
      category_account_id: categoryAccountId,
      payment_account_id: status !== 'unpaid' && paymentAccountId ? paymentAccountId : (hutangAccountId as string),
      payment_method_account_id: paymentAccountId,
      amount: netPayableAmount,
      subtotal: subtotalAmount,
      tax_mode: taxMode,
      tax_creditable: taxCreditable,
      tax_total: netTaxTotal,
      tax_lines: stampedTaxLines,
      date: dateStr,
      tx_date: formatTransactionDate(dateStr),
      tx_description: `Pengeluaran: ${descriptionStr || 'Operasional'}`,
      description: descriptionStr,
      vendor_name: vendorNameStr,
      attachment_url: attachmentUrlStr,
      payment_status: status,
      due_date: dueDateStr,
      amount_paid: numAmountPaid,
      outstanding_amount: numOutstanding,
      journal_lines: journalLines
    }
  }
}

/**
 * Creates an expense, its ledger transaction, balancing journal lines, and initial payment log
 * in a single ACID PostgreSQL RPC call.
 */
export async function createExpenseWithLedger(
  businessId: string,
  input: ExpenseLedgerInput,
  supabase: SupabaseClient
) {
  const prepared = await prepareExpenseLedgerData(input, businessId, supabase)
  if (!prepared.ok) {
    return { ok: false as const, error: prepared.error, status: prepared.status }
  }

  const { data, error } = await supabase.rpc('create_expense_transaction_v1', {
    payload: prepared.data
  })

  if (error) {
    return { ok: false as const, error: `Failed to create expense: ${error.message}`, status: 500 }
  }

  return { ok: true as const, data }
}

/**
 * Updates an expense, its ledger transaction, and rebuilds balancing journal lines
 * in a single ACID PostgreSQL RPC call.
 */
export async function updateExpenseWithLedger(
  businessId: string,
  expenseId: string,
  input: ExpenseLedgerInput,
  supabase: SupabaseClient
) {
  if (!isUuid(expenseId)) {
    return { ok: false as const, error: 'Invalid expense ID', status: 400 }
  }

  const prepared = await prepareExpenseLedgerData(input, businessId, supabase)
  if (!prepared.ok) {
    return { ok: false as const, error: prepared.error, status: prepared.status }
  }

  const { data, error } = await supabase.rpc('update_expense_transaction_v1', {
    payload: {
      ...prepared.data,
      expense_id: expenseId
    }
  })

  if (error) {
    if (error.message.includes('EXPENSE_NOT_FOUND')) {
      return { ok: false as const, error: 'Expense not found', status: 404 }
    }
    if (error.message.includes('EXPENSE_ALREADY_PAID')) {
      return {
        ok: false as const,
        error: 'Pengeluaran tidak dapat diubah karena statusnya sudah lunas. Silakan batalkan transaksi jika ingin mengubah.',
        status: 400
      }
    }
    if (error.message.includes('EXPENSE_HAS_PAYMENTS')) {
      return {
        ok: false as const,
        error: 'Pengeluaran tidak dapat diubah karena sudah memiliki riwayat pembayaran cicilan. Silakan hapus pembayaran cicilan terlebih dahulu.',
        status: 400
      }
    }
    return { ok: false as const, error: `Failed to update expense: ${error.message}`, status: 500 }
  }

  return { ok: true as const, data }
}
