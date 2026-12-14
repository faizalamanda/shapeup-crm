import { getApiContext } from '@/lib/apiContext'
import { getActivePaymentAccounts, getOrCreateDefaultAccounts, resolvePaymentAccountFromCOA } from '@/lib/accountHelper'
import { resolveOrCreateCustomer } from '@/lib/customerHelper'
import { recordOrderPayment, voidOrderPayment } from '@/lib/paymentLedger'
import { syncOrderToLedger } from '@/lib/orderLedger'
import { BusinessTaxRate, calculateInvoiceTaxes, TaxMode } from '@/lib/taxEngine'
import { getOrSeedBusinessTaxes } from '@/lib/taxServerHelper'
import { formatTransactionDate, getBusinessTimezone } from '@/lib/timeUtils'
import { isUuid } from '@/lib/utils'
import {
  invalidateInvoicesCache,
  getBusinessCustomInvoiceOptions,
  canonicalizeOption,
  STANDARD_INVOICE_CHANNELS,
  STANDARD_INVOICE_COURIERS
} from '../route'
import { NextResponse } from 'next/server'

export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params
    if (!isUuid(id)) {
      return NextResponse.json({ error: 'ID invoice tidak valid' }, { status: 400 })
    }

    const { searchParams } = new URL(req.url)
    const reqBizId = searchParams.get('business_id') || undefined
    const isSlim = searchParams.get('slim') === '1' || searchParams.get('slim') === 'true'

    const ctx = await getApiContext({ req, requestedBusinessId: reqBizId })
    if (ctx.error) return ctx.error
    const { businessId, supabaseAdmin } = ctx

    const { data: invoice, error: fetchErr } = await supabaseAdmin
      .from('orders')
      .select('*, customers(*)')
      .eq('id', id)
      .eq('business_id', businessId)
      .or('source_platform.eq.Invoice,raw_source_data->>is_invoice.eq.true,order_number.ilike.INV-%')
      .single()

    if (fetchErr || !invoice) {
      return NextResponse.json({ error: 'Invoice tidak ditemukan' }, { status: 404 })
    }

    if (isSlim) {
      const [paymentAccounts, customOptions, businessTaxes, bizRes] = await Promise.all([
        getActivePaymentAccounts(businessId, supabaseAdmin),
        getBusinessCustomInvoiceOptions(businessId, supabaseAdmin),
        getOrSeedBusinessTaxes(businessId, supabaseAdmin),
        supabaseAdmin
          .from('businesses')
          .select('default_tax_inclusive, is_pkp')
          .eq('id', businessId)
          .maybeSingle()
      ])
      return NextResponse.json({
        success: true,
        payment_accounts: paymentAccounts,
        custom_options: customOptions,
        business_taxes: businessTaxes,
        default_tax_inclusive: Boolean(bizRes?.data?.default_tax_inclusive),
        is_pkp: Boolean(bizRes?.data?.is_pkp),
        invoice
      })
    }

    // Fetch active Cash/Bank COA accounts of this business, order_payments, custom options, Business Taxes, and Customer Store Credit in parallel (0ms extra latency)
    const [{ data: allOrderPays }, paymentAccounts, customOptions, scRes, accountMap, businessTaxes, bizRes] = await Promise.all([
      supabaseAdmin
        .from('order_payments')
        .select('*')
        .eq('order_id', id)
        .order('created_at', { ascending: true }),
      getActivePaymentAccounts(businessId, supabaseAdmin),
      getBusinessCustomInvoiceOptions(businessId, supabaseAdmin),
      isUuid(invoice.customer_id)
        ? Promise.resolve(
            supabaseAdmin
              .from('customer_store_credits')
              .select('balance')
              .eq('business_id', businessId)
              .eq('customer_id', invoice.customer_id)
              .maybeSingle()
          ).catch(() => ({ data: null }))
        : Promise.resolve({ data: null }),
      getOrCreateDefaultAccounts(businessId, supabaseAdmin),
      getOrSeedBusinessTaxes(businessId, supabaseAdmin),
      supabaseAdmin
        .from('businesses')
        .select('default_tax_inclusive, is_pkp')
        .eq('id', businessId)
        .maybeSingle()
    ])

    const storeCreditAccId = accountMap['202000'] || null
    const customerStoreCreditBalance = Math.max(0, Math.round(Number((scRes as any)?.data?.balance || 0)))

    const voidByTargetId = new Map<string, any>()
    for (const p of allOrderPays || []) {
      if ((p.payment_kind === 'void' || p.payment_kind === 'refund') && p.voided_payment_id) {
        voidByTargetId.set(p.voided_payment_id, p)
      }
    }

    const enrichPaymentRow = (p: any) => {
      const mNorm = String(p.payment_method || '').toLowerCase()
      const isStoreCredit =
        mNorm === 'store_credit' ||
        mNorm.includes('saldo kredit') ||
        mNorm.includes('store credit') ||
        (storeCreditAccId && p.payment_method_account_id === storeCreditAccId)

      const resolvedAcc = isStoreCredit
        ? {
            id: storeCreditAccId || p.payment_method_account_id || '202000',
            code: '202000',
            name: 'Saldo Kredit Pelanggan'
          }
        : resolvePaymentAccountFromCOA(
            paymentAccounts,
            p.payment_method,
            p.payment_method_account_id
          )
      const reversalEntry = voidByTargetId.get(p.id) || null
      return {
        ...p,
        payment_method_account_id: p.payment_method_account_id || resolvedAcc?.id || null,
        payment_account: resolvedAcc,
        is_voided: Boolean(reversalEntry),
        void_entry: reversalEntry
      }
    }

    const enrichedAllPayments = (allOrderPays || []).map(enrichPaymentRow)
    const enrichedPayments = enrichedAllPayments.filter(
      (p: any) => p.payment_kind === 'payment' && !p.is_voided
    )

    // Normalize legacy invoice payment_status & amount_paid if missing
    // IMPORTANT: If order_payments has void/refund history and 0 active payments, respect the voided state (unpaid)
    const hasPaymentHistory = Array.isArray(allOrderPays) && allOrderPays.length > 0
    const grandTotalNum = Number(invoice.grand_total || 0)
    const normalizedPaymentStatus = invoice.payment_status
      || (hasPaymentHistory
          ? (enrichedPayments.length === 0 ? 'unpaid' : (Number(invoice.amount_paid || 0) >= grandTotalNum - 0.01 ? 'paid' : 'partial'))
          : (invoice.status === 'completed' ? 'paid' : (Number(invoice.amount_paid || 0) >= grandTotalNum - 0.01 && grandTotalNum > 0 ? 'paid' : (Number(invoice.amount_paid || 0) > 0 ? 'partial' : 'unpaid'))))
    const normalizedAmountPaid = normalizedPaymentStatus === 'paid' && !Number(invoice.amount_paid) && !hasPaymentHistory
      ? grandTotalNum
      : Number(invoice.amount_paid || 0)

    let creator = null
    if (invoice.user_id) {
      const { data: creatorProfile } = await supabaseAdmin
        .from('profiles')
        .select('id, full_name, email')
        .eq('id', invoice.user_id)
        .maybeSingle()
      if (creatorProfile) {
        creator = creatorProfile
      }
    }

    return NextResponse.json({
      success: true,
      payment_accounts: paymentAccounts,
      custom_options: customOptions,
      business_taxes: businessTaxes,
      default_tax_inclusive: Boolean(bizRes?.data?.default_tax_inclusive),
      is_pkp: Boolean(bizRes?.data?.is_pkp),
      invoice: {
        ...invoice,
        payment_status: normalizedPaymentStatus,
        amount_paid: normalizedAmountPaid,
        creator,
        payments: enrichedPayments,
        payment_history: enrichedAllPayments,
        customer_store_credit_balance: customerStoreCreditBalance,
        store_credit_account_id: storeCreditAccId
      }
    })
  } catch (err: any) {
    console.error('Get Invoice Detail Error:', err)
    return NextResponse.json({ error: err.message || 'Internal server error' }, { status: 500 })
  }
}

export async function PUT(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params
    if (!isUuid(id)) {
      return NextResponse.json({ error: 'ID invoice tidak valid' }, { status: 400 })
    }

    const ctx = await getApiContext()
    if (ctx.error) return ctx.error
    const { user, businessId, supabaseAdmin } = ctx

    // Fetch user profile role, existing invoice, and business timezone in parallel
    const [{ data: profile }, { data: existing, error: existErr }, { data: bizRow }] = await Promise.all([
      supabaseAdmin
        .from('profiles')
        .select('role')
        .eq('id', user.id)
        .maybeSingle(),
      supabaseAdmin
        .from('orders')
        .select('*')
        .eq('id', id)
        .eq('business_id', businessId)
        .or('source_platform.eq.Invoice,raw_source_data->>is_invoice.eq.true,order_number.ilike.INV-%')
        .single(),
      supabaseAdmin
        .from('businesses')
        .select('timezone')
        .eq('id', businessId)
        .maybeSingle()
    ])
    const businessTimezone = getBusinessTimezone(bizRow?.timezone)

    if (existErr || !existing) {
      return NextResponse.json({ error: 'Invoice tidak ditemukan' }, { status: 404 })
    }

    // Permission check: only admin, or invoice creator, or legacy (null user_id)
    if (profile?.role !== 'admin' && existing.user_id && existing.user_id !== user.id) {
      return NextResponse.json({
        error: 'Anda tidak memiliki akses untuk mengubah invoice ini. Hanya pembuat invoice atau Admin yang dapat mengubahnya.'
      }, { status: 403 })
    }

    const body = await req.json().catch(() => null)
    if (!body || typeof body !== 'object') {
      return NextResponse.json({ error: 'Payload JSON tidak valid atau kosong' }, { status: 400 })
    }
    const {
      customer_id,
      customer_name,
      customer_phone,
      customer_email,
      customer_tax_id,
      customer_address, // AddressData JSONB - from QuickAddCustomerForm
      marketplace_profiles,
      order_date,
      due_date,
      payment_terms,
      items,
      discount_amount,
      shipping_cost,
      other_fees,
      grand_total,
      status, // 'pending', 'processing', 'shipped', 'completed', 'cancelled'
      payment_status, // 'unpaid', 'partial', 'paid'
      amount_paid,
      source_platform, // 'Invoice', 'WhatsApp', 'Instagram', 'Shopee', 'Tokopedia', 'TikTok', 'Manual', etc.
      source_order_ref, // Reference / PO number
      utm_source,
      utm_campaign,
      payment_method,
      payment_method_account_id,
      payment_date,
      notes,
      // Customization settings
      custom_title,
      custom_subtitle,
      custom_notes,
      accent_color,
      layout_style,
      show_sku,
      show_description,
      show_notes,
      courier,
      tracking_number,
      show_address,
      show_shipping,
      tax_mode,
      invoice_tax_ids
    } = body

    // If it's a cancellation request
    if (status === 'cancelled' && existing.status !== 'cancelled') {
      // 1. Update status
      const { data: cancelledOrder, error: cancelErr } = await supabaseAdmin
        .from('orders')
        .update({ status: 'cancelled' })
        .eq('id', id)
        .select('*')
        .single()

      if (cancelErr) throw cancelErr

      // 2. Delegate Reversal to unified orderLedger service
      // This automatically restores stock safely via stock_moves and reverses financial journals
      const restoreBucket = body?.restore_bucket === 'main' ? 'main' : body?.restore_bucket === 'quarantine' ? 'quarantine' : undefined
      await syncOrderToLedger(id, supabaseAdmin, cancelledOrder, { restoreBucket })

      invalidateInvoicesCache(businessId)
      return NextResponse.json({ success: true, message: 'Invoice berhasil dibatalkan' })
    }

    const existingCustomOpts = await getBusinessCustomInvoiceOptions(businessId, supabaseAdmin)
    const normalizedSourcePlatform =
      source_platform !== undefined
        ? (canonicalizeOption(source_platform, STANDARD_INVOICE_CHANNELS, existingCustomOpts.custom_channels) || 'Invoice')
        : undefined
    const normalizedCourier =
      courier !== undefined
        ? canonicalizeOption(courier, STANDARD_INVOICE_COURIERS, existingCustomOpts.custom_couriers)
        : undefined

    // Check if it's purely a design/customization update on an already completed & paid invoice
    const isPaymentUpdateRequested =
      payment_status !== undefined ||
      amount_paid !== undefined ||
      payment_method !== undefined ||
      payment_method_account_id !== undefined ||
      payment_date !== undefined

    const isStatusOrItemsUpdateRequested =
      (status !== undefined && status !== existing.status) ||
      (items !== undefined && Array.isArray(items))

    if (existing.status === 'completed' && existing.payment_status === 'paid' && !isPaymentUpdateRequested && !isStatusOrItemsUpdateRequested) {
      // Fast-path for pure design/customization updates on completed & paid invoices
      const currentRaw = (existing.raw_source_data || {}) as Record<string, any>
      const updatedRaw = {
        ...currentRaw,
        is_invoice: true,
        custom_title: custom_title !== undefined ? custom_title : currentRaw.custom_title,
        custom_subtitle: custom_subtitle !== undefined ? custom_subtitle : currentRaw.custom_subtitle,
        custom_notes: custom_notes !== undefined ? custom_notes : currentRaw.custom_notes,
        accent_color: accent_color !== undefined ? accent_color : currentRaw.accent_color,
        layout_style: layout_style !== undefined ? layout_style : currentRaw.layout_style,
        show_sku: show_sku !== undefined ? show_sku : currentRaw.show_sku,
        show_description: show_description !== undefined ? show_description : currentRaw.show_description,
        show_notes: show_notes !== undefined ? show_notes : currentRaw.show_notes,
        show_address: show_address !== undefined ? show_address : (currentRaw.show_address !== undefined ? currentRaw.show_address : true),
        show_shipping: show_shipping !== undefined ? show_shipping : (currentRaw.show_shipping !== undefined ? currentRaw.show_shipping : true),
        source_order: {
          channel: normalizedSourcePlatform !== undefined ? normalizedSourcePlatform : (currentRaw.source_order?.channel || existing.source_platform || 'Invoice'),
          reference_no: source_order_ref !== undefined ? source_order_ref : (currentRaw.source_order?.reference_no || ''),
          utm_source: utm_source !== undefined ? utm_source : (currentRaw.source_order?.utm_source || ''),
          utm_campaign: utm_campaign !== undefined ? utm_campaign : (currentRaw.source_order?.utm_campaign || '')
        },
        meta_data: [
          { key: 'shapeup_kurir_awb', value: normalizedCourier !== undefined ? normalizedCourier : (currentRaw.meta_data?.find((m: any) => m.key === 'shapeup_kurir_awb')?.value || '') },
          { key: 'shapeup_resi_awb', value: tracking_number !== undefined ? tracking_number : (currentRaw.meta_data?.find((m: any) => m.key === 'shapeup_resi_awb')?.value || '') }
        ]
      }

      const updateData: Record<string, any> = { raw_source_data: updatedRaw }
      if (normalizedSourcePlatform !== undefined) {
        updateData.source_platform = normalizedSourcePlatform
      }

      const { data: updated, error: updErr } = await supabaseAdmin
        .from('orders')
        .update(updateData)
        .eq('id', id)
        .select('*')
        .single()

      if (updErr) throw updErr
      invalidateInvoicesCache(businessId)
      return NextResponse.json({ success: true, message: 'Desain, Pengiriman, & Sumber Invoice diperbarui', order: updated })
    }

    // For all other updates (including updating payment on a completed invoice, or editing draft/processing/shipped invoices)
    const isItemsLocked = existing.status === 'completed' && existing.payment_status === 'paid' && (payment_status === undefined || payment_status === 'paid')

    let resolvedCustomerId = existing.customer_id
    if (!isItemsLocked) {
      if (customer_name && String(customer_name).trim()) {
        const { customer: resolvedCust } = await resolveOrCreateCustomer(
          {
            businessId,
            name: customer_name,
            phone: customer_phone || null,
            email: customer_email || null,
            tax_id: customer_tax_id ? String(customer_tax_id).trim() || null : null,
            address_data: customer_address ?? null,
            marketplace_profiles: marketplace_profiles || null,
            reuseExistingOnPhoneMatch: true
          },
          supabaseAdmin
        )
        resolvedCustomerId = resolvedCust.id
      } else if (isUuid(customer_id)) {
        resolvedCustomerId = customer_id
      }
    }

    const currentRaw = (existing.raw_source_data || {}) as Record<string, any>
    const nextRaw: Record<string, any> = {
      ...currentRaw,
      is_invoice: true,
      due_date: due_date !== undefined ? due_date : currentRaw.due_date,
      payment_terms: payment_terms !== undefined ? payment_terms : currentRaw.payment_terms,
      notes: notes !== undefined ? notes : currentRaw.notes,
      custom_title: custom_title !== undefined ? custom_title : currentRaw.custom_title,
      custom_subtitle: custom_subtitle !== undefined ? custom_subtitle : currentRaw.custom_subtitle,
      custom_notes: custom_notes !== undefined ? custom_notes : currentRaw.custom_notes,
      accent_color: accent_color !== undefined ? accent_color : currentRaw.accent_color,
      layout_style: layout_style !== undefined ? layout_style : currentRaw.layout_style,
      show_sku: show_sku !== undefined ? show_sku : currentRaw.show_sku,
      show_description: show_description !== undefined ? show_description : currentRaw.show_description,
      show_notes: show_notes !== undefined ? show_notes : currentRaw.show_notes,
      show_address: show_address !== undefined ? show_address : (currentRaw.show_address !== undefined ? currentRaw.show_address : true),
      show_shipping: show_shipping !== undefined ? show_shipping : (currentRaw.show_shipping !== undefined ? currentRaw.show_shipping : true),
      source_order: {
        channel: normalizedSourcePlatform !== undefined ? normalizedSourcePlatform : (currentRaw.source_order?.channel || existing.source_platform || 'Invoice'),
        reference_no: source_order_ref !== undefined ? source_order_ref : (currentRaw.source_order?.reference_no || ''),
        utm_source: utm_source !== undefined ? utm_source : (currentRaw.source_order?.utm_source || ''),
        utm_campaign: utm_campaign !== undefined ? utm_campaign : (currentRaw.source_order?.utm_campaign || '')
      },
      meta_data: [
        { key: 'shapeup_kurir_awb', value: normalizedCourier !== undefined ? normalizedCourier : (currentRaw.meta_data?.find((m: any) => m.key === 'shapeup_kurir_awb')?.value || '') },
        { key: 'shapeup_resi_awb', value: tracking_number !== undefined ? tracking_number : (currentRaw.meta_data?.find((m: any) => m.key === 'shapeup_resi_awb')?.value || '') }
      ]
    }

    let finalItems = existing.items_json
    let totalQty = existing.total_qty
    let subtotal = existing.subtotal
    let finalGrandTotal = Number(existing.grand_total || 0)
    let nextTaxTotal = Number(existing.tax_total || currentRaw.tax_total || currentRaw.total_tax || 0)

    if (!isItemsLocked && items && Array.isArray(items)) {
      totalQty = items.reduce((sum: number, item: any) => sum + Number(item.quantity || 1), 0)
      subtotal = items.reduce((sum: number, item: any) => sum + (Number(item.price || 0) * Number(item.quantity || 1)), 0)
      const calculatedDiscountAmount = items.reduce((sum: number, item: any) => sum + (Number(item.discount || 0) * Number(item.quantity || 1)), 0)

      const cleanTaxMode: TaxMode =
        tax_mode !== undefined
          ? (tax_mode === 'inclusive' ? 'inclusive' : 'exclusive')
          : (currentRaw.tax_mode === 'inclusive' ? 'inclusive' : 'exclusive')
      const cleanInvoiceTaxIds: string[] =
        invoice_tax_ids !== undefined
          ? (Array.isArray(invoice_tax_ids) ? Array.from(new Set(invoice_tax_ids.filter((tid: any) => isUuid(tid)))) : [])
          : (Array.isArray(currentRaw.invoice_tax_ids) ? currentRaw.invoice_tax_ids : [])
      const hasItemTaxIds = items.some((it: any) => Array.isArray(it?.tax_ids) && it.tax_ids.length > 0)

      const effectiveShipping = Number(shipping_cost !== undefined ? shipping_cost : (existing.shipping_cost || 0))
      const effectiveOtherFees = Number(other_fees !== undefined ? other_fees : (existing.other_fees || 0))

      if (cleanInvoiceTaxIds.length > 0 || hasItemTaxIds) {
        const dbTaxes = await getOrSeedBusinessTaxes(businessId, supabaseAdmin)
        const existingTaxIds = new Set(dbTaxes.map(t => t.id))
        const snapshotFallbacks: BusinessTaxRate[] = Array.isArray(currentRaw.tax_lines)
          ? currentRaw.tax_lines
              .filter((l: any) => l?.tax_id && !existingTaxIds.has(l.tax_id))
              .map((l: any) => ({
                id: l.tax_id,
                name: String(l.name || 'Pajak'),
                short_code: String(l.short_code || l.name || 'TAX'),
                rate: Number(l.rate || 0),
                tax_type: l.tax_type === 'withholding_tax' ? 'withholding_tax' : 'sales_tax',
                account_id: l.account_id || null
              }))
          : []

        const taxCalc = calculateInvoiceTaxes({
          items,
          availableTaxes: [...dbTaxes, ...snapshotFallbacks],
          taxMode: cleanTaxMode,
          shippingCost: effectiveShipping,
          otherFees: effectiveOtherFees,
          invoiceLevelTaxIds: cleanInvoiceTaxIds
        })

        nextRaw.tax_mode = cleanTaxMode
        nextRaw.invoice_tax_ids = cleanInvoiceTaxIds
        nextRaw.tax_lines = taxCalc.taxLines
        nextRaw.total_tax = taxCalc.salesTaxTotal
        nextRaw.tax_total = taxCalc.salesTaxTotal
        nextRaw.withholding_tax_total = taxCalc.withholdingTaxTotal
        nextRaw.net_revenue_subtotal = taxCalc.netRevenueSubtotal
        nextTaxTotal = taxCalc.salesTaxTotal
        finalGrandTotal = taxCalc.grandTotal
      } else {
        nextRaw.tax_mode = 'exclusive'
        nextRaw.invoice_tax_ids = []
        nextRaw.tax_lines = []
        nextRaw.total_tax = 0
        nextRaw.tax_total = 0
        nextRaw.withholding_tax_total = 0
        nextRaw.net_revenue_subtotal = Math.max(0, subtotal - calculatedDiscountAmount)
        nextTaxTotal = 0
        finalGrandTotal =
          grand_total !== undefined
            ? Number(grand_total)
            : Math.max(0, subtotal - calculatedDiscountAmount + effectiveShipping + effectiveOtherFees)
      }

      finalItems = items.map((item: any, idx: number) => {
        const price = Number(item.price || 0)
        const qty = Number(item.quantity || 1)
        const discount = Number(item.discount || 0)
        const discountedPrice = Math.max(0, price - discount)
        const prodId = isUuid(item.product_id) ? item.product_id : null
        const varId = isUuid(item.variant_id) ? item.variant_id : (isUuid(item.variation_id) ? item.variation_id : null)
        const costPrice = item.cost_price !== undefined && item.cost_price !== null ? Number(item.cost_price) : undefined
        return {
          id: prodId || idx,
          name: item.name,
          description: item.description || '',
          price: price,
          quantity: qty,
          discount: discount,
          sku: item.sku || '',
          total: String(discountedPrice * qty),
          subtotal: String(price * qty),
          product_id: prodId,
          variant_id: varId,
          ...(Array.isArray(item.tax_ids) && item.tax_ids.length > 0 ? { tax_ids: item.tax_ids } : {}),
          ...(item.dimension_spec ? { dimension_spec: item.dimension_spec } : {}),
          ...(costPrice !== undefined ? { cost_price: costPrice } : {})
        }
      })
    } else if (!isItemsLocked && grand_total !== undefined) {
      finalGrandTotal = Number(grand_total)
    }

    const nextStatus = status || existing.status

    const calculatedDiscountAmount = !isItemsLocked && items && Array.isArray(items)
      ? items.reduce((sum: number, item: any) => sum + (Number(item.discount || 0) * Number(item.quantity || 1)), 0)
      : (!isItemsLocked && discount_amount !== undefined ? Number(discount_amount) : existing.discount_amount)

    const resolvedOrderDateIso = !isItemsLocked && order_date
      ? formatTransactionDate(order_date, existing.order_date, businessTimezone)
      : null

    const updatePayload: Record<string, any> = {
      customer_id: resolvedCustomerId,
      source_platform: normalizedSourcePlatform !== undefined ? normalizedSourcePlatform : existing.source_platform,
      order_date: resolvedOrderDateIso || existing.order_date,
      order_date_utc: resolvedOrderDateIso || existing.order_date_utc,
      total_qty: totalQty,
      subtotal: subtotal,
      shipping_cost: !isItemsLocked && shipping_cost !== undefined ? Number(shipping_cost) : existing.shipping_cost,
      discount_amount: calculatedDiscountAmount,
      other_fees: !isItemsLocked && other_fees !== undefined ? Number(other_fees) : existing.other_fees,
      tax_total: nextTaxTotal,
      grand_total: finalGrandTotal,
      status: nextStatus,
      items_json: finalItems,
      raw_source_data: nextRaw
    }

    if (payment_status !== undefined) {
      updatePayload.payment_status = payment_status
      if (payment_status === 'paid') {
        updatePayload.amount_paid = finalGrandTotal
      } else if (payment_status === 'unpaid') {
        updatePayload.amount_paid = 0
      } else if (payment_status === 'partial') {
        const requestedPartial = amount_paid !== undefined ? Number(amount_paid) : Number(existing.amount_paid || 0)
        const clampedPartial = Math.min(finalGrandTotal, Math.max(0, requestedPartial))
        updatePayload.amount_paid = clampedPartial
        updatePayload.payment_status = clampedPartial >= finalGrandTotal - 0.01 ? 'paid' : (clampedPartial > 0 ? 'partial' : 'unpaid')
      }
    } else if (amount_paid !== undefined) {
      const numPaid = Math.min(finalGrandTotal, Math.max(0, Number(amount_paid)))
      updatePayload.amount_paid = numPaid
      updatePayload.payment_status = numPaid >= finalGrandTotal - 0.01 ? 'paid' : (numPaid > 0 ? 'partial' : 'unpaid')
    }

    let resolvedPayAccId: string | null = isUuid(payment_method_account_id) ? payment_method_account_id : null
    let resolvedPayMethodName: string | null = payment_method !== undefined ? payment_method : existing.payment_method

    if (isPaymentUpdateRequested) {
      const paymentAccounts = await getActivePaymentAccounts(businessId, supabaseAdmin)
      const matchedAcc = resolvePaymentAccountFromCOA(
        paymentAccounts,
        payment_method || existing.payment_method,
        resolvedPayAccId
      )
      resolvedPayAccId = matchedAcc?.id || resolvedPayAccId
      resolvedPayMethodName = matchedAcc?.name || payment_method || existing.payment_method || 'Bank Transfer'
      if (updatePayload.payment_status === 'unpaid') {
        updatePayload.payment_method = null
      } else if (resolvedPayMethodName) {
        updatePayload.payment_method = resolvedPayMethodName
      }
    }

    if (!existing.user_id) {
      updatePayload.user_id = user.id
    }

    // 3. Save Invoice details (with legacy fallback if orders.tax_total column is pending migration)
    let { data: updated, error: updErr } = await supabaseAdmin
      .from('orders')
      .update(updatePayload)
      .eq('id', id)
      .select('*')
      .single()

    if (updErr && updErr.message?.includes('tax_total')) {
      const { tax_total: _omitted, ...legacyUpdatePayload } = updatePayload
      const retryRes = await supabaseAdmin
        .from('orders')
        .update(legacyUpdatePayload)
        .eq('id', id)
        .select('*')
        .single()
      updated = retryRes.data
      updErr = retryRes.error
    }

    if (updErr) throw updErr

    // 3.4. Synchronize order_payments using Pure Append-Only Void & Re-Record (Zero DELETE Policy — PSAK 225 / IAS 8)
    if (isPaymentUpdateRequested) {
      const targetAmountPaid = Number(updated.amount_paid || 0)
      const { data: allPays } = await supabaseAdmin
        .from('order_payments')
        .select('*')
        .eq('order_id', id)
        .order('created_at', { ascending: true })

      const reversedIds = new Set(
        (allPays || [])
          .filter((p: any) => p.payment_kind === 'void' || p.payment_kind === 'refund')
          .map((p: any) => p.voided_payment_id)
          .filter(Boolean)
      )
      const existingPays = (allPays || []).filter(
        (p: any) => p.payment_kind === 'payment' && !reversedIds.has(p.id)
      )

      const payDateIso = payment_date
        ? formatTransactionDate(payment_date, undefined, businessTimezone)
        : (order_date ? formatTransactionDate(order_date, existing.order_date, businessTimezone) : new Date().toISOString())
      const effectiveMethodName = resolvedPayMethodName || updated.payment_method || 'Bank Transfer'
      const actorName = user.user_metadata?.full_name || 'Staff'

      if (targetAmountPaid > 0) {
        if (existingPays.length === 0) {
          // Check if this is a legacy paid invoice whose initial payment was never in order_payments
          const hadLegacyPaidWithoutRows =
            (!allPays || allPays.length === 0) &&
            (Number(existing.amount_paid || 0) > 0 || existing.payment_status === 'paid')

          if (hadLegacyPaidWithoutRows) {
            const legacyAmt = Number(existing.amount_paid || existing.grand_total || 0)
            const paymentAccounts = await getActivePaymentAccounts(businessId, supabaseAdmin)
            const legacyAcc = resolvePaymentAccountFromCOA(paymentAccounts, existing.payment_method, null)
            const baseDateIso = existing.order_date || existing.created_at || new Date().toISOString()

            const { data: txs } = await supabaseAdmin
              .from('transactions')
              .select('id, description')
              .eq('order_id', id)
            const legacyPayTx = (txs || []).find((tx: any) =>
              (tx.description?.includes('Pembayaran') || tx.description?.includes('Pelunasan')) &&
              !tx.description?.includes('Void') && !tx.description?.includes('Pembatalan')
            )

            const { data: baselinePay } = await supabaseAdmin
              .from('order_payments')
              .insert({
                payment_kind: 'payment',
                business_id: businessId,
                order_id: id,
                transaction_id: legacyPayTx?.id || null,
                date: String(baseDateIso).split('T')[0],
                amount: legacyAmt,
                payment_method: legacyAcc?.name || existing.payment_method || 'Bank Transfer',
                payment_method_account_id: legacyAcc?.id || null,
                notes: `Pembayaran ${existing.source_platform || 'Invoice'} #${existing.order_number} (Data Historis)`,
                created_at: baseDateIso
              })
              .select('id')
              .single()

            if (baselinePay?.id) {
              await voidOrderPayment({
                businessId,
                paymentId: baselinePay.id,
                voidReason: `Koreksi Pembayaran Historis via Edit Invoice (Diganti ke ${effectiveMethodName})`,
                sourceLabel: `Invoice #${updated.order_number}`,
                cashierName: actorName,
                supabase: supabaseAdmin
              })
            }
          }

          // Record initial/new payment via universal engine
          await supabaseAdmin
            .from('orders')
            .update({ amount_paid: 0, payment_status: 'unpaid' })
            .eq('id', id)

          await recordOrderPayment({
            businessId,
            orderId: id,
            amount: targetAmountPaid,
            paymentMethod: effectiveMethodName,
            paymentMethodAccountId: resolvedPayAccId,
            paymentDate: payDateIso,
            notes: `Pembayaran ${updated.source_platform || 'Invoice'} #${updated.order_number}`,
            cashierName: actorName,
            supabase: supabaseAdmin
          })
        } else if (existingPays.length === 1) {
          const singlePay = existingPays[0]
          const nextAccId = resolvedPayAccId || singlePay.payment_method_account_id
          const nextDateStr = payment_date ? payDateIso.split('T')[0] : singlePay.date
          const hasChanged =
            Math.abs(Number(singlePay.amount) - targetAmountPaid) > 0.01 ||
            singlePay.payment_method_account_id !== nextAccId ||
            singlePay.payment_method !== effectiveMethodName ||
            (payment_date && singlePay.date !== nextDateStr)

          if (hasChanged) {
            // Append-Only Void old payment & record replacement payment
            await voidOrderPayment({
              businessId,
              paymentId: singlePay.id,
              voidReason: `Koreksi Pembayaran via Edit Invoice (Diganti ke ${effectiveMethodName})`,
              sourceLabel: `Invoice #${updated.order_number}`,
              cashierName: actorName,
              supabase: supabaseAdmin
            })

            await recordOrderPayment({
              businessId,
              orderId: id,
              amount: targetAmountPaid,
              paymentMethod: effectiveMethodName,
              paymentMethodAccountId: nextAccId,
              paymentDate: payment_date ? payDateIso : (singlePay.created_at || singlePay.date || payDateIso),
              notes: `Pembayaran (Koreksi) ${updated.source_platform || 'Invoice'} #${updated.order_number}`,
              cashierName: actorName,
              supabase: supabaseAdmin
            })
          }
        } else {
          // Multiple active payments exist (e.g., previous DP + new settlement in Edit Invoice)
          const currentSum = existingPays.reduce((s: number, p: any) => s + (Number(p.amount) || 0), 0)
          const diff = targetAmountPaid - currentSum

          if (diff > 0.01) {
            // Temporarily set amount_paid to currentSum so recordOrderPayment can record the delta installment
            await supabaseAdmin
              .from('orders')
              .update({ amount_paid: currentSum, payment_status: 'partial' })
              .eq('id', id)

            await recordOrderPayment({
              businessId,
              orderId: id,
              amount: diff,
              paymentMethod: effectiveMethodName,
              paymentMethodAccountId: resolvedPayAccId,
              paymentDate: payDateIso,
              notes: `${updated.payment_status === 'paid' ? 'Pelunasan' : 'Pembayaran Lanjutan'} ${updated.source_platform || 'Invoice'} #${updated.order_number}`,
              cashierName: actorName,
              supabase: supabaseAdmin
            })
          } else if (diff < -0.01) {
            // Total paid was reduced below previous multi-payment sum: append-only void all active payments & record consolidated payment
            for (const p of existingPays) {
              await voidOrderPayment({
                businessId,
                paymentId: p.id,
                voidReason: 'Penyesuaian & Konsolidasi Nominal Pembayaran via Edit Invoice',
                sourceLabel: `Invoice #${updated.order_number}`,
                cashierName: actorName,
                supabase: supabaseAdmin
              })
            }

            await recordOrderPayment({
              businessId,
              orderId: id,
              amount: targetAmountPaid,
              paymentMethod: effectiveMethodName,
              paymentMethodAccountId: resolvedPayAccId,
              paymentDate: payDateIso,
              notes: `Pembayaran (Konsolidasi) ${updated.source_platform || 'Invoice'} #${updated.order_number}`,
              cashierName: actorName,
              supabase: supabaseAdmin
            })
          }
        }
      } else if (updated.payment_status === 'unpaid' || targetAmountPaid <= 0) {
        if (existingPays.length === 0 && (!allPays || allPays.length === 0) && (Number(existing.amount_paid || 0) > 0 || existing.payment_status === 'paid')) {
          // Legacy paid invoice with 0 order_payments rows being set to Unpaid
          const legacyAmt = Number(existing.amount_paid || existing.grand_total || 0)
          const paymentAccounts = await getActivePaymentAccounts(businessId, supabaseAdmin)
          const legacyAcc = resolvePaymentAccountFromCOA(paymentAccounts, existing.payment_method, null)
          const baseDateIso = existing.order_date || existing.created_at || new Date().toISOString()

          const { data: txs } = await supabaseAdmin
            .from('transactions')
            .select('id, description')
            .eq('order_id', id)
          const legacyPayTx = (txs || []).find((tx: any) =>
            (tx.description?.includes('Pembayaran') || tx.description?.includes('Pelunasan')) &&
            !tx.description?.includes('Void') && !tx.description?.includes('Pembatalan')
          )

          const { data: baselinePay } = await supabaseAdmin
            .from('order_payments')
            .insert({
              payment_kind: 'payment',
              business_id: businessId,
              order_id: id,
              transaction_id: legacyPayTx?.id || null,
              date: String(baseDateIso).split('T')[0],
              amount: legacyAmt,
              payment_method: legacyAcc?.name || existing.payment_method || 'Bank Transfer',
              payment_method_account_id: legacyAcc?.id || null,
              notes: `Pembayaran ${existing.source_platform || 'Invoice'} #${existing.order_number} (Data Historis)`,
              created_at: baseDateIso
            })
            .select('id')
            .single()

          if (baselinePay?.id) {
            await voidOrderPayment({
              businessId,
              paymentId: baselinePay.id,
              voidReason: 'Status pembayaran diubah menjadi Belum Bayar (Unpaid) via Edit Invoice',
              sourceLabel: `Invoice #${updated.order_number}`,
              cashierName: actorName,
              supabase: supabaseAdmin
            })
          }
        } else {
          // Append-Only Void all active payments when changed to Unpaid
          for (const p of existingPays) {
            await voidOrderPayment({
              businessId,
              paymentId: p.id,
              voidReason: 'Status pembayaran diubah menjadi Belum Bayar (Unpaid) via Edit Invoice',
              sourceLabel: `Invoice #${updated.order_number}`,
              cashierName: actorName,
              supabase: supabaseAdmin
            })
          }
        }
      }
    }

    // 3.5. If items/totals/taxes were edited or status reverted to pending, refresh active sales journal before re-syncing
    const prevTaxSig = JSON.stringify({
      mode: existing.raw_source_data?.tax_mode || 'exclusive',
      lines: existing.raw_source_data?.tax_lines || [],
      total: Number(existing.tax_total || existing.raw_source_data?.total_tax || 0)
    })
    const nextTaxSig = JSON.stringify({
      mode: updated.raw_source_data?.tax_mode || 'exclusive',
      lines: updated.raw_source_data?.tax_lines || [],
      total: Number(updated.tax_total || updated.raw_source_data?.total_tax || 0)
    })
    const financialsChanged =
      Number(existing.subtotal) !== Number(updated.subtotal) ||
      Number(existing.grand_total) !== Number(updated.grand_total) ||
      Number(existing.discount_amount) !== Number(updated.discount_amount) ||
      Number(existing.shipping_cost) !== Number(updated.shipping_cost) ||
      Number(existing.other_fees) !== Number(updated.other_fees) ||
      prevTaxSig !== nextTaxSig

    if ((financialsChanged && Array.isArray(items)) || nextStatus === 'pending') {
      const { data: existingTxs } = await supabaseAdmin
        .from('transactions')
        .select('id, description')
        .eq('order_id', id)
      const salesTxsToDelete = (existingTxs || []).filter((tx: any) =>
        (tx.description?.includes('Penjualan') || tx.description?.includes('Penerbitan') || tx.description?.includes('Sales')) &&
        !tx.description?.includes('Pembatalan') && !tx.description?.includes('Retur') && !tx.description?.includes('Refund')
      )
      if (salesTxsToDelete.length > 0) {
        await supabaseAdmin.from('transactions').delete().in('id', salesTxsToDelete.map((t: any) => t.id))
      }
    }

    // Always sync status change or invoice details to ledger via unified orderLedger service (pass preloaded updated order)
    const syncRes = await syncOrderToLedger(id, supabaseAdmin, {
      ...updated,
      payment_method_account_id: resolvedPayAccId
    })
    if (!syncRes.success) {
      throw new Error(syncRes.message)
    }

    invalidateInvoicesCache(businessId)
    return NextResponse.json({
      success: true,
      message: updated.payment_status === 'paid'
        ? 'Perubahan invoice & pelunasan pembayaran berhasil disimpan dan dijurnal ke Buku Besar'
        : updated.payment_status === 'partial'
        ? 'Perubahan invoice & pembayaran DP berhasil disimpan dan dijurnal ke Buku Besar'
        : 'Perubahan invoice berhasil disimpan',
      order: updated
    })
  } catch (err: any) {
    console.error('Update Invoice Error:', err)
    return NextResponse.json({ error: err.message || 'Internal server error' }, { status: 500 })
  }
}

export async function DELETE(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params
    if (!isUuid(id)) {
      return NextResponse.json({ error: 'ID invoice tidak valid' }, { status: 400 })
    }

    const ctx = await getApiContext()
    if (ctx.error) return ctx.error
    const { user, businessId, supabaseAdmin } = ctx

    const { data: profile } = await supabaseAdmin
      .from('profiles')
      .select('role')
      .eq('id', user.id)
      .maybeSingle()

    // Fetch existing
    const { data: existing, error: existErr } = await supabaseAdmin
      .from('orders')
      .select('id, status, user_id')
      .eq('id', id)
      .eq('business_id', businessId)
      .or('source_platform.eq.Invoice,raw_source_data->>is_invoice.eq.true,order_number.ilike.INV-%')
      .single()

    if (existErr || !existing) {
      return NextResponse.json({ error: 'Invoice tidak ditemukan' }, { status: 404 })
    }

    // Permission check: only admin, or invoice creator, or legacy (null user_id)
    if (profile?.role !== 'admin' && existing.user_id && existing.user_id !== user.id) {
      return NextResponse.json({
        error: 'Anda tidak memiliki akses untuk menghapus invoice ini. Hanya pembuat invoice atau Admin yang dapat menghapusnya.'
      }, { status: 403 })
    }

    // Only allow deleting Drafts ('pending')
    if (existing.status !== 'pending') {
      return NextResponse.json({ 
        error: 'Hanya invoice Draft yang dapat dihapus. Untuk membatalkan invoice terbit, silakan gunakan fitur Batalkan Invoice.' 
      }, { status: 400 })
    }

    const { error: delErr } = await supabaseAdmin
      .from('orders')
      .delete()
      .eq('id', id)

    if (delErr) throw delErr

    invalidateInvoicesCache(businessId)
    return NextResponse.json({ success: true, message: 'Invoice berhasil dihapus' })
  } catch (err: any) {
    console.error('Delete Invoice Error:', err)
    return NextResponse.json({ error: err.message || 'Internal server error' }, { status: 500 })
  }
}
