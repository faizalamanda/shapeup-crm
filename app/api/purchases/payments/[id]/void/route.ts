import { getApiContext } from '@/lib/apiContext'
import { canVoidPurchasePayment } from '@/lib/permissions'
import { isUuid } from '@/lib/utils'
import { NextResponse } from 'next/server'

export const preferredRegion = 'sin1'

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

  const { user, businessId, supabase, supabaseAdmin } = ctx

  try {
    const { id } = await params
    if (!isUuid(id)) {
      return NextResponse.json({ error: 'ID pembayaran tidak valid' }, { status: 400 })
    }

    // Server-side RBAC verification (Owner, Admin, manage_bills, or view_financials_no_salary)
    const [bizRes, staffRes] = await Promise.all([
      supabaseAdmin.from('businesses').select('owner_id').eq('id', businessId).maybeSingle(),
      supabaseAdmin
        .from('business_staff')
        .select('role, permissions')
        .eq('business_id', businessId)
        .eq('profile_id', user.id)
        .maybeSingle()
    ])

    const isOwner = bizRes.data?.owner_id === user.id
    const role = isOwner ? 'admin' : (staffRes.data?.role ?? null)
    const permissions: string[] = isOwner
      ? ['full_access']
      : Array.isArray(staffRes.data?.permissions)
        ? staffRes.data.permissions
        : []

    if (!canVoidPurchasePayment({ role, permissions, isOwner, email: user.email })) {
      return NextResponse.json(
        { error: 'Hanya Owner, Admin, atau staf Keuangan/Tagihan yang dapat membatalkan (void) pembayaran.' },
        { status: 403 }
      )
    }

    const targetType = body.target_type === 'batch' ? 'batch' : 'payment'
    const reason = typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : 'Dibatalkan pengguna'
    const reversalDate = typeof body.reversal_date === 'string' && body.reversal_date ? body.reversal_date : null

    const { data: rpcRes, error: rpcErr } = await supabase.rpc('void_purchase_payment_v1', {
      payload: {
        business_id: businessId,
        payment_id: targetType === 'payment' ? id : null,
        batch_id: targetType === 'batch' ? id : null,
        reason,
        reversal_date: reversalDate
      }
    })

    if (rpcErr) {
      return NextResponse.json({ error: rpcErr.message }, { status: 400 })
    }

    return NextResponse.json(rpcRes)
  } catch (err: unknown) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Gagal membatalkan pembayaran' },
      { status: 500 }
    )
  }
}
