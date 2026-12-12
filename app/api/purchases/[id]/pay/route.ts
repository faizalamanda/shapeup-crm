import { getApiContext } from '@/lib/apiContext'
import { ensureExpenseAccounts } from '@/lib/expenseLedger'
import { validateBalancedJournalLines } from '@/lib/taxEngine'
import { isUuid } from '@/lib/utils'
import { NextResponse } from 'next/server'

export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const body = await req.json().catch(() => null)
  if (!body || typeof body !== 'object') {
    return NextResponse.json({ error: 'Payload JSON tidak valid atau kosong' }, { status: 400 })
  }

  const reqBizId = typeof body.business_id === 'string' ? body.business_id : undefined
  const ctx = await getApiContext({ req, requestedBusinessId: reqBizId })
  if (ctx.error) return ctx.error
  const { businessId, supabase } = ctx

  try {
    const { id } = await params
    if (!isUuid(id)) {
      return NextResponse.json({ error: 'ID pembelian tidak valid' }, { status: 400 })
    }

    const {
      amount,
      payment_method_account_id,
      date,
      write_off_amount = 0,
      write_off_account_id,
      notes,
      attachment_url,
      use_supplier_credit = false,
      contact_id
    } = body

    const isCreditRedeem = Boolean(use_supplier_credit)
    if (amount === undefined || (!isCreditRedeem && !isUuid(payment_method_account_id)) || typeof date !== 'string' || !date) {
      return NextResponse.json({ error: 'Field wajib belum lengkap' }, { status: 400 })
    }

    const numAmount = Math.round(Number(amount) || 0)
    const numWriteOff = isCreditRedeem ? 0 : Math.round(Number(write_off_amount) || 0)

    if (!Number.isFinite(numAmount) || numAmount <= 0) {
      return NextResponse.json({ error: 'Nominal pembayaran tidak valid' }, { status: 400 })
    }

    const accountMap = await ensureExpenseAccounts(businessId, supabase)
    const accHutang = accountMap['201000']
    if (!accHutang) {
      return NextResponse.json({ error: 'Akun Hutang Usaha (201000) tidak ditemukan' }, { status: 500 })
    }

    if (isCreditRedeem) {
      const accSupplierCredit = accountMap['105200'] || accHutang
      const creditJournalLines = [
        { account_id: accHutang, debit: numAmount, credit: 0 },
        { account_id: accSupplierCredit, debit: 0, credit: numAmount }
      ]
      const creditCheck = validateBalancedJournalLines(creditJournalLines)
      if (!creditCheck.balanced) {
        return NextResponse.json({ error: `Jurnal kredit tidak seimbang (selisih Rp ${creditCheck.diff})` }, { status: 400 })
      }
      const { data: creditRes, error: creditErr } = await supabase.rpc('redeem_supplier_credit_v1', {
        payload: {
          business_id: businessId,
          purchase_id: id,
          contact_id: isUuid(contact_id) ? contact_id : null,
          amount: numAmount,
          date,
          credit_account_id: accSupplierCredit,
          notes: typeof notes === 'string' && notes.trim() ? notes.trim() : null,
          journal_lines: creditJournalLines
        }
      })
      if (creditErr) {
        return NextResponse.json({ error: creditErr.message }, { status: 400 })
      }
      return NextResponse.json(creditRes)
    }

    const writeOffAccountId = isUuid(write_off_account_id) ? write_off_account_id : null
    if (numWriteOff !== 0 && !writeOffAccountId) {
      return NextResponse.json({ error: 'Akun write-off wajib dipilih jika ada selisih' }, { status: 400 })
    }

    const totalDebtCleared = numAmount + numWriteOff
    const journalLines = [
      { account_id: accHutang, debit: totalDebtCleared, credit: 0 },
      { account_id: payment_method_account_id, debit: 0, credit: numAmount }
    ]

    if (numWriteOff !== 0 && writeOffAccountId) {
      if (numWriteOff > 0) {
        journalLines.push({ account_id: writeOffAccountId, debit: 0, credit: numWriteOff })
      } else {
        journalLines.push({ account_id: writeOffAccountId, debit: Math.abs(numWriteOff), credit: 0 })
      }
    }

    const balanceCheck = validateBalancedJournalLines(journalLines)
    if (!balanceCheck.balanced) {
      return NextResponse.json({ error: `Jurnal pembayaran tidak seimbang (selisih Rp ${balanceCheck.diff})` }, { status: 400 })
    }

    const { data: rpcRes, error: rpcErr } = await supabase.rpc('pay_purchase_v1', {
      payload: {
        business_id: businessId,
        purchase_id: id,
        amount: numAmount,
        payment_method_account_id,
        date,
        write_off_amount: numWriteOff,
        write_off_account_id: writeOffAccountId,
        notes: typeof notes === 'string' && notes.trim() ? notes.trim() : null,
        attachment_url: typeof attachment_url === 'string' && attachment_url.trim() ? attachment_url.trim() : null,
        journal_lines: journalLines
      }
    })

    if (rpcErr) {
      return NextResponse.json({ error: rpcErr.message }, { status: 400 })
    }

    return NextResponse.json(rpcRes)
  } catch (err: unknown) {
    return NextResponse.json({ error: err instanceof Error ? err.message : 'Internal server error' }, { status: 500 })
  }
}
