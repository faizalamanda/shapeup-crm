import { getApiContext } from '@/lib/apiContext'
import { resolveGuestCustomerId } from '@/lib/guestCustomer'
import { isUuid } from '@/lib/utils'
import { NextResponse } from 'next/server'

// GET /api/pos/customer-receivables?customer_id=...&business_id=...
// Fetches all unpaid/partial orders (POS & Invoice) for a specific registered customer in FIFO order.
export async function GET(req: Request) {
  try {
    const ctx = await getApiContext({ req })
    if (ctx.error) return ctx.error
    const { businessId, supabase, supabaseAdmin } = ctx
    const dbClient = supabaseAdmin || supabase

    const url = new URL(req.url)
    const customerId = url.searchParams.get('customer_id')

    if (!isUuid(customerId)) {
      return NextResponse.json({
        success: true,
        unpaidOrders: [],
        totalOutstanding: 0
      })
    }

    // Never expose accumulated unpaid bills on the shared Walk-in / Guest Customer
    const guestCustomerId = await resolveGuestCustomerId(businessId, supabaseAdmin).catch(() => null)
    if (guestCustomerId && customerId === guestCustomerId) {
      return NextResponse.json({
        success: true,
        unpaidOrders: [],
        totalOutstanding: 0
      })
    }

    const { data: rows, error } = await dbClient
      .from('orders')
      .select('id, order_number, order_date, created_at, grand_total, amount_paid, payment_status, status, source_platform')
      .eq('business_id', businessId)
      .eq('customer_id', customerId)
      .not('status', 'in', '("cancelled","pending")')
      .in('payment_status', ['unpaid', 'partial'])
      .order('order_date', { ascending: true })
      .order('created_at', { ascending: true })
      .limit(100)

    if (error) {
      return NextResponse.json({ error: error.message }, { status: 500 })
    }

    const unpaidOrders = (rows || [])
      .map((o: any) => {
        const grandTotal = Math.max(0, Math.round(Number(o.grand_total || 0)))
        const amountPaid = Math.max(0, Math.round(Number(o.amount_paid || 0)))
        const remainingBalance = Math.max(0, grandTotal - amountPaid)
        return {
          id: o.id,
          order_number: o.order_number || o.id,
          order_date: o.order_date || o.created_at,
          grand_total: grandTotal,
          amount_paid: amountPaid,
          remaining_balance: remainingBalance,
          payment_status: o.payment_status || 'unpaid',
          source_platform: o.source_platform || 'POS'
        }
      })
      .filter((o) => o.remaining_balance > 0)

    const totalOutstanding = unpaidOrders.reduce((sum, o) => sum + o.remaining_balance, 0)

    return NextResponse.json({
      success: true,
      unpaidOrders,
      totalOutstanding
    })
  } catch (err: any) {
    console.error('[POS Customer Receivables] Error:', err)
    return NextResponse.json({ error: err.message || 'Internal server error' }, { status: 500 })
  }
}

