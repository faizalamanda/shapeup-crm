import { getApiContext } from '@/lib/apiContext'
import { getActivePaymentAccounts, resolvePaymentAccountFromCOA } from '@/lib/accountHelper'
import { fetchAllSupabaseRows } from '@/lib/chunkedQueryHelper'
import { buildPhoneSearchVariants, resolveOrCreateCustomer } from '@/lib/customerHelper'
import { syncOrderToLedger } from '@/lib/orderLedger'
import { calculateInvoiceTaxes, TaxMode } from '@/lib/taxEngine'
import { getOrSeedBusinessTaxes } from '@/lib/taxServerHelper'
import { formatLocalDateString, formatTransactionDate, getBusinessTimezone } from '@/lib/timeUtils'
import { isUuid } from '@/lib/utils'
import {
  STANDARD_INVOICE_CHANNELS,
  STANDARD_INVOICE_COURIERS
} from '@/app/orders/invoices/lib/invoiceTypes'
import { NextResponse } from 'next/server'

export { STANDARD_INVOICE_CHANNELS, STANDARD_INVOICE_COURIERS }

// Global in-memory cache for invoices
const globalCache = (global as any).invoicesCache || new Map<string, { data: any, timestamp: number }>();
if (!(global as any).invoicesCache) {
  (global as any).invoicesCache = globalCache;
}

export type BusinessCustomInvoiceOptions = {
  custom_channels: string[]
  custom_couriers: string[]
  custom_utm_sources: string[]
  custom_utm_campaigns: string[]
}

export function canonicalizeOption(input: string | null | undefined, standardList: string[], customList: string[] = []): string {
  const trimmed = String(input || '').trim()
  if (!trimmed) return ''
  const lower = trimmed.toLowerCase()
  const stdMatch = standardList.find(s => s.toLowerCase() === lower)
  if (stdMatch) return stdMatch
  const custMatch = customList.find(c => c.toLowerCase() === lower)
  if (custMatch) return custMatch
  return trimmed
}

export async function getBusinessCustomInvoiceOptions(
  businessId: string,
  supabaseAdmin: any
): Promise<BusinessCustomInvoiceOptions> {
  const cacheKey = `${businessId}:__custom_options__`
  const cached = globalCache.get(cacheKey)
  if (cached && Date.now() - cached.timestamp < 30000) {
    return cached.data as BusinessCustomInvoiceOptions
  }

  const [{ data: ordersData }, { data: customersData }] = await Promise.all([
    supabaseAdmin
      .from('orders')
      .select('source_platform, raw_source_data')
      .eq('business_id', businessId)
      .order('created_at', { ascending: false })
      .limit(500),
    supabaseAdmin
      .from('customers')
      .select('metadata')
      .eq('business_id', businessId)
      .not('metadata', 'is', null)
      .limit(300)
  ])

  const stdChannelLower = new Set([...STANDARD_INVOICE_CHANNELS.map(c => c.toLowerCase()), 'pos', 'lainnya'])
  const stdCourierLower = new Set([...STANDARD_INVOICE_COURIERS.map(c => c.toLowerCase()), 'lainnya'])

  const channelMap = new Map<string, string>()
  const courierMap = new Map<string, string>()
  const utmSourceMap = new Map<string, string>()
  const utmCampaignMap = new Map<string, string>()

  const addUnique = (map: Map<string, string>, val: any, excludedLowerSet?: Set<string>) => {
    const str = String(val || '').trim()
    if (!str) return
    const lower = str.toLowerCase()
    if (excludedLowerSet && excludedLowerSet.has(lower)) return
    if (!map.has(lower)) {
      map.set(lower, str)
    }
  }

  if (Array.isArray(ordersData)) {
    for (const row of ordersData) {
      const raw = row.raw_source_data || {}
      const ch = raw.source_order?.channel || row.source_platform
      addUnique(channelMap, ch, stdChannelLower)

      addUnique(utmSourceMap, raw.source_order?.utm_source)
      addUnique(utmCampaignMap, raw.source_order?.utm_campaign)

      if (Array.isArray(raw.meta_data)) {
        const kurir =
          raw.meta_data.find((m: any) => m?.key === 'shapeup_kurir_awb')?.value ||
          raw.meta_data.find((m: any) => m?.key === '_kurir_awb')?.value
        addUnique(courierMap, kurir, stdCourierLower)
      }
    }
  }

  if (Array.isArray(customersData)) {
    for (const c of customersData) {
      const mk = c.metadata?.marketplace_profiles
      if (mk && typeof mk === 'object') {
        addUnique(channelMap, mk.other_platform, stdChannelLower)
        for (const key of Object.keys(mk)) {
          if (key !== 'other_platform' && key !== 'other_handle' && mk[key]) {
            addUnique(channelMap, key, stdChannelLower)
          }
        }
      }
      addUnique(channelMap, c.metadata?.lead_source, stdChannelLower)
      addUnique(channelMap, c.metadata?.custom_channel, stdChannelLower)
    }
  }

  const result: BusinessCustomInvoiceOptions = {
    custom_channels: Array.from(channelMap.values()).sort((a, b) => a.localeCompare(b, 'id')),
    custom_couriers: Array.from(courierMap.values()).sort((a, b) => a.localeCompare(b, 'id')),
    custom_utm_sources: Array.from(utmSourceMap.values()).sort((a, b) => a.localeCompare(b, 'id')),
    custom_utm_campaigns: Array.from(utmCampaignMap.values()).sort((a, b) => a.localeCompare(b, 'id'))
  }

  globalCache.set(cacheKey, { data: result, timestamp: Date.now() })
  return result
}

export function getInvoicesCache(cacheKey: string) {
  const cached = globalCache.get(cacheKey)
  if (cached && Date.now() - cached.timestamp < 10000) { // 10 seconds cache
    return cached.data
  }
  return null
}

export function setInvoicesCache(cacheKey: string, data: any) {
  globalCache.set(cacheKey, { data, timestamp: Date.now() })
}

export function invalidateInvoicesCache(businessId: string) {
  for (const key of globalCache.keys()) {
    if (key.startsWith(`${businessId}:`)) {
      globalCache.delete(key)
    }
  }
}

// Helper to format Date to DDMMYYYY in business timezone (keeping DDMMYYYY ordering intact)
function formatDDMMYYYY(date: Date, timezone: string): string {
  const localYmd = formatLocalDateString(date, timezone)
  const [year, month, day] = localYmd.split('-')
  return `${day}${month}${year}`
}

const INVOICE_BASE_OR_FILTER =
  'source_platform.eq.Invoice,raw_source_data->>is_invoice.eq.true,order_number.ilike.INV-%'

function sanitizePostgrestSearch(raw: string): string {
  return raw.trim().replace(/[,()"]/g, ' ').replace(/\s+/g, ' ').trim()
}

type InvoiceSummaryMetrics = {
  overdue: number
  outstanding: number
  draft: number
  paid30Days: number
}

type InvoiceSummaryAndFacets = {
  summary: InvoiceSummaryMetrics
  facets: {
    channels: string[]
    creators: { id: string; name: string }[]
  }
}

async function computeInvoiceSummaryAndFacets(
  businessId: string,
  supabaseAdmin: any
): Promise<InvoiceSummaryAndFacets> {
  const cacheKey = `${businessId}:__summary_facets__`
  const cached = globalCache.get(cacheKey)
  if (cached && Date.now() - cached.timestamp < 15000) {
    return cached.data as InvoiceSummaryAndFacets
  }

  const rows = await fetchAllSupabaseRows<any>((from, to) =>
    supabaseAdmin
      .from('orders')
      .select(
        'id, status, payment_status, grand_total, amount_paid, order_date, source_platform, user_id, due_date:raw_source_data->>due_date, source_channel:raw_source_data->source_order->>channel'
      )
      .eq('business_id', businessId)
      .or(INVOICE_BASE_OR_FILTER)
      .order('id', { ascending: true })
      .range(from, to)
  )

  let overdue = 0
  let outstanding = 0
  let draft = 0
  let paid30Days = 0

  const today = new Date()
  const thirtyDaysAgo = new Date(today.getTime() - 30 * 24 * 60 * 60 * 1000)
  const channelSet = new Set<string>()
  const creatorIdSet = new Set<string>()

  for (const inv of rows) {
    const grandTotal = Number(inv.grand_total || 0)
    const rawAmtPaid = Number(inv.amount_paid || 0)
    const isPaid = inv.payment_status
      ? inv.payment_status === 'paid'
      : inv.status === 'completed' || (rawAmtPaid >= grandTotal - 0.01 && grandTotal > 0)
    const amountPaid = isPaid && !rawAmtPaid ? grandTotal : rawAmtPaid
    const remaining = isPaid ? 0 : Math.max(0, grandTotal - amountPaid)

    if (inv.status === 'pending') {
      draft += grandTotal
    } else if (inv.status !== 'cancelled') {
      if (remaining > 0) {
        outstanding += remaining
        if (inv.due_date && new Date(inv.due_date) < today) {
          overdue += remaining
        }
      }
      if (inv.order_date && new Date(inv.order_date) >= thirtyDaysAgo) {
        paid30Days += isPaid ? grandTotal : amountPaid
      }
    }

    const ch = String(inv.source_channel || inv.source_platform || 'Invoice').trim()
    if (ch) channelSet.add(ch)
    if (inv.user_id) creatorIdSet.add(inv.user_id)
  }

  let creators: { id: string; name: string }[] = []
  const creatorIds = Array.from(creatorIdSet)
  if (creatorIds.length > 0) {
    const { data: profiles } = await supabaseAdmin
      .from('profiles')
      .select('id, full_name, email')
      .in('id', creatorIds)
    if (Array.isArray(profiles)) {
      creators = profiles
        .map((p: any) => ({ id: p.id, name: p.full_name || p.email || 'Staf' }))
        .sort((a, b) => a.name.localeCompare(b.name, 'id'))
    }
  }

  const result: InvoiceSummaryAndFacets = {
    summary: { overdue, outstanding, draft, paid30Days },
    facets: {
      channels: Array.from(channelSet).sort((a, b) => a.localeCompare(b, 'id')),
      creators
    }
  }

  globalCache.set(cacheKey, { data: result, timestamp: Date.now() })
  return result
}

async function hydrateCreatorsAndNormalize(invoices: any[], supabaseAdmin: any) {
  let profileMap = new Map<string, any>()
  const userIds = Array.from(new Set(invoices.map(inv => inv.user_id).filter(Boolean)))
  if (userIds.length > 0) {
    const { data: staffMembers, error: staffErr } = await supabaseAdmin
      .from('profiles')
      .select('id, full_name, email')
      .in('id', userIds)

    if (!staffErr && staffMembers) {
      profileMap = new Map(staffMembers.map((p: any) => [p.id, p]))
    }
  }

  return invoices.map(inv => {
    const grandTotalNum = Number(inv.grand_total || 0)
    const normalizedPayStatus =
      inv.payment_status ||
      (inv.status === 'completed'
        ? 'paid'
        : Number(inv.amount_paid || 0) >= grandTotalNum - 0.01 && grandTotalNum > 0
          ? 'paid'
          : Number(inv.amount_paid || 0) > 0
            ? 'partial'
            : 'unpaid')
    const normalizedAmtPaid =
      normalizedPayStatus === 'paid' && !Number(inv.amount_paid)
        ? grandTotalNum
        : Number(inv.amount_paid || 0)
    return {
      ...inv,
      payment_status: normalizedPayStatus,
      amount_paid: normalizedAmtPaid,
      creator: inv.user_id ? profileMap.get(inv.user_id) || null : null
    }
  })
}

export async function GET(req: Request) {
  try {
    const { searchParams } = new URL(req.url)
    const reqBizId = searchParams.get('business_id') || undefined
    const ctx = await getApiContext({ req, requestedBusinessId: reqBizId })
    if (ctx.error) return ctx.error
    const { businessId, supabaseAdmin } = ctx

    const status = searchParams.get('status')
    const paymentStatus = searchParams.get('payment_status')
    const tab = searchParams.get('tab') || 'all'
    const channel = searchParams.get('channel') || 'all'
    const creatorId = searchParams.get('creator_id') || 'all'
    const rawSearch = searchParams.get('search') || ''
    const pageParam = searchParams.get('page')
    const limitParam = searchParams.get('limit')
    const includeSummary =
      searchParams.get('include_summary') === '1' || searchParams.get('include_summary') === 'true'
    const onlyAccounts = searchParams.get('only_accounts') === 'true'

    if (onlyAccounts) {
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
        is_pkp: Boolean(bizRes?.data?.is_pkp)
      })
    }

    const isPaginated = pageParam !== null || limitParam !== null || rawSearch.trim() !== '' || tab !== 'all' || channel !== 'all' || creatorId !== 'all' || includeSummary

    if (!isPaginated) {
      // Backward-compatible unpaginated mode (chunked to prevent PostgREST 1,000-row silent truncation)
      const cacheKey = `${businessId}:${status || 'all'}:${paymentStatus || 'all'}`
      const cachedData = getInvoicesCache(cacheKey)
      if (cachedData) {
        return NextResponse.json({ success: true, invoices: cachedData })
      }

      const invoices = await fetchAllSupabaseRows<any>((from, to) => {
        let q = supabaseAdmin
          .from('orders')
          .select('*, customers(id, name, phone, email)')
          .eq('business_id', businessId)
          .or(INVOICE_BASE_OR_FILTER)
          .order('created_at', { ascending: false })
          .order('id', { ascending: false })
          .range(from, to)

        if (status && status !== 'all') q = q.eq('status', status)
        if (paymentStatus && paymentStatus !== 'all') q = q.eq('payment_status', paymentStatus)
        return q
      })

      const invoicesWithCreator = await hydrateCreatorsAndNormalize(invoices, supabaseAdmin)
      setInvoicesCache(cacheKey, invoicesWithCreator)
      return NextResponse.json({ success: true, invoices: invoicesWithCreator })
    }

    // Paginated + Server-Side Search mode (Vercel Safe Number Parsing)
    const rawPage = parseInt(pageParam || '1', 10)
    const page = Number.isFinite(rawPage) && rawPage > 0 ? rawPage : 1
    const rawLimit = parseInt(limitParam || '25', 10)
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(200, rawLimit) : 25
    const from = (page - 1) * limit
    const to = from + limit - 1

    const sanitizedSearch = sanitizePostgrestSearch(rawSearch)

    // Check short-lived server cache for default paginated view without search
    const pageCacheKey = `${businessId}:p:${page}:${limit}:${tab}:${channel}:${creatorId}:${status || 'all'}:${paymentStatus || 'all'}:${sanitizedSearch}:${includeSummary ? '1' : '0'}`
    if (!sanitizedSearch) {
      const cachedPage = getInvoicesCache(pageCacheKey)
      if (cachedPage) {
        return NextResponse.json(cachedPage)
      }
    }

    // Resolve matching customers (with symmetric 08 <-> 628 phone matching) & creators in parallel when searching
    let matchedCustomerIds: string[] = []
    let matchedCreatorIds: string[] = []

    if (sanitizedSearch) {
      const phoneVariants = buildPhoneSearchVariants(sanitizedSearch)
        .map(v => sanitizePostgrestSearch(v))
        .filter(Boolean)

      const customerOrParts = [
        `name.ilike.%${sanitizedSearch}%`,
        `email.ilike.%${sanitizedSearch}%`,
        `phone.ilike.%${sanitizedSearch}%`,
        `metadata->marketplace_profiles->>shopee.ilike.%${sanitizedSearch}%`,
        `metadata->marketplace_profiles->>tiktok.ilike.%${sanitizedSearch}%`,
        `metadata->marketplace_profiles->>tokopedia.ilike.%${sanitizedSearch}%`,
        `metadata->marketplace_profiles->>other_handle.ilike.%${sanitizedSearch}%`
      ]
      for (const pv of phoneVariants) {
        if (pv !== sanitizedSearch) {
          customerOrParts.push(`phone.ilike.%${pv}%`)
        }
      }

      const [custRes, profRes] = await Promise.all([
        supabaseAdmin
          .from('customers')
          .select('id')
          .eq('business_id', businessId)
          .or(customerOrParts.join(','))
          .limit(150),
        supabaseAdmin
          .from('profiles')
          .select('id')
          .ilike('full_name', `%${sanitizedSearch}%`)
          .limit(30)
      ])

      if (!custRes.error && Array.isArray(custRes.data)) {
        matchedCustomerIds = custRes.data.map((c: any) => c.id).filter(Boolean)
      }
      if (!profRes.error && Array.isArray(profRes.data)) {
        matchedCreatorIds = profRes.data.map((p: any) => p.id).filter(Boolean)
      }
    }

    // Build combined AND-of-OR PostgREST filter groups safely (single .or() parameter)
    const orGroups: string[] = [INVOICE_BASE_OR_FILTER]

    let query = supabaseAdmin
      .from('orders')
      .select('*, customers(id, name, phone, email)', { count: 'exact' })
      .eq('business_id', businessId)

    // Tab filters (matching two-dimensional invoice lifecycle + legacy completed fallback)
    if (tab === 'draft') {
      query = query.eq('status', 'pending')
    } else if (tab === 'shipped') {
      query = query.eq('status', 'shipped')
    } else if (tab === 'cancelled') {
      query = query.eq('status', 'cancelled')
    } else if (tab === 'partial') {
      query = query.eq('payment_status', 'partial')
    } else if (tab === 'unpaid') {
      query = query.not('status', 'in', '(pending,cancelled)')
      orGroups.push('payment_status.eq.unpaid,payment_status.eq.partial,and(payment_status.is.null,status.neq.completed)')
    } else if (tab === 'paid') {
      orGroups.push('payment_status.eq.paid,and(payment_status.is.null,status.eq.completed)')
    }

    // Legacy explicit status / payment_status params
    if (status && status !== 'all') {
      query = query.eq('status', status)
    }
    if (paymentStatus && paymentStatus !== 'all') {
      query = query.eq('payment_status', paymentStatus)
    }

    // Channel filter
    if (channel && channel !== 'all') {
      const safeChannel = sanitizePostgrestSearch(channel)
      if (safeChannel) {
        orGroups.push(`raw_source_data->source_order->>channel.eq.${safeChannel},source_platform.eq.${safeChannel}`)
      }
    }

    // Creator filter
    if (creatorId && creatorId !== 'all' && isUuid(creatorId)) {
      query = query.eq('user_id', creatorId)
    }

    // Search filter across order_number, reference_no, channel, notes, customers, and creators
    if (sanitizedSearch) {
      const searchOrParts = [
        `order_number.ilike.%${sanitizedSearch}%`,
        `source_platform.ilike.%${sanitizedSearch}%`,
        `raw_source_data->source_order->>reference_no.ilike.%${sanitizedSearch}%`,
        `raw_source_data->source_order->>channel.ilike.%${sanitizedSearch}%`,
        `raw_source_data->>notes.ilike.%${sanitizedSearch}%`
      ]
      if (matchedCustomerIds.length > 0) {
        searchOrParts.push(`customer_id.in.(${matchedCustomerIds.join(',')})`)
      }
      if (matchedCreatorIds.length > 0) {
        searchOrParts.push(`user_id.in.(${matchedCreatorIds.join(',')})`)
      }
      orGroups.push(searchOrParts.join(','))
    }

    if (orGroups.length === 1) {
      query = query.or(orGroups[0])
    } else {
      query = query.or(`and(${orGroups.map(g => `or(${g})`).join(',')})`)
    }

    const [listRes, summaryFacets] = await Promise.all([
      query
        .order('created_at', { ascending: false })
        .order('id', { ascending: false })
        .range(from, to),
      includeSummary ? computeInvoiceSummaryAndFacets(businessId, supabaseAdmin) : Promise.resolve(null)
    ])

    if (listRes.error) throw listRes.error

    const invoicesWithCreator = await hydrateCreatorsAndNormalize(listRes.data || [], supabaseAdmin)

    const payload = {
      success: true,
      invoices: invoicesWithCreator,
      totalCount: listRes.count ?? invoicesWithCreator.length,
      page,
      limit,
      ...(summaryFacets ? { summary: summaryFacets.summary, facets: summaryFacets.facets } : {})
    }

    if (!sanitizedSearch) {
      setInvoicesCache(pageCacheKey, payload)
    }

    return NextResponse.json(payload)
  } catch (err: any) {
    console.error('Fetch Invoices Error:', err)
    return NextResponse.json({ error: err.message || 'Internal server error' }, { status: 500 })
  }
}

export async function POST(req: Request) {
  try {
    const ctx = await getApiContext()
    if (ctx.error) return ctx.error
    const { user, businessId, supabaseAdmin } = ctx

    const body = await req.json().catch(() => ({}))
    const {
      customer_id,
      customer_name,
      customer_phone,
      customer_email,
      customer_tax_id,
      customer_address,     // AddressData JSONB — null if existing customer selected
      marketplace_profiles, // Marketplace profiles JSONB: { shopee: '...', tiktok: '...', ... }
      order_number, // invoice number from user
      order_date,
      due_date,
      payment_terms,
      items,
      discount_amount = 0,
      shipping_cost = 0,
      other_fees = 0,
      grand_total,
      status = 'processing', // 'pending' = draft, 'processing' = issued, 'shipped' = shipped, 'completed' = completed, 'cancelled' = cancelled
      payment_status, // 'unpaid', 'partial', 'paid'
      amount_paid = 0,
      payment_method, // COA account name or 'Cash', 'Bank Transfer', 'QRIS', etc.
      payment_method_account_id, // COA account UUID (101xxx)
      payment_date,
      source_platform = 'Invoice', // Channel: 'Invoice', 'WhatsApp', 'Instagram', 'Shopee', 'Tokopedia', 'TikTok', 'Manual', etc.
      source_order_ref, // Reference / PO number
      utm_source,
      utm_campaign,
      notes,
      // Customization settings
      custom_title,
      custom_subtitle,
      custom_notes,
      accent_color = 'slate',
      layout_style = 'modern',
      show_sku = true,
      show_description = true,
      show_notes = true,
      courier,
      tracking_number,
      show_address = true,
      show_shipping = true,
      tax_mode = 'exclusive',
      invoice_tax_ids = []
    } = body

    if (!items || !Array.isArray(items) || items.length === 0) {
      return NextResponse.json({ error: 'Invoice harus memiliki minimal 1 item' }, { status: 400 })
    }

    if (!status || !['pending', 'processing', 'shipped', 'completed', 'cancelled'].includes(status)) {
      return NextResponse.json({ error: 'Status invoice tidak valid' }, { status: 400 })
    }

    // 2. Resolve Customer ID (via Unified Customer Helper + Server Cache Upsert)
    let resolvedCustomerId = isUuid(customer_id) ? customer_id : null

    if (!resolvedCustomerId && customer_name && String(customer_name).trim()) {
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
    }

    if (!resolvedCustomerId) {
      return NextResponse.json({ error: 'Customer ID atau Nama Customer baru wajib disertakan' }, { status: 400 })
    }

    // 3. Resolve business timezone & auto-generate Invoice Number if not provided
    const { data: bizRow } = await supabaseAdmin
      .from('businesses')
      .select('timezone')
      .eq('id', businessId)
      .maybeSingle()
    const businessTimezone = getBusinessTimezone(bizRow?.timezone)

    let finalInvoiceNumber = order_number
    const resolvedOrderDateIso = formatTransactionDate(order_date, undefined, businessTimezone)
    const dateObj = new Date(resolvedOrderDateIso)

    if (!finalInvoiceNumber) {
      const dateStr = formatDDMMYYYY(dateObj, businessTimezone) // e.g. "02072026"
      const prefix = `INV-${dateStr}-`

      // Query database for invoice numbers matching this prefix
      const { data: matches, error: matchErr } = await supabaseAdmin
        .from('orders')
        .select('order_number')
        .eq('business_id', businessId)
        .or('source_platform.eq.Invoice,raw_source_data->>is_invoice.eq.true,order_number.ilike.INV-%')
        .like('order_number', `${prefix}%`)

      let maxCounter = 0
      if (matches) {
        matches.forEach(m => {
          const suffix = m.order_number.replace(prefix, '')
          const counter = parseInt(suffix, 10)
          if (!isNaN(counter) && counter > maxCounter) {
            maxCounter = counter
          }
        })
      }

      const nextCounter = String(maxCounter + 1).padStart(3, '0')
      finalInvoiceNumber = `${prefix}${nextCounter}`
    } else {
      // Check if provided number already exists for this business
      const { data: exists } = await supabaseAdmin
        .from('orders')
        .select('id')
        .eq('business_id', businessId)
        .eq('order_number', finalInvoiceNumber)
        .maybeSingle()

      if (exists) {
        return NextResponse.json({ error: `Nomor Invoice "${finalInvoiceNumber}" sudah digunakan.` }, { status: 400 })
      }
    }

    // Calculate details + Server-side Tax Engine
    const totalQty = items.reduce((sum: number, item: any) => sum + Number(item.quantity || 1), 0)
    const subtotal = items.reduce((sum: number, item: any) => sum + (Number(item.price || 0) * Number(item.quantity || 1)), 0)
    const calculatedDiscountAmount = items.reduce((sum: number, item: any) => sum + (Number(item.discount || 0) * Number(item.quantity || 1)), 0)

    const cleanTaxMode: TaxMode = tax_mode === 'inclusive' ? 'inclusive' : 'exclusive'
    const cleanInvoiceTaxIds: string[] = Array.isArray(invoice_tax_ids)
      ? Array.from(new Set(invoice_tax_ids.filter((tid: any) => isUuid(tid))))
      : []
    const hasItemTaxIds = items.some((it: any) => Array.isArray(it?.tax_ids) && it.tax_ids.length > 0)

    let taxLines: any[] = []
    let salesTaxTotal = 0
    let withholdingTaxTotal = 0
    let netRevenueSubtotal = Math.max(0, subtotal - calculatedDiscountAmount)
    let numGrandTotal = Number(grand_total) || 0

    if (cleanInvoiceTaxIds.length > 0 || hasItemTaxIds) {
      const availableTaxes = await getOrSeedBusinessTaxes(businessId, supabaseAdmin)
      const taxCalc = calculateInvoiceTaxes({
        items,
        availableTaxes,
        taxMode: cleanTaxMode,
        shippingCost: Number(shipping_cost || 0),
        otherFees: Number(other_fees || 0),
        invoiceLevelTaxIds: cleanInvoiceTaxIds
      })
      taxLines = taxCalc.taxLines
      salesTaxTotal = taxCalc.salesTaxTotal
      withholdingTaxTotal = taxCalc.withholdingTaxTotal
      netRevenueSubtotal = taxCalc.netRevenueSubtotal
      numGrandTotal = taxCalc.grandTotal
    }

    // Resolve payment status and amount paid
    let finalPaymentStatus: 'unpaid' | 'partial' | 'paid' = 'unpaid'
    let finalAmountPaid = 0

    if (payment_status) {
      if (payment_status === 'paid') {
        finalPaymentStatus = 'paid'
        finalAmountPaid = numGrandTotal
      } else if (payment_status === 'partial') {
        finalAmountPaid = Math.min(numGrandTotal, Math.max(0, Number(amount_paid) || 0))
        finalPaymentStatus = finalAmountPaid >= numGrandTotal - 0.01 ? 'paid' : (finalAmountPaid > 0 ? 'partial' : 'unpaid')
      } else {
        finalPaymentStatus = 'unpaid'
        finalAmountPaid = 0
      }
    } else {
      // Legacy fallback
      if (status === 'completed') {
        finalPaymentStatus = 'paid'
        finalAmountPaid = numGrandTotal
      } else {
        finalPaymentStatus = 'unpaid'
        finalAmountPaid = 0
      }
    }

    // 4. Normalize Channel & Courier against Business Custom Options (Case-Insensitive Canonicalization)
    const existingCustomOpts = await getBusinessCustomInvoiceOptions(businessId, supabaseAdmin)
    const canonicalChannel = canonicalizeOption(
      source_platform || 'Invoice',
      STANDARD_INVOICE_CHANNELS,
      existingCustomOpts.custom_channels
    ) || 'Invoice'
    const canonicalCourier = canonicalizeOption(
      courier || '',
      STANDARD_INVOICE_COURIERS,
      existingCustomOpts.custom_couriers
    )

    // Save Invoice in orders table
    const rawSourceData = {
      is_invoice: true,
      due_date: due_date || null,
      payment_terms: payment_terms || 'due-on-receipt',
      notes: notes || '',
      custom_title: custom_title || 'INVOICE',
      custom_subtitle: custom_subtitle || '',
      custom_notes: custom_notes || '',
      accent_color,
      layout_style,
      show_sku,
      show_description,
      show_notes,
      show_address,
      show_shipping,
      tax_mode: cleanTaxMode,
      invoice_tax_ids: cleanInvoiceTaxIds,
      tax_lines: taxLines,
      total_tax: salesTaxTotal,
      tax_total: salesTaxTotal,
      withholding_tax_total: withholdingTaxTotal,
      net_revenue_subtotal: netRevenueSubtotal,
      source_order: {
        channel: canonicalChannel,
        reference_no: source_order_ref || '',
        utm_source: utm_source || '',
        utm_campaign: utm_campaign || '',
        ...(marketplace_profiles ? { marketplace_profiles } : {})
      },
      meta_data: [
        { key: 'shapeup_kurir_awb', value: canonicalCourier },
        { key: 'shapeup_resi_awb', value: tracking_number || '' }
      ]
    }

    // Map client items to order line_items structure
    const lineItems = items.map((item: any, idx: number) => {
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

    const insertPayload: Record<string, any> = {
      business_id: businessId,
      user_id: user.id, // Save creator ID!
      customer_id: resolvedCustomerId,
      order_number: finalInvoiceNumber,
      source_platform: canonicalChannel,
      order_date: resolvedOrderDateIso,
      order_date_utc: resolvedOrderDateIso,
      total_qty: totalQty,
      subtotal: subtotal,
      shipping_cost: Number(shipping_cost),
      discount_amount: calculatedDiscountAmount,
      other_fees: Number(other_fees),
      tax_total: salesTaxTotal,
      grand_total: numGrandTotal,
      payment_method: finalAmountPaid > 0 ? (payment_method || 'Bank Transfer') : null,
      status: status,
      payment_status: finalPaymentStatus,
      amount_paid: finalAmountPaid,
      items_json: lineItems,
      raw_source_data: rawSourceData
    }

    let { data: order, error: insertErr } = await supabaseAdmin
      .from('orders')
      .insert(insertPayload)
      .select('*')
      .single()

    if (insertErr && insertErr.message?.includes('tax_total')) {
      const { tax_total: _omitted, ...legacyInsertPayload } = insertPayload
      const retryRes = await supabaseAdmin
        .from('orders')
        .insert(legacyInsertPayload)
        .select('*')
        .single()
      order = retryRes.data
      insertErr = retryRes.error
    }

    if (insertErr) throw insertErr

    // If there is an upfront payment (Lunas or DP), record unified order_payments entry
    let resolvedPayAccId: string | null = null
    if (finalAmountPaid > 0) {
      const paymentAccounts = await getActivePaymentAccounts(businessId, supabaseAdmin)
      const matchedAcc = resolvePaymentAccountFromCOA(
        paymentAccounts,
        payment_method,
        isUuid(payment_method_account_id) ? payment_method_account_id : null
      )
      resolvedPayAccId = matchedAcc?.id || (isUuid(payment_method_account_id) ? payment_method_account_id : null)
      const resolvedPayMethodName = matchedAcc?.name || payment_method || 'Bank Transfer'

      const payDateIso = payment_date
        ? formatTransactionDate(payment_date, undefined, businessTimezone)
        : resolvedOrderDateIso
      const payDateObj = new Date(payDateIso)
      const { error: payInsErr } = await supabaseAdmin.from('order_payments').insert({
        payment_kind: 'payment',
        business_id: businessId,
        order_id: order.id,
        date: formatLocalDateString(payDateObj, businessTimezone),
        amount: finalAmountPaid,
        payment_method: resolvedPayMethodName,
        payment_method_account_id: resolvedPayAccId,
        notes: `Pembayaran ${source_platform || 'Invoice'} #${finalInvoiceNumber}`,
        created_at: payDateIso
      })
      if (payInsErr) {
        console.warn('Failed to insert initial payment to order_payments:', payInsErr.message)
      }
      if (resolvedPayMethodName !== order.payment_method) {
        await supabaseAdmin
          .from('orders')
          .update({ payment_method: resolvedPayMethodName })
          .eq('id', order.id)
        order.payment_method = resolvedPayMethodName
      }
    }

    // 5. Accounting Ledger Integration & Stock Reduction (Pass preloaded order with resolved payment_method_account_id)
    const syncRes = await syncOrderToLedger(order.id, supabaseAdmin, {
      ...order,
      payment_method_account_id: resolvedPayAccId
    })
    if (!syncRes.success) {
      throw new Error(syncRes.message)
    }

    invalidateInvoicesCache(businessId)

    return NextResponse.json({ success: true, order })

  } catch (err: any) {
    console.error('Create Invoice Error:', err)
    return NextResponse.json({ error: err.message || 'Internal server error' }, { status: 500 })
  }
}
