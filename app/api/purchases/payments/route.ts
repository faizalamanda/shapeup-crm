import { getApiContext } from '@/lib/apiContext'
import { ensureExpenseAccounts } from '@/lib/expenseLedger'
import { canAccessPath, canVoidPurchasePayment } from '@/lib/permissions'
import { validateBalancedJournalLines } from '@/lib/taxEngine'
import { isUuid } from '@/lib/utils'
import type { SupabaseClient } from '@supabase/supabase-js'
import { NextResponse } from 'next/server'

export const preferredRegion = 'sin1'

// In-memory 30s RBAC cache for zero-latency permission verification
const rbacCache = new Map<
  string,
  { role: string | null; permissions: string[]; isOwner: boolean; expiresAt: number }
>()

async function resolveUserBusinessRbac(
  supabaseAdmin: SupabaseClient,
  userId: string,
  businessId: string
): Promise<{ role: string | null; permissions: string[]; isOwner: boolean }> {
  const key = `${userId}:${businessId}`
  const cached = rbacCache.get(key)
  if (cached && cached.expiresAt > Date.now()) {
    return { role: cached.role, permissions: cached.permissions, isOwner: cached.isOwner }
  }

  const [bizRes, staffRes] = await Promise.all([
    supabaseAdmin.from('businesses').select('owner_id').eq('id', businessId).maybeSingle(),
    supabaseAdmin
      .from('business_staff')
      .select('role, permissions')
      .eq('business_id', businessId)
      .eq('profile_id', userId)
      .maybeSingle()
  ])

  const isOwner = bizRes.data?.owner_id === userId
  const role = isOwner ? 'admin' : (staffRes.data?.role ?? null)
  const permissions: string[] = isOwner
    ? ['full_access']
    : Array.isArray(staffRes.data?.permissions)
      ? staffRes.data.permissions
      : []

  rbacCache.set(key, { role, permissions, isOwner, expiresAt: Date.now() + 30_000 })
  return { role, permissions, isOwner }
}

function getTodayDate(timezone?: string | null): string {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone || 'Asia/Jakarta',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(new Date())
  } catch {
    return new Date().toISOString().slice(0, 10)
  }
}

export async function GET(req: Request) {
  const { searchParams } = new URL(req.url)
  const reqBizId = searchParams.get('business_id') || undefined
  const ctx = await getApiContext({ req, requestedBusinessId: reqBizId })
  if (ctx.error) return ctx.error

  const { user, businessId, supabase, supabaseAdmin } = ctx
  const rbac = await resolveUserBusinessRbac(supabaseAdmin, user.id, businessId)
  if (!canAccessPath('/purchases/payments', { ...rbac, email: user.email })) {
    return NextResponse.json({ error: 'Anda tidak memiliki izin mengakses Pembayaran Pembelian' }, { status: 403 })
  }

  const mode = searchParams.get('mode') || 'list'
  const supplierFilter = searchParams.get('supplier_id') || ''
  const validSupplierId = isUuid(supplierFilter) ? supplierFilter : null

  try {
    // ── MODE 1: Unpaid bills grouped by vendor (or single vendor bills for payment form) ──
    if (mode === 'unpaid_by_vendor') {
      let purchasesQuery = supabase
        .from('purchases')
        .select(
          `id, purchase_number, supplier_reference, supplier_id, date, due_date,
           grand_total, amount_paid, returned_payable_amount, payment_status,
           document_status, receipt_status,
           suppliers:supplier_id ( id, name, phone )`
        )
        .eq('business_id', businessId)
        .eq('document_status', 'ordered')
        .in('payment_status', ['unpaid', 'partial'])
        .order('due_date', { ascending: true, nullsFirst: false })
        .order('date', { ascending: true })
        .limit(1000)

      if (validSupplierId) {
        purchasesQuery = purchasesQuery.eq('supplier_id', validSupplierId)
      }

      const [bizRes, purchasesRes, glRes, creditsRes, contactsRes] = await Promise.all([
        supabase.from('businesses').select('timezone').eq('id', businessId).maybeSingle(),
        purchasesQuery,
        supabase
          .from('v_purchase_ledger_balances')
          .select('purchase_id, gl_payable_balance')
          .eq('business_id', businessId),
        supabase
          .from('supplier_credits')
          .select('contact_id, balance')
          .eq('business_id', businessId)
          .gt('balance', 0),
        supabase
          .from('contacts')
          .select('id, legacy_supplier_id')
          .eq('business_id', businessId)
          .not('legacy_supplier_id', 'is', null)
      ])

      if (purchasesRes.error) {
        return NextResponse.json({ error: purchasesRes.error.message }, { status: 500 })
      }

      const today = getTodayDate(bizRes.data?.timezone)
      const glMap = new Map<string, number>()
      for (const row of glRes.data || []) {
        glMap.set(row.purchase_id, Number(row.gl_payable_balance || 0))
      }

      const contactBySupplier = new Map<string, string>()
      for (const c of contactsRes.data || []) {
        if (c.legacy_supplier_id) contactBySupplier.set(c.legacy_supplier_id, c.id)
      }

      const creditByContact = new Map<string, number>()
      for (const cr of creditsRes.data || []) {
        creditByContact.set(cr.contact_id, Number(cr.balance || 0))
      }

      const bills = (purchasesRes.data || [])
        .map((p: any) => {
          const docRemaining = Math.max(
            0,
            Math.round(Number(p.grand_total || 0)) -
              Math.round(Number(p.amount_paid || 0)) -
              Math.round(Number(p.returned_payable_amount || 0))
          )
          const glBal = glMap.has(p.id) ? Math.max(0, Math.round(glMap.get(p.id)!)) : docRemaining
          const remaining = docRemaining > 0 ? Math.min(docRemaining, Math.max(docRemaining, glBal)) : 0
          const isOverdue = Boolean(p.due_date && p.due_date < today && remaining > 0)
          return {
            id: p.id as string,
            purchase_number: p.purchase_number as string,
            supplier_reference: (p.supplier_reference || null) as string | null,
            supplier_id: (p.supplier_id || null) as string | null,
            supplier_name: p.suppliers?.name || 'Tanpa Pemasok',
            supplier_phone: p.suppliers?.phone || null,
            date: p.date as string,
            due_date: (p.due_date || null) as string | null,
            grand_total: Math.round(Number(p.grand_total || 0)),
            amount_paid: Math.round(Number(p.amount_paid || 0)),
            returned_payable_amount: Math.round(Number(p.returned_payable_amount || 0)),
            remaining,
            payment_status: p.payment_status as 'unpaid' | 'partial',
            receipt_status: (p.receipt_status || 'full') as string,
            is_overdue: isOverdue
          }
        })
        .filter(b => b.remaining > 0)

      // Group by supplier
      const vendorMap = new Map<
        string,
        {
          supplier_id: string | null
          contact_id: string | null
          supplier_name: string
          supplier_phone: string | null
          bill_count: number
          overdue_count: number
          total_remaining: number
          overdue_amount: number
          nearest_due_date: string | null
          supplier_credit_balance: number
          bills: typeof bills
        }
      >()

      for (const b of bills) {
        const key = b.supplier_id || '__no_supplier__'
        const contactId = b.supplier_id ? contactBySupplier.get(b.supplier_id) || null : null
        const creditBal = contactId ? creditByContact.get(contactId) || 0 : 0
        const existing = vendorMap.get(key)
        if (!existing) {
          vendorMap.set(key, {
            supplier_id: b.supplier_id,
            contact_id: contactId,
            supplier_name: b.supplier_name,
            supplier_phone: b.supplier_phone,
            bill_count: 1,
            overdue_count: b.is_overdue ? 1 : 0,
            total_remaining: b.remaining,
            overdue_amount: b.is_overdue ? b.remaining : 0,
            nearest_due_date: b.due_date,
            supplier_credit_balance: creditBal,
            bills: [b]
          })
        } else {
          existing.bill_count += 1
          if (b.is_overdue) {
            existing.overdue_count += 1
            existing.overdue_amount += b.remaining
          }
          existing.total_remaining += b.remaining
          if (b.due_date && (!existing.nearest_due_date || b.due_date < existing.nearest_due_date)) {
            existing.nearest_due_date = b.due_date
          }
          existing.bills.push(b)
        }
      }

      const vendors = Array.from(vendorMap.values()).sort((a, b) => {
        if (b.overdue_amount !== a.overdue_amount) return b.overdue_amount - a.overdue_amount
        return b.total_remaining - a.total_remaining
      })

      const selectedContactId = validSupplierId ? contactBySupplier.get(validSupplierId) || null : null
      const selectedCreditBalance = selectedContactId ? creditByContact.get(selectedContactId) || 0 : 0

      return NextResponse.json({
        today,
        vendors,
        bills,
        supplier_credit: validSupplierId
          ? { contact_id: selectedContactId, balance: selectedCreditBalance }
          : undefined
      })
    }

    // ── MODE 2: Payment History List (Batches + Legacy Single Rows) ──
    const rawPage = parseInt(searchParams.get('page') || '1', 10)
    const rawLimit = parseInt(searchParams.get('limit') || '25', 10)
    const page = Number.isFinite(rawPage) && rawPage > 0 ? rawPage : 1
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 100) : 25
    const statusFilter = searchParams.get('status') || 'all'
    const search = (searchParams.get('search') || '').replace(/[,()]/g, '').trim().toLowerCase()
    const dateFrom = searchParams.get('dateFrom') || ''
    const dateTo = searchParams.get('dateTo') || ''
    const includeSummary = searchParams.get('includeSummary') === '1'

    let batchesQuery = supabase
      .from('purchase_payment_batches')
      .select(
        `id, business_id, payment_number, supplier_id, contact_id, date,
         payment_method_account_id, is_supplier_credit, total_amount, total_write_off,
         reference_number, attachment_url, notes, status, voided_at, void_reason, created_at,
         suppliers:supplier_id ( id, name, phone )`
      )
      .eq('business_id', businessId)
      .order('date', { ascending: false })
      .order('created_at', { ascending: false })
      .limit(500)

    if (validSupplierId) batchesQuery = batchesQuery.eq('supplier_id', validSupplierId)
    if (dateFrom) batchesQuery = batchesQuery.gte('date', dateFrom)
    if (dateTo) batchesQuery = batchesQuery.lte('date', dateTo)

    let allPaymentsQuery = supabase
      .from('purchase_payments')
      .select(
        `id, business_id, purchase_id, batch_id, payment_number, transaction_id,
         reversal_transaction_id, date, amount, write_off_amount, payment_method_account_id,
         reference_number, attachment_url, notes, is_advance, is_supplier_credit,
         status, voided_at, void_reason, created_at,
         purchases:purchase_id ( id, purchase_number, supplier_id, date, due_date, grand_total, suppliers:supplier_id ( id, name, phone ) )`
      )
      .eq('business_id', businessId)
      .order('date', { ascending: false })
      .order('created_at', { ascending: false })
      .limit(1000)

    if (dateFrom) allPaymentsQuery = allPaymentsQuery.gte('date', dateFrom)
    if (dateTo) allPaymentsQuery = allPaymentsQuery.lte('date', dateTo)

    const accountsQuery = supabase
      .from('accounts')
      .select('id, code, name')
      .eq('business_id', businessId)

    const summaryPromises = includeSummary
      ? [
          supabase.from('businesses').select('timezone').eq('id', businessId).maybeSingle(),
          supabase
            .from('purchases')
            .select('id, grand_total, amount_paid, returned_payable_amount, due_date, payment_status')
            .eq('business_id', businessId)
            .eq('document_status', 'ordered')
            .in('payment_status', ['unpaid', 'partial']),
          supabase
            .from('supplier_credits')
            .select('balance')
            .eq('business_id', businessId)
            .gt('balance', 0),
          supabase
            .from('v_purchase_ledger_balances')
            .select('purchase_id, gl_payable_balance')
            .eq('business_id', businessId)
        ]
      : []

    const [batchesRes, paymentsRes, accountsRes, ...summaryResults] = await Promise.all([
      batchesQuery,
      allPaymentsQuery,
      accountsQuery,
      ...summaryPromises
    ])

    // Graceful fallback if migration hasn't been applied yet
    const batchesMissing = Boolean(batchesRes.error && batchesRes.error.code === '42P01')
    if (batchesRes.error && !batchesMissing) {
      return NextResponse.json({ error: batchesRes.error.message }, { status: 500 })
    }
    if (paymentsRes.error) {
      return NextResponse.json({ error: paymentsRes.error.message }, { status: 500 })
    }

    const accountMapById = new Map<string, { code: string; name: string }>()
    for (const acc of accountsRes.data || []) {
      accountMapById.set(acc.id, { code: acc.code, name: acc.name })
    }

    const batchRows: any[] = batchesMissing ? [] : batchesRes.data || []
    const payRows: any[] = paymentsRes.data || []

    // Group child payments by batch_id
    const paymentsByBatch = new Map<string, any[]>()
    const legacyRows: any[] = []
    for (const p of payRows) {
      if (p.batch_id) {
        const arr = paymentsByBatch.get(p.batch_id) || []
        arr.push(p)
        paymentsByBatch.set(p.batch_id, arr)
      } else {
        if (validSupplierId && p.purchases?.supplier_id !== validSupplierId) continue
        legacyRows.push(p)
      }
    }

    const normalizeAllocation = (p: any) => ({
      id: p.id as string,
      purchase_id: p.purchase_id as string,
      purchase_number: (p.purchases?.purchase_number || '-') as string,
      purchase_date: (p.purchases?.date || null) as string | null,
      purchase_grand_total: Math.round(Number(p.purchases?.grand_total || 0)),
      transaction_id: (p.transaction_id || null) as string | null,
      reversal_transaction_id: (p.reversal_transaction_id || null) as string | null,
      amount: Math.round(Number(p.amount || 0)),
      write_off_amount: Math.round(Number(p.write_off_amount || 0)),
      is_advance: Boolean(p.is_advance),
      is_supplier_credit: Boolean(p.is_supplier_credit),
      status: (p.status || 'posted') as 'posted' | 'void',
      voided_at: (p.voided_at || null) as string | null,
      void_reason: (p.void_reason || null) as string | null
    })

    const combined: any[] = []

    for (const b of batchRows) {
      const allocs = (paymentsByBatch.get(b.id) || []).map(normalizeAllocation)
      const activeAmount = allocs
        .filter(a => a.status !== 'void')
        .reduce((s, a) => s + a.amount, 0)
      const voidedAmount = allocs
        .filter(a => a.status === 'void')
        .reduce((s, a) => s + a.amount, 0)
      const accInfo = b.payment_method_account_id ? accountMapById.get(b.payment_method_account_id) : undefined
      combined.push({
        id: b.id,
        record_type: 'batch' as const,
        payment_number: b.payment_number,
        supplier_id: b.supplier_id || null,
        supplier_name: b.suppliers?.name || 'Tanpa Pemasok',
        supplier_phone: b.suppliers?.phone || null,
        date: b.date,
        payment_method_account_id: b.payment_method_account_id || null,
        account_code: accInfo?.code || null,
        account_name: b.is_supplier_credit
          ? 'Kredit Pemasok (105200)'
          : accInfo?.name || 'Kas / Bank',
        is_supplier_credit: Boolean(b.is_supplier_credit),
        total_amount: Math.round(Number(b.total_amount || 0)),
        active_amount: activeAmount,
        voided_amount: voidedAmount,
        total_write_off: Math.round(Number(b.total_write_off || 0)),
        reference_number: b.reference_number || null,
        attachment_url: b.attachment_url || null,
        notes: b.notes || null,
        status: b.status as 'posted' | 'partial_void' | 'void',
        voided_at: b.voided_at || null,
        void_reason: b.void_reason || null,
        created_at: b.created_at,
        allocations: allocs
      })
    }

    for (const p of legacyRows) {
      const alloc = normalizeAllocation(p)
      const st = (p.status || 'posted') as 'posted' | 'void'
      const accInfo = p.payment_method_account_id ? accountMapById.get(p.payment_method_account_id) : undefined
      combined.push({
        id: p.id,
        record_type: 'single' as const,
        payment_number: p.payment_number || `PAY-${String(p.id).slice(0, 8).toUpperCase()}`,
        supplier_id: p.purchases?.supplier_id || null,
        supplier_name: p.purchases?.suppliers?.name || 'Tanpa Pemasok',
        supplier_phone: p.purchases?.suppliers?.phone || null,
        date: p.date,
        payment_method_account_id: p.payment_method_account_id || null,
        account_code: accInfo?.code || null,
        account_name: p.is_supplier_credit
          ? 'Kredit Pemasok (105200)'
          : accInfo?.name || 'Kas / Bank',
        is_supplier_credit: Boolean(p.is_supplier_credit),
        total_amount: alloc.amount,
        active_amount: st === 'void' ? 0 : alloc.amount,
        voided_amount: st === 'void' ? alloc.amount : 0,
        total_write_off: alloc.write_off_amount,
        reference_number: p.reference_number || null,
        attachment_url: p.attachment_url || null,
        notes: p.notes || null,
        status: st,
        voided_at: p.voided_at || null,
        void_reason: p.void_reason || null,
        created_at: p.created_at,
        allocations: [alloc]
      })
    }

    // Sort newest first
    combined.sort((a, b) => {
      if (a.date !== b.date) return b.date.localeCompare(a.date)
      return String(b.created_at || '').localeCompare(String(a.created_at || ''))
    })

    // Filter status & search
    const filtered = combined.filter(item => {
      if (statusFilter === 'posted' && item.status !== 'posted') return false
      if (statusFilter === 'partial_void' && item.status !== 'partial_void') return false
      if (statusFilter === 'void' && item.status !== 'void') return false
      if (statusFilter === 'credit' && !item.is_supplier_credit) return false
      if (search) {
        const hay = [
          item.payment_number,
          item.supplier_name,
          item.reference_number || '',
          item.notes || '',
          item.account_name,
          ...item.allocations.map((a: any) => a.purchase_number)
        ]
          .join(' ')
          .toLowerCase()
        if (!hay.includes(search)) return false
      }
      return true
    })

    const totalCount = filtered.length
    const start = (page - 1) * limit
    const paginated = filtered.slice(start, start + limit)

    let summary:
      | {
          paidThisMonth: number
          totalPayable: number
          overdueAmount: number
          overdueCount: number
          totalSupplierCredit: number
        }
      | undefined

    if (includeSummary) {
      const bizRes = summaryResults[0] as any
      const unpaidRes = summaryResults[1] as any
      const creditsRes = summaryResults[2] as any
      const glSummaryRes = summaryResults[3] as any
      const today = getTodayDate(bizRes?.data?.timezone)
      const monthPrefix = today.slice(0, 7)

      const glSummaryMap = new Map<string, number>()
      for (const row of glSummaryRes?.data || []) {
        glSummaryMap.set(row.purchase_id, Math.max(0, Math.round(Number(row.gl_payable_balance || 0))))
      }

      let paidThisMonth = 0
      for (const p of payRows) {
        if ((p.status || 'posted') !== 'posted') continue
        if (p.is_supplier_credit) continue
        if (String(p.date || '').startsWith(monthPrefix)) {
          paidThisMonth += Math.round(Number(p.amount || 0))
        }
      }

      let totalPayable = 0
      let overdueAmount = 0
      let overdueCount = 0
      for (const u of unpaidRes?.data || []) {
        const docRem = Math.max(
          0,
          Math.round(Number(u.grand_total || 0)) -
            Math.round(Number(u.amount_paid || 0)) -
            Math.round(Number(u.returned_payable_amount || 0))
        )
        const rem = glSummaryMap.has(u.id) ? glSummaryMap.get(u.id)! : docRem
        if (rem <= 0) continue
        totalPayable += rem
        if (u.due_date && u.due_date < today) {
          overdueAmount += rem
          overdueCount += 1
        }
      }

      const totalSupplierCredit = (creditsRes?.data || []).reduce(
        (s: number, c: any) => s + Math.round(Number(c.balance || 0)),
        0
      )

      summary = {
        paidThisMonth,
        totalPayable,
        overdueAmount,
        overdueCount,
        totalSupplierCredit
      }
    }

    return NextResponse.json({
      data: paginated,
      totalCount,
      page,
      limit,
      canVoid: canVoidPurchasePayment({ ...rbac, email: user.email }),
      ...(summary ? { summary } : {})
    })
  } catch (err: unknown) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Gagal memuat pembayaran pembelian' },
      { status: 500 }
    )
  }
}

export async function POST(req: Request) {
  const body = await req.json().catch(() => null)
  if (!body || typeof body !== 'object') {
    return NextResponse.json({ error: 'Payload JSON tidak valid atau kosong' }, { status: 400 })
  }

  const reqBizId = typeof body.business_id === 'string' ? body.business_id : undefined
  const ctx = await getApiContext({ req, requestedBusinessId: reqBizId })
  if (ctx.error) return ctx.error

  const { user, businessId, supabase, supabaseAdmin } = ctx
  const rbac = await resolveUserBusinessRbac(supabaseAdmin, user.id, businessId)
  if (!canAccessPath('/purchases/payments', { ...rbac, email: user.email })) {
    return NextResponse.json({ error: 'Anda tidak memiliki izin mencatat pembayaran pembelian' }, { status: 403 })
  }

  try {
    const {
      supplier_id,
      contact_id,
      date,
      payment_method_account_id,
      use_supplier_credit = false,
      reference_number,
      attachment_url,
      notes,
      idempotency_key,
      payment_number,
      allocations
    } = body

    const isCredit = Boolean(use_supplier_credit)
    if (!date || typeof date !== 'string') {
      return NextResponse.json({ error: 'Tanggal pembayaran wajib diisi' }, { status: 400 })
    }
    if (!isCredit && !isUuid(payment_method_account_id)) {
      return NextResponse.json({ error: 'Akun Kas/Bank pembayaran wajib dipilih' }, { status: 400 })
    }
    if (!Array.isArray(allocations) || allocations.length === 0) {
      return NextResponse.json({ error: 'Pilih minimal 1 faktur untuk dibayar' }, { status: 400 })
    }

    const accountMap = await ensureExpenseAccounts(businessId, supabase)
    const accHutang = accountMap['201000']
    if (!accHutang) {
      return NextResponse.json({ error: 'Akun Hutang Usaha (201000) tidak ditemukan' }, { status: 500 })
    }
    const accSupplierCredit = accountMap['105200'] || accHutang
    const effectiveCreditAccountId = isCredit ? accSupplierCredit : payment_method_account_id

    const preparedAllocations: {
      purchase_id: string
      amount: number
      write_off_amount: number
      write_off_account_id: string | null
      journal_lines: { account_id: string; debit: number; credit: number }[]
    }[] = []

    const seenPurchaseIds = new Set<string>()
    for (const raw of allocations) {
      if (!raw || !isUuid(raw.purchase_id)) {
        return NextResponse.json({ error: 'ID faktur pada alokasi tidak valid' }, { status: 400 })
      }
      if (seenPurchaseIds.has(raw.purchase_id)) {
        return NextResponse.json({ error: 'Terdapat duplikasi faktur dalam satu pembayaran' }, { status: 400 })
      }
      seenPurchaseIds.add(raw.purchase_id)

      const numAmount = Math.round(Number(raw.amount) || 0)
      const numWriteOff = isCredit ? 0 : Math.round(Number(raw.write_off_amount) || 0)
      const woAccountId = isUuid(raw.write_off_account_id) ? raw.write_off_account_id : null

      if (!Number.isFinite(numAmount) || numAmount <= 0) {
        return NextResponse.json({ error: 'Nominal pembayaran tiap faktur harus lebih dari 0' }, { status: 400 })
      }
      if (numWriteOff !== 0 && !woAccountId) {
        return NextResponse.json({ error: 'Akun selisih/write-off wajib dipilih jika ada selisih' }, { status: 400 })
      }

      const totalDebtCleared = numAmount + numWriteOff
      const journalLines: { account_id: string; debit: number; credit: number }[] = [
        { account_id: accHutang, debit: totalDebtCleared, credit: 0 },
        { account_id: effectiveCreditAccountId, debit: 0, credit: numAmount }
      ]

      if (numWriteOff !== 0 && woAccountId) {
        if (numWriteOff > 0) {
          journalLines.push({ account_id: woAccountId, debit: 0, credit: numWriteOff })
        } else {
          journalLines.push({ account_id: woAccountId, debit: Math.abs(numWriteOff), credit: 0 })
        }
      }

      const balanceCheck = validateBalancedJournalLines(journalLines)
      if (!balanceCheck.balanced) {
        return NextResponse.json(
          { error: `Jurnal pembayaran tidak seimbang (selisih Rp ${balanceCheck.diff})` },
          { status: 400 }
        )
      }

      preparedAllocations.push({
        purchase_id: raw.purchase_id,
        amount: numAmount,
        write_off_amount: numWriteOff,
        write_off_account_id: woAccountId,
        journal_lines: journalLines
      })
    }

    const { data: rpcRes, error: rpcErr } = await supabase.rpc('pay_purchases_batch_v1', {
      payload: {
        business_id: businessId,
        supplier_id: isUuid(supplier_id) ? supplier_id : null,
        contact_id: isUuid(contact_id) ? contact_id : null,
        date,
        payment_method_account_id: effectiveCreditAccountId,
        use_supplier_credit: isCredit,
        reference_number: typeof reference_number === 'string' && reference_number.trim() ? reference_number.trim() : null,
        attachment_url: typeof attachment_url === 'string' && attachment_url.trim() ? attachment_url.trim() : null,
        notes: typeof notes === 'string' && notes.trim() ? notes.trim() : null,
        idempotency_key: typeof idempotency_key === 'string' && idempotency_key.trim() ? idempotency_key.trim() : null,
        payment_number: typeof payment_number === 'string' && payment_number.trim() ? payment_number.trim() : null,
        allocations: preparedAllocations
      }
    })

    if (rpcErr) {
      return NextResponse.json({ error: rpcErr.message }, { status: 400 })
    }

    return NextResponse.json(rpcRes)
  } catch (err: unknown) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Gagal menyimpan pembayaran pembelian' },
      { status: 500 }
    )
  }
}
