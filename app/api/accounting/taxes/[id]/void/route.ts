import { NextResponse } from 'next/server'
import { getApiContext } from '@/lib/apiContext'
import { postJournalTransaction } from '@/lib/journalHelper'
import { isUuid } from '@/lib/utils'

export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params
    if (!isUuid(id)) {
      return NextResponse.json({ error: 'ID setoran pajak tidak valid' }, { status: 400 })
    }

    const body = await req.json().catch(() => null)
    const reqBizId = typeof body?.business_id === 'string' ? body.business_id : undefined
    const ctx = await getApiContext({ req, requestedBusinessId: reqBizId })
    if (ctx.error) return ctx.error
    const { user, businessId, supabaseAdmin } = ctx

    const voidReason = String(body?.void_reason || '').trim()
    if (voidReason.length < 5) {
      return NextResponse.json(
        { error: 'Alasan pembatalan (void) wajib diisi minimal 5 karakter' },
        { status: 400 }
      )
    }

    const { data: existing, error: fetchErr } = await supabaseAdmin
      .from('tax_payments')
      .select('*')
      .eq('id', id)
      .eq('business_id', businessId)
      .maybeSingle()

    if (fetchErr || !existing) {
      return NextResponse.json({ error: 'Catatan setoran pajak tidak ditemukan' }, { status: 404 })
    }

    if (existing.status === 'voided') {
      return NextResponse.json({ error: 'Setoran pajak ini sudah dibatalkan (void)' }, { status: 400 })
    }

    let reversalTxId: string | null = null
    if (existing.transaction_id) {
      const { data: origTx, error: txErr } = await supabaseAdmin
        .from('transactions')
        .select('id, date, description, journal_lines(*)')
        .eq('id', existing.transaction_id)
        .eq('business_id', businessId)
        .maybeSingle()

      if (txErr) throw txErr

      if (origTx && Array.isArray(origTx.journal_lines) && origTx.journal_lines.length > 0) {
        // PSAK 225 Same-Date Reversal Principle
        const reversalLines = origTx.journal_lines.map((line: any) => ({
          account_id: line.account_id,
          debit: Number(line.credit) || 0,
          credit: Number(line.debit) || 0
        }))

        const reversalDesc = `Void ${existing.document_number} (${existing.tax_name}): ${voidReason}`
        const revRes = await postJournalTransaction(
          businessId,
          null,
          origTx.date,
          reversalDesc,
          reversalLines,
          supabaseAdmin,
          true
        )
        reversalTxId = revRes.transactionId || null
      }
    }

    const { data: updated, error: updErr } = await supabaseAdmin
      .from('tax_payments')
      .update({
        status: 'voided',
        void_reason: voidReason,
        voided_at: new Date().toISOString(),
        voided_by: user.id,
        reversal_transaction_id: reversalTxId,
        updated_at: new Date().toISOString()
      })
      .eq('id', id)
      .eq('business_id', businessId)
      .select('*')
      .single()

    if (updErr) throw updErr

    return NextResponse.json({ success: true, payment: updated })
  } catch (err: any) {
    console.error('POST /api/accounting/taxes/[id]/void error:', err)
    return NextResponse.json(
      { error: err.message || 'Gagal membatalkan setoran pajak' },
      { status: 500 }
    )
  }
}

