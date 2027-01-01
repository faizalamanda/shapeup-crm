import { recordStockMovements, StockMoveInput } from '@/lib/stockLedger'
import { recordCostingInBatch, recordCostingOutBatch } from '@/lib/costing'
import { NextResponse } from 'next/server'
import { ensureExpenseAccounts } from '@/lib/expenseLedger'
import { getApiContext } from '@/lib/apiContext'
import { formatLocalDateString, getBusinessTimezone } from '@/lib/localzone'
import type { SupabaseClient } from '@supabase/supabase-js'
import crypto from 'crypto'

function getIndonesianDateCode(dateStr?: string | null, timezone?: string | null): string {
  if (dateStr) {
    const match = dateStr.trim().match(/^(\d{4})-(\d{2})-(\d{2})/)
    if (match) return `${match[3]}${match[2]}${match[1]}`
  }
  const tz = getBusinessTimezone(timezone)
  const localYmd = formatLocalDateString(new Date(), tz) // YYYY-MM-DD
  const match = localYmd.match(/^(\d{4})-(\d{2})-(\d{2})/)
  if (match) return `${match[3]}${match[2]}${match[1]}`
  const now = new Date()
  return `${String(now.getDate()).padStart(2, '0')}${String(now.getMonth() + 1).padStart(2, '0')}${now.getFullYear()}`
}

function sanitizeStaffDeviceTag(tag?: string | null): string {
  return String(tag || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 6)
}

async function getBusinessTimezoneFromDb(
  supabaseAdmin: SupabaseClient,
  businessId: string
): Promise<string> {
  try {
    const { data } = await supabaseAdmin
      .from('businesses')
      .select('timezone')
      .eq('id', businessId)
      .maybeSingle()
    return getBusinessTimezone(data?.timezone)
  } catch {
    return getBusinessTimezone(null)
  }
}

async function generateNextOpnameNumber(
  supabaseAdmin: SupabaseClient,
  businessId: string,
  dateStr?: string | null,
  staffDeviceTag?: string | null,
  timezone?: string | null
): Promise<string> {
  const ddmmyyyy = getIndonesianDateCode(dateStr, timezone)
  const cleanTag = sanitizeStaffDeviceTag(staffDeviceTag)
  const prefix = cleanTag ? `OPN-${ddmmyyyy}-${cleanTag}-` : `OPN-${ddmmyyyy}-`

  const { data: matches } = await supabaseAdmin
    .from('stock_opname')
    .select('opname_number')
    .eq('business_id', businessId)
    .like('opname_number', `${prefix}%`)

  let maxCounter = 0
  if (matches) {
    for (const row of matches) {
      const suffix = String(row.opname_number || '').slice(prefix.length)
      if (/^\d+$/.test(suffix)) {
        const counter = parseInt(suffix, 10)
        if (counter > maxCounter) maxCounter = counter
      }
    }
  }

  return `${prefix}${String(maxCounter + 1).padStart(4, '0')}`
}

async function bumpOpnameNumber(
  supabaseAdmin: SupabaseClient,
  businessId: string,
  currentNumber: string,
  originalBaseNumber: string,
  dateStr?: string | null,
  staffDeviceTag?: string | null,
  timezone?: string | null,
  isAutoFormat?: boolean
): Promise<string> {
  if (isAutoFormat) {
    const effectiveTag =
      sanitizeStaffDeviceTag(staffDeviceTag) ||
      (currentNumber.match(/^OPN-(?:\d{8}|\d{6})-([A-Z0-9]{2,6})-\d+$/)?.[1] || '')
    const generated = await generateNextOpnameNumber(
      supabaseAdmin,
      businessId,
      dateStr,
      effectiveTag,
      timezone
    )
    const currMatch = currentNumber.match(/^(.+-)(\d+)$/)
    const genMatch = generated.match(/^(.+-)(\d+)$/)

    if (currMatch && genMatch && currMatch[1] === genMatch[1]) {
      const currCounter = parseInt(currMatch[2], 10)
      const genCounter = parseInt(genMatch[2], 10)
      if (genCounter <= currCounter) {
        return `${currMatch[1]}${String(currCounter + 1).padStart(4, '0')}`
      }
    }
    return generated
  }

  let currentSuffix = 1
  if (currentNumber.startsWith(`${originalBaseNumber}-`)) {
    const tail = currentNumber.slice(originalBaseNumber.length + 1)
    if (/^\d+$/.test(tail)) {
      currentSuffix = parseInt(tail, 10)
    }
  }

  const { data: matches } = await supabaseAdmin
    .from('stock_opname')
    .select('opname_number')
    .eq('business_id', businessId)
    .like('opname_number', `${originalBaseNumber}-%`)

  let maxSuffix = 1
  if (matches) {
    for (const row of matches) {
      const num = String(row.opname_number || '')
      if (num.startsWith(`${originalBaseNumber}-`)) {
        const tail = num.slice(originalBaseNumber.length + 1)
        if (/^\d+$/.test(tail)) {
          const parsed = parseInt(tail, 10)
          if (parsed > maxSuffix) maxSuffix = parsed
        }
      }
    }
  }

  const nextSuffix = Math.max(maxSuffix, currentSuffix) + 1
  return `${originalBaseNumber}-${nextSuffix}`
}

interface RequestOpnameItem {
  product_id: string
  variant_id?: string | null
  name?: string
  sku?: string | null
  recorded_quantity?: number
  actual_quantity: number | string
  cost_price?: number
}

interface NewJournalLine {
  transaction_id: string
  account_id: string
  debit: number
  credit: number
}

export async function GET(req: Request) {
  try {
    const ctx = await getApiContext()
    if (ctx.error) return ctx.error
    const { businessId, supabase, supabaseAdmin } = ctx

    const url = new URL(req.url)
    if (url.searchParams.get('action') === 'next_number') {
      const dateParam = url.searchParams.get('date')
      const tagParam = url.searchParams.get('tag')
      const tzParam = url.searchParams.get('timezone')
      const tz = tzParam
        ? getBusinessTimezone(tzParam)
        : await getBusinessTimezoneFromDb(supabaseAdmin, businessId)
      const next_number = await generateNextOpnameNumber(
        supabaseAdmin,
        businessId,
        dateParam,
        tagParam,
        tz
      )
      return NextResponse.json({ next_number })
    }

    const all = url.searchParams.get('all') === 'true'
    const pageParam = url.searchParams.get('page')
    const limitParam = url.searchParams.get('limit')
    const search = url.searchParams.get('search')?.trim() || ''

    if (all) {
      const { data: opnames, error: fetchErr } = await supabase
        .from('stock_opname')
        .select(`
          *,
          transactions (
            id,
            date,
            description,
            journal_lines (
              id,
              account_id,
              debit,
              credit,
              accounts (
                id,
                code,
                name,
                type
              )
            )
          )
        `)
        .eq('business_id', businessId)
        .order('date', { ascending: false })
        .order('created_at', { ascending: false })

      if (fetchErr) {
        return NextResponse.json({ error: fetchErr.message }, { status: 500 })
      }

      return NextResponse.json(opnames)
    }

    const page = Math.max(1, parseInt(pageParam || '1', 10))
    const limit = Math.max(1, parseInt(limitParam || '15', 10))
    const from = (page - 1) * limit
    const to = from + limit - 1

    let query = supabase
      .from('stock_opname')
      .select(`
        *,
        transactions (
          id,
          date,
          description,
          journal_lines (
            id,
            account_id,
            debit,
            credit,
            accounts (
              id,
              code,
              name,
              type
            )
          )
        )
      `, { count: 'exact' })
      .eq('business_id', businessId)

    if (search) {
      query = query.or(`opname_number.ilike.%${search}%,notes.ilike.%${search}%`)
    }

    const { data: opnames, count, error: fetchErr } = await query
      .order('date', { ascending: false })
      .order('created_at', { ascending: false })
      .range(from, to)

    if (fetchErr) {
      return NextResponse.json({ error: fetchErr.message }, { status: 500 })
    }

    return NextResponse.json({
      data: opnames || [],
      pagination: {
        page,
        limit,
        totalCount: count || 0,
        totalPages: Math.ceil((count || 0) / limit)
      }
    })
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Internal Server Error'
    return NextResponse.json({ error: message }, { status: 500 })
  }
}

export async function POST(req: Request) {
  try {
    const ctx = await getApiContext()
    if (ctx.error) return ctx.error
    const { businessId, supabase, supabaseAdmin } = ctx

    const body = await req.json().catch(() => null)
    if (!body) {
      return NextResponse.json({ error: 'Invalid request body' }, { status: 400 })
    }

    const {
      opname_number,
      date,
      notes,
      staff_device_tag,
      items // array: { product_id: string, name: string, recorded_quantity: number, actual_quantity: number }
    } = body

    if (!date || !items || !Array.isArray(items) || items.length === 0) {
      return NextResponse.json({ error: 'Missing required fields' }, { status: 400 })
    }

    const hasYmdDate = typeof date === 'string' && /^\d{4}-\d{2}-\d{2}/.test(date.trim())
    const businessTz = hasYmdDate ? null : await getBusinessTimezoneFromDb(supabaseAdmin, businessId)

    const rawOpnameNumber = typeof opname_number === 'string' ? opname_number.trim() : ''
    let finalOpnameNumber =
      rawOpnameNumber ||
      (await generateNextOpnameNumber(supabaseAdmin, businessId, date, staff_device_tag, businessTz))
    const isAutoFormat =
      !rawOpnameNumber || /^OPN-(?:\d{8}|\d{6})(?:-[A-Z0-9]{2,6})?-\d{4,}$/.test(finalOpnameNumber)
    const originalBaseNumber = finalOpnameNumber

    if (rawOpnameNumber) {
      const { data: existingOpname } = await supabaseAdmin
        .from('stock_opname')
        .select('id')
        .eq('business_id', businessId)
        .eq('opname_number', finalOpnameNumber)
        .maybeSingle()

      if (existingOpname) {
        finalOpnameNumber = await bumpOpnameNumber(
          supabaseAdmin,
          businessId,
          finalOpnameNumber,
          originalBaseNumber,
          date,
          staff_device_tag,
          businessTz,
          isAutoFormat
        )
      }
    }

    // Resolve accounts
    const accountMap = await ensureExpenseAccounts(businessId, supabase)
    const accPersediaan = accountMap['102000']
    const accPenyesuaian = accountMap['502000']

    if (!accPersediaan || !accPenyesuaian) {
      return NextResponse.json({ error: 'Required accounting accounts could not be resolved' }, { status: 500 })
    }

    // Fetch all products and variants in batch for cost price and initial stock fallback (chunked for high cardinality)
    const productIds = Array.from(new Set(items.map((i: RequestOpnameItem) => i.product_id).filter(Boolean)))
    const variantIds = Array.from(new Set(items.map((i: RequestOpnameItem) => i.variant_id).filter(Boolean))) as string[]

    let products: any[] = []
    if (productIds.length > 0) {
      const CHUNK = 300
      for (let i = 0; i < productIds.length; i += CHUNK) {
        const slice = productIds.slice(i, i + CHUNK)
        let { data: pChunk, error: pErr } = await supabase
          .from('products')
          .select('id, cost_price, stock_quantity, valuation_method')
          .in('id', slice)
          .eq('business_id', businessId)
        if (pErr && (pErr.code === '42703' || pErr.code === 'PGRST204' || String(pErr.message || '').includes('valuation_method'))) {
          const retry = await supabase
            .from('products')
            .select('id, cost_price, stock_quantity')
            .in('id', slice)
            .eq('business_id', businessId)
          pChunk = retry.data as any
          pErr = retry.error
        }
        if (pErr) return NextResponse.json({ error: `Failed to fetch products: ${pErr.message}` }, { status: 500 })
        if (pChunk) products = products.concat(pChunk)
      }
    }

    let variantsData: { id: string; cost_price: number | null; stock_quantity: number | null }[] = []
    if (variantIds.length > 0) {
      const CHUNK = 300
      for (let i = 0; i < variantIds.length; i += CHUNK) {
        const slice = variantIds.slice(i, i + CHUNK)
        const { data: vChunk, error: vErr } = await supabase
          .from('product_variants')
          .select('id, cost_price, stock_quantity')
          .in('id', slice)
        if (!vErr && vChunk) variantsData = variantsData.concat(vChunk)
      }
    }

    const productMap = new Map(products?.map(p => [p.id, p.cost_price || 0]) || [])
    const productStockMap = new Map(products?.map(p => [p.id, p.stock_quantity || 0]) || [])
    const productValuationMap = new Map(products?.map(p => [p.id, String(p.valuation_method || 'AVERAGE').toUpperCase()]) || [])
    const variantCostMap = new Map(variantsData.map(v => [v.id, v.cost_price || 0]))
    const variantStockMap = new Map(variantsData.map(v => [v.id, v.stock_quantity || 0]))

    // 1. Create Stock Opname Transaction in Ledger
    const { data: tx, error: txErr } = await supabase
      .from('transactions')
      .insert({
        business_id: businessId,
        date: date,
        description: `Stock Opname: ${finalOpnameNumber}`
      })
      .select('id')
      .single()

    if (txErr || !tx) {
      return NextResponse.json({ error: `Failed to create ledger transaction: ${txErr?.message}` }, { status: 500 })
    }

    const journalLines: NewJournalLine[] = []

    // Fetch true system stock directly from ledger per discrete item (Variant or Non-Variant)
    // Processed in concurrency-safe chunks of 25 to protect DB connection pool from exhaustion on large lists
    const resolvedBalances: { itemKey: string; system_stock: number }[] = []
    const CONCURRENCY_CHUNK = 25
    for (let i = 0; i < items.length; i += CONCURRENCY_CHUNK) {
      const itemChunk = items.slice(i, i + CONCURRENCY_CHUNK)
      const chunkRes = await Promise.all(
        itemChunk.map(async (item: RequestOpnameItem) => {
          const itemKey = item.variant_id ? `${item.product_id}_${item.variant_id}` : item.product_id

          let query = supabase
            .from('v_stock_moves_ledger')
            .select('product_id, variant_id, system_stock')
            .eq('product_id', item.product_id)

          if (item.variant_id) {
            query = query.eq('variant_id', item.variant_id)
          } else {
            query = query.is('variant_id', null)
          }

          const { data } = await query
            .order('created_at', { ascending: false })
            .limit(1)
            .maybeSingle()

          const fallbackStock = item.variant_id
            ? (variantStockMap.get(item.variant_id) ?? 0)
            : (productStockMap.get(item.product_id) ?? 0)

          const resolvedSystemStock = data?.system_stock !== undefined && data?.system_stock !== null
            ? data.system_stock
            : fallbackStock

          return { itemKey, system_stock: resolvedSystemStock }
        })
      )
      resolvedBalances.push(...chunkRes)
    }

    const balanceMap = new Map<string, number>()
    for (const row of resolvedBalances) {
      balanceMap.set(row.itemKey, row.system_stock)
    }

    // 2. Loop items to update quantities and construct journal lines
    for (const item of items) {
      const itemKey = item.variant_id ? `${item.product_id}_${item.variant_id}` : item.product_id
      
      // Override client's recorded_quantity with the Absolute Truth from Ledger
      const recQty = balanceMap.get(itemKey) ?? 0
      item.recorded_quantity = recQty // Mutate item so it gets saved correctly in items_json
      
      const actQty = parseFloat(String(item.actual_quantity)) || 0
      const diff = actQty - recQty

      if (diff === 0) continue

      const costPrice = item.variant_id
        ? (variantCostMap.get(item.variant_id) || productMap.get(item.product_id) || 0)
        : (productMap.get(item.product_id) || 0)
      const adjValue = Math.abs(diff) * costPrice

      if (adjValue > 0) {
        if (diff < 0) {
          // Shrinkage/Susut: Debit Penyesuaian Persediaan (Expense), Credit Persediaan (Asset)
          journalLines.push({
            transaction_id: tx.id,
            account_id: accPenyesuaian,
            debit: adjValue,
            credit: 0
          })
          journalLines.push({
            transaction_id: tx.id,
            account_id: accPersediaan,
            debit: 0,
            credit: adjValue
          })
        } else {
          // Excess/Lebih: Debit Persediaan (Asset), Credit Penyesuaian Persediaan (Expense/contra)
          journalLines.push({
            transaction_id: tx.id,
            account_id: accPersediaan,
            debit: adjValue,
            credit: 0
          })
          journalLines.push({
            transaction_id: tx.id,
            account_id: accPenyesuaian,
            debit: 0,
            credit: adjValue
          })
        }
      }
    }


    // Insert journal lines IF ANY
    if (journalLines.length > 0) {
      const { error: jlErr } = await supabase.from('journal_lines').insert(journalLines)
      if (jlErr) {
        await supabase.from('transactions').delete().eq('id', tx.id)
        return NextResponse.json({ error: `Failed to insert journal lines: ${jlErr.message}` }, { status: 500 })
      }
    } else {
      await supabase.from('transactions').delete().eq('id', tx.id)
    }

    // 3. Create stock opname entry (guaranteed duplicate-safe via monotonic bump + failsafe suffix)
    let stockOpname: any = null
    let soErr: any = null

    for (let attempt = 0; attempt < 11; attempt++) {
      const { data: insertedOpname, error: insertErr } = await supabase
        .from('stock_opname')
        .insert({
          business_id: businessId,
          transaction_id: journalLines.length > 0 ? tx.id : null,
          opname_number: finalOpnameNumber,
          date,
          notes,
          items_json: items
        })
        .select('*')
        .single()

      if (!insertErr && insertedOpname) {
        stockOpname = insertedOpname
        soErr = null
        if (attempt > 0 && journalLines.length > 0) {
          await supabase
            .from('transactions')
            .update({ description: `Stock Opname: ${finalOpnameNumber}` })
            .eq('id', tx.id)
        }
        break
      }

      soErr = insertErr
      if (insertErr?.code === '23505' && attempt < 10) {
        if (attempt < 9) {
          finalOpnameNumber = await bumpOpnameNumber(
            supabaseAdmin,
            businessId,
            finalOpnameNumber,
            originalBaseNumber,
            date,
            staff_device_tag,
            businessTz,
            isAutoFormat
          )
        } else {
          // 11th attempt: last-resort failsafe suffix under extreme burst concurrency
          const suffix = crypto.randomBytes(2).toString('hex').toUpperCase()
          finalOpnameNumber = `${originalBaseNumber}-${suffix}`
        }
        continue
      }
      break
    }

    if (soErr || !stockOpname) {
      if (journalLines.length > 0) {
        await supabase.from('transactions').delete().eq('id', tx.id)
      }
      return NextResponse.json({ error: `Failed to record stock opname: ${soErr?.message}` }, { status: 500 })
    }

    // Determine precise timestamp for stock_moves
    let moveCreatedAt = new Date().toISOString()
    if (date && !date.includes('T')) {
      const todayStr = new Date().toISOString().split('T')[0]
      if (date !== todayStr) {
        // Backdated opname: Set to end of day (23:59:59 WIB = 16:59:59 UTC)
        moveCreatedAt = `${date}T16:59:59.000Z`
      }
      // If date is today, moveCreatedAt remains the exact current time (new Date().toISOString())
    } else if (date && date.includes('T')) {
      moveCreatedAt = date
    }

    const opnameRef = stockOpname.opname_number || finalOpnameNumber || `OPN-${stockOpname.id.slice(0, 6)}`

    const isLayerProduct = (prodId: string): boolean => {
      const vm = productValuationMap.get(prodId) || 'AVERAGE'
      return vm === 'FIFO' || vm === 'LIFO'
    }

    // Record SaaS Stock Movement Ledger + Global Costing Engine for Opname Adjustments
    const opnameShrinkageItems: Array<{
      key: string
      productId: string
      variantId: string | null
      qty: number
      estimatedCost: number
    }> = []
    const opnameExcessItems: Array<{
      key: string
      productId: string
      variantId: string | null
      qty: number
      unitCost: number
      reference: string
      receivedAt: string
    }> = []

    const stockMoveInputs: StockMoveInput[] = items
      .map((item: RequestOpnameItem) => {
        const diff = (parseFloat(String(item.actual_quantity)) || 0) - (parseFloat(String(item.recorded_quantity)) || 0)
        const costPrice = item.variant_id
          ? (variantCostMap.get(item.variant_id) || productMap.get(item.product_id) || 0)
          : (productMap.get(item.product_id) || 0)
        const moveKey = item.variant_id ? `${item.product_id}_${item.variant_id}` : item.product_id

        // 0ms AVERAGE Fast-Path: only collect FIFO/LIFO items for layer mutations
        if (isLayerProduct(item.product_id)) {
          if (diff < 0) {
            opnameShrinkageItems.push({
              key: moveKey,
              productId: item.product_id,
              variantId: item.variant_id || null,
              qty: Math.abs(diff),
              estimatedCost: costPrice
            })
          } else if (diff > 0) {
            opnameExcessItems.push({
              key: moveKey,
              productId: item.product_id,
              variantId: item.variant_id || null,
              qty: diff,
              unitCost: costPrice,
              reference: opnameRef,
              receivedAt: moveCreatedAt
            })
          }
        }

        return {
          businessId,
          productId: item.product_id,
          variantId: item.variant_id || null,
          reference: opnameRef,
          qty: Math.abs(diff),
          unitCost: costPrice,
          type: 'adjustment' as const,
          sourceType: 'stock_opname' as const,
          sourceId: stockOpname.id,
          status: 'done' as const,
          createdAt: moveCreatedAt,
          // diff < 0 means shrinkage (negative adjustment), so we use a dummy origin_location_id
          originLocationId: diff < 0 ? '00000000-0000-0000-0000-000000000000' : null,
          destinationLocationId: null
        }
      })
      .filter((m: StockMoveInput) => m.qty > 0)

    if (stockMoveInputs.length > 0) {
      // 1. Insert stock_moves FIRST so failure cleanly rolls back stock_opname/tx with 0 orphan layer consumptions
      const moveRes = await recordStockMovements(stockMoveInputs, supabaseAdmin)
      if (moveRes.error) {
        await supabaseAdmin.from('stock_opname').delete().eq('id', stockOpname.id)
        if (journalLines.length > 0) {
          await supabaseAdmin.from('transactions').delete().eq('id', tx.id)
        }
        throw new Error(`Failed to record stock movements: ${moveRes.error}`)
      }

      // 2. For FIFO/LIFO shrinkage (diff < 0): consume layers & reconcile unit_cost + GL 502000/102000 variance
      let shrinkageVarianceTotal = 0
      if (opnameShrinkageItems.length > 0) {
        const { byKey } = await recordCostingOutBatch(supabaseAdmin, {
          businessId,
          sourceType: 'opname',
          sourceId: stockOpname.id,
          reference: opnameRef,
          consumedAt: moveCreatedAt,
          items: opnameShrinkageItems.map(i => ({
            key: i.key,
            productId: i.productId,
            variantId: i.variantId,
            qty: i.qty
          }))
        })

        // O(N) lookup & update stock_moves.unit_cost where FIFO/LIFO layer cost differed from cached cost_price
        const unitCostUpdates: Promise<unknown>[] = []
        for (const sItem of opnameShrinkageItems) {
          const res = byKey.get(sItem.key)
          if (res && res.method && res.method !== 'AVERAGE') {
            const actualUnitCost = Number(res.effective_unit_cost || 0)
            const actualTotal = Number(res.total_cogs || actualUnitCost * sItem.qty)
            const estimatedTotal = sItem.qty * sItem.estimatedCost
            shrinkageVarianceTotal += (actualTotal - estimatedTotal)

            if (Math.abs(actualUnitCost - sItem.estimatedCost) > 0.0001) {
              let updQuery = supabaseAdmin
                .from('stock_moves')
                .update({ unit_cost: actualUnitCost })
                .eq('business_id', businessId)
                .eq('source_type', 'stock_opname')
                .eq('source_id', stockOpname.id)
                .eq('product_id', sItem.productId)
                .not('origin_location_id', 'is', null)
              if (sItem.variantId) {
                updQuery = updQuery.eq('variant_id', sItem.variantId)
              } else {
                updQuery = updQuery.is('variant_id', null)
              }
              unitCostUpdates.push(Promise.resolve(updQuery))
            }
          }
        }
        if (unitCostUpdates.length > 0) {
          await Promise.all(unitCostUpdates)
        }
      }

      // 3. For FIFO/LIFO excess (diff > 0): create layers & sync cached cost_price
      if (opnameExcessItems.length > 0) {
        await recordCostingInBatch(supabaseAdmin, {
          businessId,
          sourceType: 'opname',
          sourceId: stockOpname.id,
          reference: opnameRef,
          receivedAt: moveCreatedAt,
          qtyAlreadyApplied: true,
          items: opnameExcessItems
        })
      }

      // 4. Reconcile FIFO/LIFO shrinkage variance on GL 502000/102000 (safe even if original tx was deleted when journalLines was empty)
      const roundedVar = Math.round(shrinkageVarianceTotal)
      if (roundedVar !== 0 && accPenyesuaian && accPersediaan) {
        let targetTxId: string | null = journalLines.length > 0 ? tx.id : null
        if (!targetTxId) {
          const { data: varTx } = await supabaseAdmin
            .from('transactions')
            .insert({
              business_id: businessId,
              date,
              description: `Stock Opname (Penyesuaian Layer): ${opnameRef}`
            })
            .select('id')
            .single()
          if (varTx?.id) {
            targetTxId = varTx.id
            await supabaseAdmin
              .from('stock_opname')
              .update({ transaction_id: targetTxId })
              .eq('id', stockOpname.id)
          }
        }

        if (targetTxId) {
          const varLines = roundedVar > 0
            ? [
                { transaction_id: targetTxId, account_id: accPenyesuaian, debit: roundedVar, credit: 0 },
                { transaction_id: targetTxId, account_id: accPersediaan, debit: 0, credit: roundedVar }
              ]
            : [
                { transaction_id: targetTxId, account_id: accPersediaan, debit: Math.abs(roundedVar), credit: 0 },
                { transaction_id: targetTxId, account_id: accPenyesuaian, debit: 0, credit: Math.abs(roundedVar) }
              ]
          await supabaseAdmin.from('journal_lines').insert(varLines)
        }
      }
    }

    // Self-heal cached stock_quantity if diff === 0 against ledger (trigger did not fire)
    // but product_variants.stock_quantity or products.stock_quantity had drifted from v_stock_moves_ledger.
    const driftedParentIds = new Set<string>()
    const variantSyncPromises: Promise<unknown>[] = []
    const productSyncPromises: Promise<unknown>[] = []

    for (const item of items as RequestOpnameItem[]) {
      const itemKey = item.variant_id ? `${item.product_id}_${item.variant_id}` : item.product_id
      const recQty = balanceMap.get(itemKey) ?? 0
      const actQty = parseFloat(String(item.actual_quantity)) || 0
      if (actQty - recQty !== 0) continue

      if (item.variant_id) {
        const cachedVarStock = variantStockMap.get(item.variant_id) ?? 0
        if (cachedVarStock !== recQty) {
          driftedParentIds.add(item.product_id)
          variantSyncPromises.push(
            Promise.resolve(
              supabaseAdmin
                .from('product_variants')
                .update({ stock_quantity: recQty })
                .eq('id', item.variant_id)
            )
          )
        }
      } else {
        const cachedProdStock = productStockMap.get(item.product_id) ?? 0
        if (cachedProdStock !== recQty) {
          productSyncPromises.push(
            Promise.resolve(
              supabaseAdmin
                .from('products')
                .update({ stock_quantity: recQty, updated_at: new Date().toISOString() })
                .eq('id', item.product_id)
                .eq('business_id', businessId)
            )
          )
        }
      }
    }

    if (variantSyncPromises.length > 0 || productSyncPromises.length > 0) {
      await Promise.all([...variantSyncPromises, ...productSyncPromises])
    }

    if (driftedParentIds.size > 0) {
      await Promise.all(
        Array.from(driftedParentIds).map(async (parentId) => {
          const { data: allVars } = await supabaseAdmin
            .from('product_variants')
            .select('stock_quantity')
            .eq('product_id', parentId)
          if (allVars && allVars.length > 0) {
            const totalVarStock = allVars.reduce((sum, v) => sum + Number(v.stock_quantity || 0), 0)
            await supabaseAdmin
              .from('products')
              .update({ stock_quantity: totalVarStock, updated_at: new Date().toISOString() })
              .eq('id', parentId)
              .eq('business_id', businessId)
          }
        })
      )
    }

    return NextResponse.json(stockOpname)
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : 'Internal Server Error'
    return NextResponse.json({ error: message }, { status: 500 })
  }
}
