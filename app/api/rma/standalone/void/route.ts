import { NextResponse } from 'next/server'
import { getApiContext } from '@/lib/apiContext'
import { ReturnError } from '@/lib/pos/returns/types'
import { isUuid } from '@/lib/utils'
import { voidStandaloneReturnService } from '@/lib/rma/standaloneService'

export const preferredRegion = 'sin1'

export async function POST(req: Request) {
  try {
    const body = await req.json().catch(() => null)
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'Payload JSON tidak valid.' }, { status: 400 })
    }

    const requestedBusinessId =
      typeof body.business_id === 'string' ? body.business_id : undefined
    const ctx = await getApiContext({ req, requestedBusinessId })
    if (ctx.error) return ctx.error
    const { businessId, user, supabaseAdmin } = ctx

    if (!isUuid(body.rma_id)) {
      return NextResponse.json({ error: 'rma_id tidak valid.' }, { status: 400 })
    }

    const result = await voidStandaloneReturnService(
      {
        businessId,
        actorId: user.id,
        rmaId: body.rma_id,
        voidReason: String(body.void_reason || '')
      },
      supabaseAdmin
    )

    return NextResponse.json(result)
  } catch (err: unknown) {
    if (err instanceof ReturnError) {
      return NextResponse.json(
        { error: err.message, code: err.code },
        { status: err.status }
      )
    }
    const msg = err instanceof Error ? err.message : 'Gagal membatalkan Retur Mandiri.'
    return NextResponse.json({ error: msg }, { status: 500 })
  }
}
