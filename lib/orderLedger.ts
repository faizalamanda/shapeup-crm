import { SupabaseClient } from '@supabase/supabase-js'
import { generateItemizedHppJournalLines } from './hppHelper'
import { earnPointsForOrder, reversePointsForOrder } from '@/plugins/loyalty/helpers/loyaltyApi'
import { getOrCreateDefaultAccounts, getActivePaymentAccounts, resolvePaymentAccountFromCOA } from './accountHelper'
import { resolveOrderProducts, applyStockMovement } from './inventoryHelper'
import { postJournalTransaction } from './journalHelper'
import { calculateProductsHppBatch } from './recipeHelper'
import { extractOrderTaxSummary, validateBalancedJournalLines } from './taxEngine'
import { isUuid } from './utils'

const isCodOrder = (order: any) => {
  return (order.payment_method || '').toUpperCase().includes('COD')
}

// In-memory cache for integration settings per businessId
const integrationConfigCache: Record<string, {
  defaultHppPct: number
  stockReductionStatuses: Record<string, string[]>
  journalHppStatuses: Record<string, string[]>
  timestamp: number
}> = {}

export function invalidateIntegrationConfigCache(businessId?: string) {
  if (businessId) {
    delete integrationConfigCache[businessId]
  } else {
    for (const k of Object.keys(integrationConfigCache)) {
      delete integrationConfigCache[k]
    }
  }
}

async function getIntegrationConfigs(businessId: string, platform: string, supabase: SupabaseClient) {
  const now = Date.now()
  const pKey = platform.toLowerCase()
  const cached = integrationConfigCache[businessId]
  if (cached && (now - cached.timestamp < 60000) && cached.stockReductionStatuses[pKey]) {
    return {
      defaultHppPct: cached.defaultHppPct,
      stockReductionStatuses: cached.stockReductionStatuses[pKey] || ['shipped', 'completed'],
      journalHppStatuses: cached.journalHppStatuses[pKey] || ['shipped', 'completed']
    }
  }

  let defaultHppPct = 0
  let stockReductionStatuses = ['shipped', 'completed']
  let journalHppStatuses = ['shipped', 'completed']

  try {
    const { data: configRows } = await supabase
      .from('integrations')
      .select('platform_name, api_credentials')
      .filter('api_credentials->>business_id', 'eq', businessId)

    const mapConfig: Record<string, any> = {}
    if (Array.isArray(configRows)) {
      configRows.forEach((row) => {
        mapConfig[row.platform_name] = row.api_credentials || {}
      })
    }

    const globalCreds = mapConfig['global'] || {}
    if (typeof globalCreds.global_default_hpp_percentage === 'number') {
      defaultHppPct = Math.max(0, Math.min(100, globalCreds.global_default_hpp_percentage))
    }

    const platformCreds = mapConfig[pKey] || {}
    const useGlobal = platformCreds.use_global_settings !== false

    if (!useGlobal && Array.isArray(platformCreds.stock_reduction_status) && platformCreds.stock_reduction_status.length > 0) {
      stockReductionStatuses = platformCreds.stock_reduction_status
    } else if (Array.isArray(globalCreds.global_stock_reduction_status) && globalCreds.global_stock_reduction_status.length > 0) {
      stockReductionStatuses = globalCreds.global_stock_reduction_status
    }

    if (!useGlobal && Array.isArray(platformCreds.journal_hpp_status) && platformCreds.journal_hpp_status.length > 0) {
      journalHppStatuses = platformCreds.journal_hpp_status
    } else if (Array.isArray(globalCreds.global_journal_hpp_status) && globalCreds.global_journal_hpp_status.length > 0) {
      journalHppStatuses = globalCreds.global_journal_hpp_status
    }

    integrationConfigCache[businessId] = {
      defaultHppPct,
      stockReductionStatuses: { ...(cached?.stockReductionStatuses || {}), [pKey]: stockReductionStatuses },
      journalHppStatuses: { ...(cached?.journalHppStatuses || {}), [pKey]: journalHppStatuses },
      timestamp: now
    }
  } catch (err) {
    console.warn('Failed to load integration config:', err)
  }

  return { defaultHppPct, stockReductionStatuses, journalHppStatuses }
}

export async function syncOrderToLedger(
  orderId: string,
  supabase: SupabaseClient,
  preloadedOrder?: any,
  options?: { restoreBucket?: 'quarantine' | 'main' }
): Promise<{ success: boolean; message: string }> {
  try {
    // 1. Fetch the order if not preloaded
    let order = preloadedOrder
    if (!order || order.subtotal === undefined || order.items_json === undefined) {
      const { data: fetchedOrder, error: orderErr } = await supabase
        .from('orders')
        .select('*')
        .eq('id', orderId)
        .single()

      if (orderErr || !fetchedOrder) {
        throw new Error(`Order not found or error: ${orderErr?.message || 'unknown'}`)
      }
      order = fetchedOrder
    }

    const { business_id: businessId, order_number: orderNumber, status, grand_total } = order
    const platform = order.source_platform || 'WooCommerce'
    const isCod = isCodOrder(order)
    const items = Array.isArray(order.items_json) ? order.items_json : []

    // FIX: Parallelkan 2 calls independen (accounts + config)
    const [accountMap, integrationConfigResult] = await Promise.all([
      getOrCreateDefaultAccounts(businessId, supabase),
      getIntegrationConfigs(businessId, platform, supabase),
    ])

    const { defaultHppPct, stockReductionStatuses, journalHppStatuses } = integrationConfigResult
    const isDelayedJournalTrigger = journalHppStatuses.some((s: string) => ['processing', 'shipped', 'completed'].includes(s))

    // resolveOrderProducts dijalankan setelah config selesai (butuh defaultHppPct)
    const matchedProducts = await resolveOrderProducts(items, businessId, defaultHppPct, supabase)

    // 4. Fetch existing transactions — ALWAYS check DB to prevent duplicate sales/payment transactions
    let salesTx: any = undefined
    let paymentTx: any = undefined
    let reversalSalesTx: any = undefined
    let reversalPaymentTx: any = undefined

    const { data: txs, error: txsErr } = await supabase
      .from('transactions')
      .select('*, journal_lines(*)')
      .eq('order_id', orderId)

    if (txsErr) {
      throw new Error(`Failed to fetch existing transactions: ${txsErr.message}`)
    }

      const isSalesTx = (tx: any) => 
        (tx.description.includes('Penjualan') || tx.description.includes('Penerbitan') || tx.description.includes('Sales')) && 
        !tx.description.includes('Pembatalan') && !tx.description.includes('Retur') && !tx.description.includes('Refund') && !tx.description.includes('Reversal') && !tx.description.includes('Void')

      const isPaymentTx = (tx: any) => 
        (tx.description.includes('Pelunasan') || tx.description.includes('Pembayaran') || tx.description.includes('Payment')) && 
        !tx.description.includes('Pembatalan') && !tx.description.includes('Retur') && !tx.description.includes('Refund') && !tx.description.includes('Reversal') && !tx.description.includes('Void')

      const isReversalSalesTx = (tx: any) => 
        (tx.description.includes('Pembatalan') || tx.description.includes('Retur') || tx.description.includes('Refund') || tx.description.includes('Reversal') || tx.description.includes('Void')) && 
        (tx.description.includes('Penjualan') || tx.description.includes('Penerbitan') || tx.description.includes('Sales'))

      const isReversalPaymentTx = (tx: any) => 
        (tx.description.includes('Pembatalan') || tx.description.includes('Retur') || tx.description.includes('Refund') || tx.description.includes('Reversal')) && 
        (tx.description.includes('Pelunasan') || tx.description.includes('Pembayaran') || tx.description.includes('Payment'))

      const allSalesTxs = (txs || []).filter(isSalesTx)
      const allPaymentTxs = (txs || []).filter(isPaymentTx)
      salesTx = allSalesTxs.length > 0 ? allSalesTxs[allSalesTxs.length - 1] : undefined
      paymentTx = allPaymentTxs.length > 0 ? allPaymentTxs[allPaymentTxs.length - 1] : undefined
      reversalSalesTx = txs?.find(isReversalSalesTx)
      reversalPaymentTx = txs?.find(isReversalPaymentTx)

    // Determine payment date
    let paymentDate = order.order_date_utc || order.order_date || new Date().toISOString()
    if (platform === 'WooCommerce') {
      const raw = order.raw_source_data || {}
      if (isCod) {
        if (raw.date_completed_gmt) paymentDate = new Date(raw.date_completed_gmt.endsWith('Z') ? raw.date_completed_gmt : raw.date_completed_gmt + 'Z').toISOString()
        else if (raw.date_completed) paymentDate = new Date(raw.date_completed.includes('+') || raw.date_completed.endsWith('Z') ? raw.date_completed : raw.date_completed + '+07:00').toISOString()
        else paymentDate = order.order_date_utc || order.order_date || new Date().toISOString()
      } else {
        if (raw.date_paid_gmt) paymentDate = new Date(raw.date_paid_gmt.endsWith('Z') ? raw.date_paid_gmt : raw.date_paid_gmt + 'Z').toISOString()
        else if (raw.date_paid) paymentDate = new Date(raw.date_paid.includes('+') || raw.date_paid.endsWith('Z') ? raw.date_paid : raw.date_paid + '+07:00').toISOString()
        else paymentDate = order.order_date_utc || order.order_date || new Date().toISOString()
      }
    }

    const isInvoiceOrder = platform === 'Invoice' || Boolean(order.raw_source_data?.is_invoice) || String(orderNumber || '').startsWith('INV-')
    const isSalesTriggered = stockReductionStatuses.includes(status) || 
                             journalHppStatuses.includes(status) ||
                             status === 'shipped' ||
                             status === 'completed' ||
                             (isInvoiceOrder && status === 'processing')

    const orderRef = `Order #${orderNumber}`

    // Determine precise order / shipped move date
    let orderMoveDate: string | null = null
    const raw = order.raw_source_data || {}
    if (raw.date_shipped_gmt) orderMoveDate = new Date(raw.date_shipped_gmt + 'Z').toISOString()
    else if (raw.date_shipped) orderMoveDate = new Date(raw.date_shipped).toISOString()
    else if (raw.date_completed_gmt) orderMoveDate = new Date(raw.date_completed_gmt + 'Z').toISOString()
    else if (raw.date_completed) orderMoveDate = new Date(raw.date_completed).toISOString()

    const stockMoveTimestamp = orderMoveDate || order.order_date_utc || order.order_date || (order.updated_at ? new Date(order.updated_at).toISOString() : new Date().toISOString())

    // 6. State Machine for Transitions
    const activePaymentAccounts = await getActivePaymentAccounts(businessId, supabase)
    const resolveFallbackAccountId = (methodStr?: string | null, accountId?: string | null) => {
      const matched = resolvePaymentAccountFromCOA(activePaymentAccounts, methodStr, accountId)
      if (matched?.id) return matched.id
      const m = String(methodStr || '').toLowerCase()
      if (m === 'cash' || m.includes('tunai') || m.includes('kas pos')) {
        return accountMap['101000']
      }
      if (m.includes('bank utama') || m.includes('rekening bank')) {
        return accountMap['101100'] || accountMap['101200']
      }
      return accountMap['101200']
    }

    if (isSalesTriggered) {
      // 6.1 SALES POSTING
      let sharedHppMap: Map<string, any> | undefined
      const needsHpp = stockReductionStatuses.includes(status) || journalHppStatuses.includes(status)

      if (needsHpp && matchedProducts.length > 0) {
        const productIds = matchedProducts.map((m: any) => m.dbProduct?.id).filter(Boolean)
        if (productIds.length > 0) {
          sharedHppMap = await calculateProductsHppBatch(productIds, supabase)
        }
      }

      // Stock Deduction & Global Costing Engine — STRICTLY obey user settings (stockReductionStatuses)
      let actualCogsMap: Map<string, any> | undefined
      if (stockReductionStatuses.includes(status)) {
        actualCogsMap = await applyStockMovement(businessId, matchedProducts, 'deduct', orderRef, supabase, sharedHppMap, orderId, 'order', 'done', stockMoveTimestamp)
      } else if (journalHppStatuses.includes(status) && isUuid(orderId)) {
        // 0ms Fast-Path: only query priorConsumptions if any product or recipe ingredient uses FIFO/LIFO
        const hasLayerProduct = matchedProducts.some((m: any) => {
          const vm = String(m.dbProduct?.valuation_method || '').toUpperCase()
          if (vm === 'FIFO' || vm === 'LIFO') return true
          const hppInfo = m.dbProduct?.id ? sharedHppMap?.get(m.dbProduct.id) : undefined
          if (hppInfo?.isVariable && Array.isArray(hppInfo.ingredients)) {
            return hppInfo.ingredients.some((ing: any) => {
              const ingVm = String(ing?.ingredient?.valuation_method || '').toUpperCase()
              return ingVm === 'FIFO' || ingVm === 'LIFO'
            })
          }
          return false
        })

        if (hasLayerProduct) {
          // Edge-case safeguard: if stock was deducted at an earlier status (e.g. processing -> shipped),
          // hydrate actualCogsMap from already-recorded FIFO/LIFO consumptions so GL 501000/102000 stays exact.
          const { data: priorConsumptions } = await supabase
            .from('inventory_cost_consumptions')
            .select('product_id, variant_id, qty_consumed, total_cost')
            .eq('business_id', businessId)
            .eq('source_type', 'order')
            .eq('source_id', orderId)

          if (Array.isArray(priorConsumptions) && priorConsumptions.length > 0) {
            const agg = new Map<string, { qty: number; total: number }>()
            for (const c of priorConsumptions) {
              const k = c.variant_id ? `${c.product_id}_${c.variant_id}` : c.product_id
              const prev = agg.get(k) || { qty: 0, total: 0 }
              agg.set(k, {
                qty: prev.qty + Number(c.qty_consumed || 0),
                total: prev.total + Number(c.total_cost || 0)
              })
            }
            actualCogsMap = new Map()
            for (const [k, v] of agg.entries()) {
              if (v.qty > 0) {
                actualCogsMap.set(k, {
                  success: true,
                  method: 'FIFO',
                  total_cogs: v.total,
                  effective_unit_cost: v.total / v.qty,
                  shortage_qty: 0,
                  consumptions: []
                })
              }
            }
          }
        }
      }

      // Check if it's a partial commit (tx exists but has 0 lines)
      const isPartialCommit = salesTx && salesTx.journal_lines && salesTx.journal_lines.length === 0
      const shouldCreateSalesLines = !salesTx || isPartialCommit

      if (shouldCreateSalesLines) {
        let sub = parseFloat(order.subtotal) || 0
        const ship = parseFloat(order.shipping_cost) || 0
        const fee = parseFloat(order.other_fees) || 0
        const disc = parseFloat(order.discount_amount) || 0
        const grand = parseFloat(order.grand_total) || 0

        const taxSummary = extractOrderTaxSummary(order)
        const applyTaxLines = taxSummary.hasTax && (isInvoiceOrder || taxSummary.taxLines.length > 0)

        // Validate custom tax COA account IDs against this business's accounts (0 extra queries when using default 201200/105100)
        const validCustomAccIds = new Set<string>()
        if (applyTaxLines && taxSummary.taxLines.length > 0) {
          const customIds = Array.from(
            new Set(
              taxSummary.taxLines
                .map(t => t.account_id)
                .filter(
                  (id): id is string =>
                    isUuid(id) && id !== accountMap['201200'] && id !== accountMap['105100']
                )
            )
          )
          if (customIds.length > 0) {
            const { data: verifiedAccs } = await supabase
              .from('accounts')
              .select('id')
              .eq('business_id', businessId)
              .in('id', customIds)
            for (const row of verifiedAccs || []) {
              if (row?.id) validCustomAccIds.add(row.id)
            }
          }
        }

        const resolveSafeTaxAccountId = (requestedId: string | null | undefined, defaultAccId: string) => {
          if (isUuid(requestedId) && (requestedId === defaultAccId || validCustomAccIds.has(requestedId))) {
            return requestedId
          }
          return defaultAccId
        }

        // Fallback: If subtotal is empty/0 but grand_total exists (e.g. WooCommerce/custom imports without subtotal column)
        if (sub <= 0 && grand > 0) {
          sub = Math.max(0, grand - ship - fee + disc)
        }

        const journalLines: any[] = []

        // Debit: Piutang
        if (grand > 0) journalLines.push({ account_id: accountMap['103000'], debit: grand, credit: 0 })
        else if (grand < 0) journalLines.push({ account_id: accountMap['103000'], debit: 0, credit: Math.abs(grand) })

        // Debit: Diskon
        if (disc > 0) journalLines.push({ account_id: accountMap['401100'], debit: disc, credit: 0 })

        // Debit: Withholding Tax (e.g. PPh 23 Prepaid Tax Asset 105100)
        if (applyTaxLines) {
          for (const tLine of taxSummary.taxLines) {
            if (tLine.tax_type === 'withholding_tax' && tLine.tax_amount > 0) {
              const accId = resolveSafeTaxAccountId(tLine.account_id, accountMap['105100'])
              journalLines.push({ account_id: accId, debit: tLine.tax_amount, credit: 0 })
            }
          }
        }

        // Credit: Pendapatan (extract salesTaxTotal when tax_mode === 'inclusive')
        const revenueCredit = applyTaxLines && taxSummary.isInclusive
          ? Math.max(0, sub - taxSummary.salesTaxTotal)
          : sub
        if (revenueCredit > 0) journalLines.push({ account_id: accountMap['401000'], debit: 0, credit: revenueCredit })

        // Credit: Ongkir
        if (ship > 0) journalLines.push({ account_id: accountMap['402000'], debit: 0, credit: ship })

        // Credit/Debit: Admin
        if (fee > 0) journalLines.push({ account_id: accountMap['403000'], debit: 0, credit: fee })
        else if (fee < 0) journalLines.push({ account_id: accountMap['403000'], debit: Math.abs(fee), credit: 0 })

        // Credit: Sales Tax Payable (e.g. PPN / PB1 Liability 201200)
        if (applyTaxLines) {
          const salesTaxLines = taxSummary.taxLines.filter(
            tLine => tLine.tax_type === 'sales_tax' && tLine.tax_amount > 0
          )
          if (salesTaxLines.length > 0) {
            for (const tLine of salesTaxLines) {
              const accId = resolveSafeTaxAccountId(tLine.account_id, accountMap['201200'])
              journalLines.push({ account_id: accId, debit: 0, credit: tLine.tax_amount })
            }
          } else if (taxSummary.salesTaxTotal > 0) {
            journalLines.push({ account_id: accountMap['201200'], debit: 0, credit: taxSummary.salesTaxTotal })
          }

          const balCheck = validateBalancedJournalLines(journalLines)
          if (!balCheck.balanced) {
            if (Math.abs(balCheck.diff) <= 5) {
              const revLine = journalLines.find(l => l.account_id === accountMap['401000'] && l.credit > 0)
              if (revLine && revLine.credit + balCheck.diff >= 0) {
                revLine.credit += balCheck.diff
              }
            } else {
              console.warn('[orderLedger] Sales journal imbalance detected:', balCheck)
            }
          }
        }

        // HPP Lines — reuse sharedHppMap & actualCogsMap (Global Costing Engine)
        if (journalHppStatuses.includes(status)) {
          const { journalLines: hppLines } = await generateItemizedHppJournalLines(
            matchedProducts,
            accountMap,
            'temp',
            supabase,
            sharedHppMap,
            actualCogsMap
          )
          if (hppLines.length > 0) journalLines.push(...hppLines)
        }

        let salesDate = order.order_date_utc || order.order_date || new Date().toISOString()
        // Setting No. 2: Jika jurnal dipicu pada status processing, shipped, atau completed, gunakan timestamp operasional/pembayaran
        if (isDelayedJournalTrigger) {
          if (paymentDate && !isCod) {
            salesDate = paymentDate
          } else if (orderMoveDate) {
            salesDate = orderMoveDate
          }
        }

        if (isPartialCommit && salesTx) {
          const dbJournalLines = journalLines.map(line => ({
            transaction_id: salesTx.id,
            account_id: line.account_id,
            debit: line.debit || 0,
            credit: line.credit || 0
          }))
          await supabase.from('journal_lines').insert(dbJournalLines)
        } else {
          await postJournalTransaction(
            businessId, 
            orderId, 
            salesDate, 
            `Penjualan ${platform} #${orderNumber}`, 
            journalLines, 
            supabase,
            false // Always check existing to prevent duplicate transactions
          )
        }
      } else {
        // Fallback for HPP if salesTx exists but missed HPP lines (e.g., Two-Stage Invoice processing -> shipped)
        const existingLines = salesTx.journal_lines || []
        const hasHppLine = existingLines.some((jl: any) => jl.account_id === accountMap['501000'])
        
        if (!hasHppLine && journalHppStatuses.includes(status)) {
          const { journalLines: hppLines } = await generateItemizedHppJournalLines(
            matchedProducts,
            accountMap,
            salesTx.id,
            supabase,
            sharedHppMap,
            actualCogsMap
          )
          if (hppLines.length > 0) {
            const dbHppLines = hppLines.map((line: any) => ({
              transaction_id: salesTx.id,
              account_id: line.account_id,
              debit: line.debit || 0,
              credit: line.credit || 0
            }))
            await supabase.from('journal_lines').insert(dbHppLines)
          }
        }

        // Align salesTx.date dengan Setting No. 2 (journalHppStatuses) jika berbeda
        let expectedSalesDate = order.order_date_utc || order.order_date || new Date().toISOString()
        if (isDelayedJournalTrigger) {
          if (paymentDate && !isCod) {
            expectedSalesDate = paymentDate
          } else if (orderMoveDate) {
            expectedSalesDate = orderMoveDate
          }
        }
        if (salesTx && expectedSalesDate && salesTx.date !== expectedSalesDate) {
          await supabase.from('transactions').update({ date: expectedSalesDate }).eq('id', salesTx.id)
          salesTx.date = expectedSalesDate
        }
      }
    }

    // 6.2 PAYMENT POSTING (Decoupled from isSalesTriggered so payments on pending/draft or completed orders always journalize)
    const isReversalOrderStatus = ['cancelled', 'failed', 'refunded', 'returned'].includes(status)
    if (!isReversalOrderStatus) {
      const numGrandTotal = parseFloat(grand_total) || 0
      const rawOrderData = order.raw_source_data || {}
      const hasDatePaid = !!rawOrderData.date_paid
      const isWooNonCodPaid = platform === 'WooCommerce' && !isCod && (hasDatePaid || ['processing', 'shipped', 'completed'].includes(status))
      const isExplicitPaid = order.payment_status === 'paid' || (order.amount_paid !== undefined && Number(order.amount_paid) >= numGrandTotal - 0.01 && numGrandTotal > 0)
      const isPartialPaid = order.payment_status === 'partial' || (Number(order.amount_paid) > 0 && Number(order.amount_paid) < numGrandTotal)
      // Decoupled protection: do not treat invoice as auto-paid on status: 'completed' if explicitly marked unpaid
      const isCompletedPaid = status === 'completed' && order.payment_status !== 'unpaid' && (order.payment_status !== 'partial' || Number(order.amount_paid || 0) >= numGrandTotal)
      const isOrderPaid = isExplicitPaid || isWooNonCodPaid || isPartialPaid || (isCompletedPaid && order.payment_status !== 'unpaid')

      if (isOrderPaid) {
        // Check if order_payments already has entries (exclude voided/refunded payments)
        const { data: allOrderPays } = await supabase
          .from('order_payments')
          .select('*')
          .eq('order_id', orderId)
          .order('created_at', { ascending: true })

        const reversedIds = new Set(
          (allOrderPays || [])
            .filter((p: any) => p.payment_kind === 'void' || p.payment_kind === 'refund')
            .map((p: any) => p.voided_payment_id)
            .filter(Boolean)
        )
        const existingOrderPays = (allOrderPays || []).filter(
          (p: any) => p.payment_kind === 'payment' && !reversedIds.has(p.id)
        )

        let paymentLines: any[] = []
        let totalPaymentAmount = 0
        let effectivePostResult: any = null

        const existingTxIds = new Set((txs || []).map((t: any) => t.id))

        // Check if existing paymentTxs belong to already-voided payments
        const voidedTxIds = new Set(
          (allOrderPays || [])
            .filter((p: any) => p.payment_kind === 'payment' && reversedIds.has(p.id) && p.transaction_id)
            .map((p: any) => p.transaction_id)
        )
        const activePaymentTxs = allPaymentTxs.filter((tx: any) => !voidedTxIds.has(tx.id))
        const activePaymentTx = activePaymentTxs.length > 0 ? activePaymentTxs[activePaymentTxs.length - 1] : undefined

        if (!activePaymentTx) {
          if (existingOrderPays && existingOrderPays.length > 0) {
            if (existingOrderPays[0].created_at) {
              paymentDate = existingOrderPays[0].created_at
            } else if (existingOrderPays[0].date) {
              paymentDate = `${existingOrderPays[0].date}T12:00:00Z`
            }
            // Multi-tender / Split / Partial payment from order_payments
            for (const p of existingOrderPays) {
              const pAmt = Number(p.amount) || 0
              if (pAmt <= 0) continue
              const accId = p.payment_method_account_id || resolveFallbackAccountId(p.payment_method)
              paymentLines.push({
                account_id: accId,
                debit: pAmt,
                credit: 0
              })
              totalPaymentAmount += pAmt
            }
            if (totalPaymentAmount > 0) {
              paymentLines.push({
                account_id: accountMap['103000'],
                debit: 0,
                credit: totalPaymentAmount
              })
            }
          } else {
            // Single-payment fallback (e.g. WooCommerce or legacy orders)
            const payAccId = isCod ? accountMap['101000'] : resolveFallbackAccountId(order.payment_method, order.payment_method_account_id)
            const effectivePayAmount = isPartialPaid ? Number(order.amount_paid) : numGrandTotal
            if (effectivePayAmount > 0) {
              paymentLines = [
                { account_id: payAccId, debit: effectivePayAmount, credit: 0 },
                { account_id: accountMap['103000'], debit: 0, credit: effectivePayAmount }
              ]
              totalPaymentAmount = effectivePayAmount
            }
          }

          if (paymentLines.length > 0 && totalPaymentAmount > 0) {
            const firstUnlinkedRef = existingOrderPays?.[0]?.id ? ` (Ref ${String(existingOrderPays[0].id).slice(0, 8)})` : ''
            effectivePostResult = await postJournalTransaction(
              businessId,
              orderId,
              paymentDate,
              paymentTx ? `Pembayaran ${platform} #${orderNumber}${firstUnlinkedRef}` : `Pembayaran ${platform} #${orderNumber}`,
              paymentLines,
              supabase,
              false // Always check existing to prevent duplicate transactions
            )

            // Link transaction_id back to order_payments if they existed without transaction_id
            if (effectivePostResult?.transactionId && existingOrderPays && existingOrderPays.length > 0) {
              for (const p of existingOrderPays) {
                const resolvedAcc = p.payment_method_account_id || resolveFallbackAccountId(p.payment_method)
                await supabase
                  .from('order_payments')
                  .update({
                    transaction_id: effectivePostResult.transactionId,
                    payment_method_account_id: resolvedAcc
                  })
                  .eq('id', p.id)
              }
            }
          }
        } else if (activePaymentTx && existingOrderPays && existingOrderPays.length > 0) {
          // Post any unlinked or orphaned active payments (e.g. replacement payment or installment payment)
          const unlinkedPays = existingOrderPays.filter(
            (p: any) => (!p.transaction_id || !existingTxIds.has(p.transaction_id)) && Number(p.amount) > 0
          )
          for (const p of unlinkedPays) {
            const pAmt = Number(p.amount) || 0
            if (pAmt <= 0) continue
            const accId = p.payment_method_account_id || resolveFallbackAccountId(p.payment_method)
            const pDate = p.created_at || (p.date ? `${p.date}T12:00:00Z` : paymentDate)
            const pLines = [
              { account_id: accId, debit: pAmt, credit: 0 },
              { account_id: accountMap['103000'], debit: 0, credit: pAmt }
            ]
            const installmentTx = await postJournalTransaction(
              businessId,
              orderId,
              pDate,
              `Pembayaran ${platform} #${orderNumber} (${p.notes || `Ref ${String(p.id).slice(0, 8)}`})`,
              pLines,
              supabase,
              false
            )
            if (installmentTx?.transactionId) {
              await supabase
                .from('order_payments')
                .update({
                  transaction_id: installmentTx.transactionId,
                  payment_method_account_id: accId
                })
                .eq('id', p.id)
            }
          }
        }

        // 6.3 RECORD UNIFIED ORDER PAYMENT ENTRY (Single Source of Truth)
        // If order_payments has 0 rows, ensure a line is inserted so Payment History is never blank
        let finalAmountPaid = isPartialPaid ? Number(order.amount_paid) : numGrandTotal
        if (!existingOrderPays || existingOrderPays.length === 0) {
          try {
            const txId = effectivePostResult?.transactionId || paymentTx?.id || null
            const cashReceived = Number(order.cash_received || rawOrderData.cash_received || 0)
            const changeAmount = Number(order.change_amount || rawOrderData.change_amount || 0)
            const isCashMethod = String(order.payment_method || '').toLowerCase() === 'cash' || String(order.payment_method || '').toLowerCase().includes('tunai')
            const fallbackPayAccId = isCod ? accountMap['101000'] : resolveFallbackAccountId(order.payment_method, order.payment_method_account_id)
            const effectivePayAmount = totalPaymentAmount > 0 ? totalPaymentAmount : (isPartialPaid ? Number(order.amount_paid) : numGrandTotal)

            const { error: fallbackPayErr } = await supabase.from('order_payments').insert({
              payment_kind: 'payment',
              business_id: businessId,
              order_id: orderId,
              transaction_id: txId,
              shift_id: order.shift_id || null,
              date: paymentDate ? paymentDate.split('T')[0] : new Date().toISOString().split('T')[0],
              amount: effectivePayAmount,
              payment_method: order.payment_method || (isCod ? 'Cash/COD' : 'Bank Transfer'),
              payment_method_account_id: fallbackPayAccId,
              cash_received: cashReceived || (isCashMethod ? effectivePayAmount : 0),
              change_amount: changeAmount,
              notes: `Pembayaran ${platform} #${orderNumber}`,
              created_at: paymentDate || new Date().toISOString()
            })
            if (fallbackPayErr) {
              console.warn('[orderLedger] Fallback order_payments insert error:', fallbackPayErr.message)
            }
            finalAmountPaid = effectivePayAmount
          } catch (payErr) {
            console.warn('[orderLedger] Failed to record fallback order_payments entry:', payErr)
          }
        } else {
          const totalInflow = (allOrderPays || []).reduce(
            (sum: number, p: any) => sum + (p.payment_kind === 'payment' ? Number(p.amount) || 0 : 0),
            0
          )
          const totalOutflow = (allOrderPays || []).reduce(
            (sum: number, p: any) =>
              sum + (p.payment_kind === 'void' || p.payment_kind === 'refund' ? Number(p.amount) || 0 : 0),
            0
          )
          finalAmountPaid = Math.max(0, totalInflow - totalOutflow)
        }

        // 6.4 SYNCHRONIZE orders.payment_status & orders.amount_paid
        const finalPaymentStatus: 'paid' | 'partial' | 'unpaid' = 
          finalAmountPaid >= numGrandTotal - 0.01 ? 'paid' : (finalAmountPaid > 0 ? 'partial' : 'unpaid')

        if (order.payment_status !== finalPaymentStatus || Number(order.amount_paid) !== finalAmountPaid) {
          await supabase.from('orders').update({
            payment_status: finalPaymentStatus,
            amount_paid: finalAmountPaid
          }).eq('id', orderId)
        }
      } else if (isCod && status !== 'completed') {
        if (paymentTx && !reversalPaymentTx) {
          const reversalLines = paymentTx.journal_lines.map((line: any) => ({
            account_id: line.account_id,
            debit: line.credit,
            credit: line.debit
          }))
          await postJournalTransaction(
            businessId,
            orderId,
            new Date().toISOString(),
            `Pembatalan Pembayaran ${platform} #${orderNumber}`,
            reversalLines,
            supabase
          )
        }
      }
    }

    if (status === 'cancelled' || status === 'failed') {
      if (salesTx && !reversalSalesTx) {
        const restoreBucket = options?.restoreBucket || preloadedOrder?.restore_bucket
        await applyStockMovement(businessId, matchedProducts, 'restore', orderRef, supabase, undefined, orderId, 'order', 'pending', undefined, restoreBucket)
        const reversalLines = salesTx.journal_lines.map((line: any) => ({
          account_id: line.account_id,
          debit: line.credit,
          credit: line.debit
        }))
        await postJournalTransaction(
          businessId, orderId, new Date().toISOString(), `Pembatalan Penjualan ${platform} #${orderNumber}`, reversalLines, supabase
        )
      }
      if (!reversalPaymentTx) {
        let reversalLines: any[] = []
        // Always check active unvoided payments from order_payments first so we never double-reverse voided payments
        const { data: allPaysForRev } = await supabase
          .from('order_payments')
          .select('*')
          .eq('order_id', orderId)

        const voidedOrRefundedIds = new Set(
          (allPaysForRev || [])
            .filter((p: any) => p.payment_kind === 'void' || p.payment_kind === 'refund')
            .map((p: any) => p.voided_payment_id)
            .filter(Boolean)
        )
        const paysToReverse = (allPaysForRev || []).filter(
          (p: any) => p.payment_kind === 'payment' && !voidedOrRefundedIds.has(p.id)
        )

        if (paysToReverse && paysToReverse.length > 0) {
          let totalRevAmt = 0
          for (const p of paysToReverse) {
            const pAmt = Number(p.amount) || 0
            if (pAmt <= 0) continue
            const accId = p.payment_method_account_id || resolveFallbackAccountId(p.payment_method)
            reversalLines.push({
              account_id: accId,
              debit: 0,
              credit: pAmt
            })
            totalRevAmt += pAmt
          }
          if (totalRevAmt > 0) {
            reversalLines.unshift({
              account_id: accountMap['103000'],
              debit: totalRevAmt,
              credit: 0
            })
          }
        } else if ((!allPaysForRev || allPaysForRev.length === 0) && paymentTx && paymentTx.journal_lines && paymentTx.journal_lines.length > 0) {
          reversalLines = paymentTx.journal_lines.map((line: any) => ({
            account_id: line.account_id,
            debit: line.credit,
            credit: line.debit
          }))
        }

        if (reversalLines.length > 0) {
          await postJournalTransaction(
            businessId, orderId, new Date().toISOString(), `Pembatalan Pembayaran ${platform} #${orderNumber}`, reversalLines, supabase
          )
        }
      }
    }

    else if (status === 'refunded') {
      if (salesTx && !reversalSalesTx) {
        const nonCogsLines = salesTx.journal_lines.filter((line: any) => {
          return line.account_id !== accountMap['501000'] && line.account_id !== accountMap['102000']
        })
        const reversalLines = nonCogsLines.map((line: any) => ({
          account_id: line.account_id,
          debit: line.credit,
          credit: line.debit
        }))
        await postJournalTransaction(
          businessId, orderId, new Date().toISOString(), `Refund Penjualan ${platform} #${orderNumber}`, reversalLines, supabase
        )
      }
      if (!reversalPaymentTx) {
        let reversalLines: any[] = []
        const { data: allPaysForRev } = await supabase
          .from('order_payments')
          .select('*')
          .eq('order_id', orderId)

        const voidedOrRefundedIds = new Set(
          (allPaysForRev || [])
            .filter((p: any) => p.payment_kind === 'void' || p.payment_kind === 'refund')
            .map((p: any) => p.voided_payment_id)
            .filter(Boolean)
        )
        const paysToReverse = (allPaysForRev || []).filter(
          (p: any) => p.payment_kind === 'payment' && !voidedOrRefundedIds.has(p.id)
        )

        if (paysToReverse && paysToReverse.length > 0) {
          let totalRevAmt = 0
          for (const p of paysToReverse) {
            const pAmt = Number(p.amount) || 0
            if (pAmt <= 0) continue
            const accId = p.payment_method_account_id || resolveFallbackAccountId(p.payment_method)
            reversalLines.push({
              account_id: accId,
              debit: 0,
              credit: pAmt
            })
            totalRevAmt += pAmt
          }
          if (totalRevAmt > 0) {
            reversalLines.unshift({
              account_id: accountMap['103000'],
              debit: totalRevAmt,
              credit: 0
            })
          }
        } else if ((!allPaysForRev || allPaysForRev.length === 0) && paymentTx && paymentTx.journal_lines && paymentTx.journal_lines.length > 0) {
          reversalLines = paymentTx.journal_lines.map((line: any) => ({
            account_id: line.account_id,
            debit: line.credit,
            credit: line.debit
          }))
        }

        if (reversalLines.length > 0) {
          await postJournalTransaction(
            businessId, orderId, new Date().toISOString(), `Refund Pembayaran ${platform} #${orderNumber}`, reversalLines, supabase
          )
        }
      }
    }

    else if (status === 'returned') {
      if (salesTx && !reversalSalesTx) {
        await applyStockMovement(businessId, matchedProducts, 'restore', orderRef, supabase, undefined, orderId, 'order', 'pending')
        const reversalLines = salesTx.journal_lines.map((line: any) => ({
          account_id: line.account_id,
          debit: line.credit,
          credit: line.debit
        }))
        await postJournalTransaction(
          businessId, orderId, new Date().toISOString(), `Retur Penjualan ${platform} #${orderNumber}`, reversalLines, supabase
        )
      }
      if (!reversalPaymentTx) {
        let reversalLines: any[] = []
        const { data: allPaysForRev } = await supabase
          .from('order_payments')
          .select('*')
          .eq('order_id', orderId)

        const voidedOrRefundedIds = new Set(
          (allPaysForRev || [])
            .filter((p: any) => p.payment_kind === 'void' || p.payment_kind === 'refund')
            .map((p: any) => p.voided_payment_id)
            .filter(Boolean)
        )
        const paysToReverse = (allPaysForRev || []).filter(
          (p: any) => p.payment_kind === 'payment' && !voidedOrRefundedIds.has(p.id)
        )

        if (paysToReverse && paysToReverse.length > 0) {
          let totalRevAmt = 0
          for (const p of paysToReverse) {
            const pAmt = Number(p.amount) || 0
            if (pAmt <= 0) continue
            const accId = p.payment_method_account_id || resolveFallbackAccountId(p.payment_method)
            reversalLines.push({
              account_id: accId,
              debit: 0,
              credit: pAmt
            })
            totalRevAmt += pAmt
          }
          if (totalRevAmt > 0) {
            reversalLines.unshift({
              account_id: accountMap['103000'],
              debit: totalRevAmt,
              credit: 0
            })
          }
        } else if ((!allPaysForRev || allPaysForRev.length === 0) && paymentTx && paymentTx.journal_lines && paymentTx.journal_lines.length > 0) {
          reversalLines = paymentTx.journal_lines.map((line: any) => ({
            account_id: line.account_id,
            debit: line.credit,
            credit: line.debit
          }))
        }

        if (reversalLines.length > 0) {
          await postJournalTransaction(
            businessId, orderId, new Date().toISOString(), `Retur Pembayaran ${platform} #${orderNumber}`, reversalLines, supabase
          )
        }
      }
    }

    // 6.4 RECORD REFUND EVENT (append-only) when a paid order is reversed
    const isReversalStatus = ['cancelled', 'failed', 'refunded', 'returned'].includes(status)
      || (isCod && status !== 'completed' && !!paymentTx)
    if (isReversalStatus) {
      try {
        const { data: pays } = await supabase
          .from('order_payments')
          .select('id, payment_kind, amount, payment_method, payment_method_account_id, shift_id, voided_payment_id')
          .eq('order_id', orderId)

        const allPayments = (pays || []).filter((p: any) => p.payment_kind === 'payment')
        const alreadyReversedIds = new Set(
          (pays || [])
            .filter((p: any) => p.payment_kind === 'refund' || p.payment_kind === 'void')
            .map((p: any) => p.voided_payment_id)
            .filter(Boolean)
        )

        // Find active payments not yet reversed/voided
        const paymentsToRefund = allPayments.filter((p: any) => !alreadyReversedIds.has(p.id))

        if (paymentsToRefund.length > 0) {
          const rawActiveShiftId = preloadedOrder?.current_shift_id || order.shift_id || null
          const activeRefundShiftId = typeof rawActiveShiftId === 'string' && rawActiveShiftId.trim() ? rawActiveShiftId : null

          const refundInserts = paymentsToRefund.map((orig: any) => {
            const isCash = String(orig.payment_method || '').toLowerCase() === 'cash'
            return {
              payment_kind: 'refund',
              business_id: businessId,
              order_id: orderId,
              // Attribute cash refund to the currently active shift (current drawer payout)
              shift_id: (isCash && activeRefundShiftId) ? activeRefundShiftId : (orig.shift_id || null),
              date: new Date().toISOString().split('T')[0],
              amount: orig.amount,
              payment_method: orig.payment_method,
              payment_method_account_id: orig.payment_method_account_id,
              voided_payment_id: orig.id,
              notes: `Refund/Pembatalan ${platform} #${orderNumber}`
            }
          })

          const { error: refErr } = await supabase.from('order_payments').insert(refundInserts)
          if (refErr) {
            console.error('[orderLedger] order_payments refund insert error:', refErr.message)
            throw new Error(`Gagal mencatat rincian refund pembayaran: ${refErr.message}`)
          }
        }

        // Update orders table payment status to unpaid and amount_paid to 0
        await supabase
          .from('orders')
          .update({
            payment_status: 'unpaid',
            amount_paid: 0
          })
          .eq('id', orderId)
      } catch (refundErr: any) {
        console.error('[orderLedger] Failed to record refund event:', refundErr)
        throw refundErr
      }
    }

    // Loyalty Hooks
    if (order.customer_id) {
      try {
        if (status === 'completed') {
          await earnPointsForOrder(supabase, {
            businessId,
            customerId: order.customer_id,
            orderId,
            orderAmount: Math.round(parseFloat(grand_total) || 0),
            orderNumber: order.order_number || orderId,
          })
        } else if (status === 'cancelled' || status === 'failed' || status === 'refunded' || status === 'returned') {
          await reversePointsForOrder(supabase, {
            businessId,
            customerId: order.customer_id,
            orderId,
            orderNumber: order.order_number || orderId,
            reverseType: 'reversed',
          })
        }
      } catch (loyaltyErr) {
        console.warn('[LoyaltyPlugin] Non-critical error during loyalty hook:', loyaltyErr)
      }
    }

    return { success: true, message: 'Sync complete' }
  } catch (err: any) {
    console.error('syncOrderToLedger Error:', err)
    return { success: false, message: err.message || 'Internal server error' }
  }
}
