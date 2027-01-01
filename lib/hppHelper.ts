import { SupabaseClient } from '@supabase/supabase-js'
import { calculateProductHpp, calculateProductsHppBatch } from './recipeHelper'
import type { CostingOutResult } from '@/lib/costing'
import { isUuid } from './utils'


export interface ItemizedHppInput {
  item: {
    name?: string
    sku?: string
    quantity?: number | string
    price?: number | string
    total?: number | string
    cost_of_goods_sold?: any
    meta_data?: any[]
    product_id?: string
  }
  dbProduct?: {
    id: string
    name: string
    sku?: string | null
    type?: string
    stock_type?: string
    hpp_type?: string
    valuation_method?: string
    cost_price: number
    stock_quantity?: number
    unit?: string
  } | null
}

export interface ItemizedHppBreakdown {
  productId: string | null
  productName: string
  sku: string | null
  qty: number
  unitCost: number
  totalCost: number
  isVariableHpp: boolean
  hppMissing?: boolean
}

export interface ItemizedHppLineResult {
  journalLines: Array<{
    transaction_id: string
    account_id: string
    debit: number
    credit: number
    description: string
  }>
  totalCogs: number
  itemizedBreakdown: ItemizedHppBreakdown[]
}

/**
 * Format currency IDR for Odoo-style line descriptions
 */
function formatAmount(amount: number): string {
  return new Intl.NumberFormat('id-ID', {
    maximumFractionDigits: 0
  }).format(Math.round(amount))
}

/**
 * World-Class Odoo-Style Itemized HPP & Inventory Journal Lines Helper.
 * Generates itemized Debit HPP & Credit Persediaan journal lines with Odoo ERP standard formatting:
 * `[SKU] Nama Produk - {Qty} {Unit} @ Rp {Cost}`
 *
 * @param itemsWithProducts Array of order item and matched DB product
 * @param accountMap COA mapping containing '501000' (HPP) & '102000' (Persediaan Barang)
 * @param transactionId Header transaction ID
 * @param supabase Optional Supabase client to resolve recipe / Variable HPP
 * @param precomputedHppMap Optional shared recipe HPP map from orderLedger
 * @param actualCogsMap Optional actual layer COGS map from Global Costing Engine (FIFO/LIFO)
 */
export async function generateItemizedHppJournalLines(
  itemsWithProducts: ItemizedHppInput[],
  accountMap: Record<string, string>,
  transactionId: string,
  supabase?: SupabaseClient,
  precomputedHppMap?: Map<string, any>,
  actualCogsMap?: Map<string, CostingOutResult>
): Promise<ItemizedHppLineResult> {
  const hppAccountId = accountMap['501000']
  const inventoryAccountId = accountMap['102000']

  const journalLines: ItemizedHppLineResult['journalLines'] = []
  const itemizedBreakdown: ItemizedHppBreakdown[] = []
  let totalCogs = 0

  if (!hppAccountId || !inventoryAccountId) {
    console.warn('[hppHelper] Missing HPP (501000) or Inventory (102000) account mapping.')
    return { journalLines: [], totalCogs: 0, itemizedBreakdown: [] }
  }

  // Gunakan precomputed map jika tersedia (dari orderLedger yang sudah query duluan)
  // Jika tidak ada, fetch sendiri via batch query seperti sebelumnya
  let hppMap = precomputedHppMap ?? new Map<string, any>()
  if (!precomputedHppMap && supabase) {
    const pIds = itemsWithProducts
      .filter(i => i.dbProduct?.id && (i.dbProduct.type || 'physical') === 'physical')
      .map(i => i.dbProduct!.id)
    if (pIds.length > 0) {
      hppMap = await calculateProductsHppBatch(pIds, supabase)
    }
  }

  for (const { item, dbProduct } of itemsWithProducts) {
    const qty = Math.max(1, parseFloat(String(item.quantity || 1)) || 1)
    const rawVariantId = (item as any).variant_id || (item as any).variation_id || (item as any).variantId
    const variantId = isUuid(rawVariantId) ? String(rawVariantId) : null
    const hasVariantId = Boolean(variantId)
    const prodName = (hasVariantId && item.name) ? item.name : (dbProduct?.name || item.name || 'Produk')
    const sku = (hasVariantId && item.sku) ? item.sku : (dbProduct?.sku || item.sku || null)
    const prodType = dbProduct?.type || 'physical'
    const unit = dbProduct?.unit || 'Pcs'

    // Skip non-physical items (e.g. services / digital)
    if (prodType !== 'physical') continue

    const isExplicitVariable = dbProduct?.hpp_type === 'variable'
    let effectiveCost = isExplicitVariable
      ? 0
      : Number((item as any).cost_price || (item as any).costPrice || dbProduct?.cost_price || 0)
    let isVariableHpp = isExplicitVariable
    let hppMissing = false
    let overrideTotalCogs: number | null = null

    // Check if dynamic recipe / Variable HPP calculation applies
    if (dbProduct?.id && supabase) {
      const hppInfo = hppMap.get(dbProduct.id)
      if (hppInfo?.isVariable) {
        isVariableHpp = true
        // If any recipe ingredient uses FIFO/LIFO in actualCogsMap, compute exact unit HPP from actual layer consumptions
        let recipeUnitHpp = Number(hppInfo.unitHpp || 0)
        if (actualCogsMap && actualCogsMap.size > 0 && Array.isArray(hppInfo.ingredients) && hppInfo.ingredients.length > 0) {
          let hasLayerIngredient = false
          let computedLayerRecipeUnit = 0
          for (const ing of hppInfo.ingredients) {
            const ingId = ing?.ingredient?.id || ing?.ingredient_product_id
            const ingQty = Number(ing?.quantity || 0)
            const layerRes = ingId ? actualCogsMap.get(ingId) : undefined
            if (layerRes && layerRes.method && layerRes.method !== 'AVERAGE' && layerRes.effective_unit_cost > 0) {
              hasLayerIngredient = true
              computedLayerRecipeUnit += ingQty * Number(layerRes.effective_unit_cost)
            } else {
              computedLayerRecipeUnit += ingQty * Number(ing?.ingredient?.cost_price || 0)
            }
          }
          if (hasLayerIngredient) {
            recipeUnitHpp = computedLayerRecipeUnit
          }
        }

        if (recipeUnitHpp > 0) {
          effectiveCost = recipeUnitHpp
        } else {
          // Do NOT silently fall back to fixed cost_price or defaultHppPct when recipe HPP is 0
          effectiveCost = 0
          hppMissing = true
          console.warn(`[hppHelper] Variable HPP is 0 for product ${dbProduct.id} (${prodName}). Missing raw material cost.`)
        }
      } else if (isExplicitVariable) {
        hppMissing = true
        console.warn(`[hppHelper] Product ${dbProduct.id} (${prodName}) has hpp_type='variable' but no active recipe.`)
      }
    }

    // Global Costing Engine Priority Override for FIFO/LIFO direct physical products
    // Takes TOP priority over stamped item.cost_price so GL 501000/102000 matches actual consumed layers 100%.
    if (!isVariableHpp && dbProduct?.id && actualCogsMap && actualCogsMap.size > 0) {
      const moveKey = variantId ? `${dbProduct.id}_${variantId}` : dbProduct.id
      const costingRes = actualCogsMap.get(moveKey)
      if (costingRes && costingRes.method && costingRes.method !== 'AVERAGE') {
        effectiveCost = Number(costingRes.effective_unit_cost || 0)
        overrideTotalCogs = Math.round(effectiveCost * qty)
      }
    }

    // Fallback: Only for non-variable (fixed HPP) products when cost_price is missing or 0
    if (effectiveCost <= 0 && !isVariableHpp) {
      if (item.cost_of_goods_sold && typeof item.cost_of_goods_sold === 'object') {
        const val = parseFloat(item.cost_of_goods_sold.value)
        if (!isNaN(val) && val > 0) effectiveCost = val
      }

      if (effectiveCost <= 0 && Array.isArray(item.meta_data)) {
        const cogMeta = item.meta_data.find((m: any) =>
          ['_wc_cog_item_cost', '_cog_item_cost', 'cost_price', 'cost', 'hpp'].includes(m.key)
        )
        if (cogMeta) {
          const val = parseFloat(cogMeta.value)
          if (!isNaN(val) && val > 0) effectiveCost = val
        }
      }

      if (effectiveCost <= 0) {
        const itemPrice = parseFloat(String(item.price || item.total || 0)) || 0
        const fallbackPct = typeof (item as any)?.defaultHppPct === 'number' ? (item as any).defaultHppPct : 0
        if (itemPrice > 0 && fallbackPct > 0) {
          effectiveCost = itemPrice * (fallbackPct / 100)
        }
      }
    }

    const itemTotalCogs = overrideTotalCogs !== null ? overrideTotalCogs : Math.round(effectiveCost * qty)
    if (itemTotalCogs <= 0) {
      if (hppMissing) {
        itemizedBreakdown.push({
          productId: dbProduct?.id || null,
          productName: prodName,
          sku: sku || null,
          qty: qty,
          unitCost: 0,
          totalCost: 0,
          isVariableHpp: true,
          hppMissing: true
        })
      }
      continue
    }

    totalCogs += itemTotalCogs

    // Odoo-style Label Format: [SKU] Nama Produk - Qty Unit @ Rp Cost
    const skuTag = sku ? `[${sku}] ` : ''
    const odooLabel = `${skuTag}${prodName} - ${qty} ${unit} @ Rp ${formatAmount(effectiveCost)}`

    // Debit Line: HPP (Cost of Goods Sold)
    journalLines.push({
      transaction_id: transactionId,
      account_id: hppAccountId,
      debit: itemTotalCogs,
      credit: 0,
      description: `HPP - ${odooLabel}`
    })

    // Credit Line: Persediaan Barang (Stock Valuation)
    journalLines.push({
      transaction_id: transactionId,
      account_id: inventoryAccountId,
      debit: 0,
      credit: itemTotalCogs,
      description: `Persediaan Barang - ${odooLabel}`
    })

    itemizedBreakdown.push({
      productId: dbProduct?.id || null,
      productName: prodName,
      sku: sku || null,
      qty: qty,
      unitCost: effectiveCost,
      totalCost: itemTotalCogs,
      isVariableHpp: isVariableHpp
    })
  }

  return {
    journalLines,
    totalCogs,
    itemizedBreakdown
  }
}
