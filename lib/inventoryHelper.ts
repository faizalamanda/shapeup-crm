import { SupabaseClient } from '@supabase/supabase-js'
import { calculateProductHpp, calculateProductsHppBatch } from './recipeHelper'
import { recordStockMovements, MoveSourceType } from './stockLedger'
import {
  CostingOutResult,
  recordCostingInBatch,
  recordCostingOutBatch
} from '@/lib/costing'

const productCacheBySku: Record<string, Record<string, any>> = {}
const productCacheByName: Record<string, Record<string, any>> = {}
const productCacheById: Record<string, Record<string, any>> = {}

export function invalidateOrderProductCache(businessId?: string) {
  if (businessId) {
    delete productCacheBySku[businessId]
    delete productCacheByName[businessId]
    delete productCacheById[businessId]
  } else {
    for (const k of Object.keys(productCacheBySku)) delete productCacheBySku[k]
    for (const k of Object.keys(productCacheByName)) delete productCacheByName[k]
    for (const k of Object.keys(productCacheById)) delete productCacheById[k]
  }
}

const isUuid = (val: any) => typeof val === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(val)

export async function resolveOrderProducts(
  items: any[],
  businessId: string,
  defaultHppPct: number,
  supabase: SupabaseClient
) {
  const matchedProducts: { item: any; dbProduct: any }[] = []
  if (!items || items.length === 0) return matchedProducts

  if (!productCacheBySku[businessId]) productCacheBySku[businessId] = {}
  if (!productCacheByName[businessId]) productCacheByName[businessId] = {}
  if (!productCacheById[businessId]) productCacheById[businessId] = {}

  // 1. Identify what needs to be fetched from DB
  const unCachedIds: string[] = []
  const unCachedSkus: string[] = []
  const unCachedNames: string[] = []

  for (const item of items) {
    const id = isUuid(item.product_id) ? item.product_id : (isUuid(item.id) ? item.id : '')
    const sku = item.sku ? String(item.sku).trim() : ''
    const name = item.name ? String(item.name).trim() : ''

    let cached = null
    if (id && productCacheById[businessId]?.[id]) {
      cached = productCacheById[businessId][id]
    } else if (sku && productCacheBySku[businessId]?.[sku]) {
      cached = productCacheBySku[businessId][sku]
    } else if (name && productCacheByName[businessId]?.[name.toLowerCase()]) {
      cached = productCacheByName[businessId][name.toLowerCase()]
    }

    if (!cached) {
      if (id && !unCachedIds.includes(id)) unCachedIds.push(id)
      if (sku && !unCachedSkus.includes(sku)) unCachedSkus.push(sku)
      if (name && !unCachedNames.includes(name)) unCachedNames.push(name)
    }
  }

  // 2. Batch fetch by ID, SKU, and Name
  if (unCachedIds.length > 0) {
    const { data: idProds } = await supabase
      .from('products')
      .select('*')
      .eq('business_id', businessId)
      .in('id', unCachedIds)
    if (idProds) {
      idProds.forEach(p => {
        if (p.sku) productCacheBySku[businessId][p.sku] = p
        if (p.name) productCacheByName[businessId][p.name.toLowerCase()] = p
        productCacheById[businessId][p.id] = p
      })
    }
  }

  const remainingSkus = unCachedSkus.filter(s => !productCacheBySku[businessId][s])
  if (remainingSkus.length > 0) {
    const { data: skuProds } = await supabase
      .from('products')
      .select('*')
      .eq('business_id', businessId)
      .in('sku', remainingSkus)
    if (skuProds) {
      skuProds.forEach(p => {
        if (p.sku) productCacheBySku[businessId][p.sku] = p
        if (p.name) productCacheByName[businessId][p.name.toLowerCase()] = p
        productCacheById[businessId][p.id] = p
      })
    }
  }

  const remainingNames = unCachedNames.filter(n => !productCacheByName[businessId][n.toLowerCase()])
  if (remainingNames.length > 0) {
    const { data: nameProds } = await supabase
      .from('products')
      .select('*')
      .eq('business_id', businessId)
      .in('name', remainingNames)
    if (nameProds) {
      nameProds.forEach(p => {
        if (p.sku) productCacheBySku[businessId][p.sku] = p
        if (p.name) productCacheByName[businessId][p.name.toLowerCase()] = p
        productCacheById[businessId][p.id] = p
      })
    }
  }

  // 3. Match items with DB products
  for (const item of items) {
    const id = isUuid(item.product_id) ? item.product_id : (isUuid(item.id) ? item.id : '')
    const sku = item.sku ? String(item.sku).trim() : ''
    const name = item.name ? String(item.name).trim() : ''

    let dbProd = (id && productCacheById[businessId]?.[id]) ||
                 (sku && productCacheBySku[businessId]?.[sku]) ||
                 (name && productCacheByName[businessId]?.[name.toLowerCase()]) || null

    let extractedCostPrice = Number(item.cost_price || item.costPrice || 0) || 0
    if (extractedCostPrice <= 0 && item.cost_of_goods_sold && typeof item.cost_of_goods_sold === 'object') {
      const val = parseFloat(item.cost_of_goods_sold.value)
      if (!isNaN(val) && val > 0) extractedCostPrice = val
    }
    if (extractedCostPrice <= 0 && Array.isArray(item.meta_data)) {
      const cogMeta = item.meta_data.find((m: any) =>
        ['_wc_cog_item_cost', '_cog_item_cost', 'cost_price', 'cost', 'hpp'].includes(m.key)
      )
      if (cogMeta) {
        const val = parseFloat(cogMeta.value)
        if (!isNaN(val) && val > 0) extractedCostPrice = val
      }
    }
    const itemPrice = parseFloat(item.price || item.total || 0) || 0
    if (extractedCostPrice <= 0 && defaultHppPct > 0) {
      extractedCostPrice = itemPrice * (defaultHppPct / 100)
    }

    if (!dbProd && name) {
      // Prevent duplicate product rows: Check existing product by exact/case-insensitive name before insert
      const { data: existingByName } = await supabase
        .from('products')
        .select('*')
        .eq('business_id', businessId)
        .ilike('name', name)
        .maybeSingle()

      if (existingByName) {
        dbProd = existingByName
      } else {
        const { data: newProd, error: newProdErr } = await supabase
          .from('products')
          .insert({
            business_id: businessId,
            name: name,
            sku: sku || null,
            price: itemPrice,
            cost_price: extractedCostPrice,
            type: 'physical',
            stock_type: 'tracked',
            stock_quantity: 0
          })
          .select('*')
          .single()

        if (newProdErr) {
          console.error(`Failed to auto-create product: ${newProdErr.message}`)
        } else {
          dbProd = newProd
        }
      }
    }

    if (dbProd) {
      // Auto-enrich existing DB product if its cost_price is 0 or SKU is empty while the incoming item carries valid cost_price / SKU
      const enrichPayload: Record<string, any> = {}
      if (Number(dbProd.cost_price || 0) <= 0 && extractedCostPrice > 0 && dbProd.hpp_type !== 'variable') {
        enrichPayload.cost_price = extractedCostPrice
        dbProd.cost_price = extractedCostPrice
      }
      if (!dbProd.sku && sku && !productCacheBySku[businessId]?.[sku]) {
        enrichPayload.sku = sku
        dbProd.sku = sku
      }
      if (Object.keys(enrichPayload).length > 0) {
        await supabase
          .from('products')
          .update(enrichPayload)
          .eq('id', dbProd.id)
          .eq('business_id', businessId)
      }

      if (dbProd.sku) productCacheBySku[businessId][dbProd.sku] = dbProd
      if (dbProd.name) productCacheByName[businessId][dbProd.name.toLowerCase()] = dbProd
      productCacheById[businessId][dbProd.id] = dbProd

      matchedProducts.push({ item, dbProduct: dbProd })
    }
  }

  return matchedProducts
}

export async function applyStockMovement(
  businessId: string,
  matchedProducts: { item: any; dbProduct: any }[],
  direction: 'deduct' | 'restore',
  reference: string,
  supabase: SupabaseClient,
  precomputedHppMap?: Map<string, any>,
  sourceId?: string,
  sourceType: MoveSourceType = 'order',
  status: 'done' | 'pending' | 'cancelled' = 'done',
  createdAt?: string,
  restoreBucket?: 'quarantine' | 'main'
) {
  if (!matchedProducts || matchedProducts.length === 0) return

  const moveType = direction === 'deduct' ? 'delivery' : 'receipt'

  // 1. Batch fetch recipes — gunakan precomputed map jika tersedia (hindari double query)
  const productIds = matchedProducts.map(m => m.dbProduct.id)
  const hppMap = precomputedHppMap ?? await calculateProductsHppBatch(productIds, supabase)

  // 2. Build target stock movements list
  const targetMoves = new Map<string, { dbProduct: any; variantId?: string | null; qty: number; unitCost?: number }>()

  for (const { item, dbProduct } of matchedProducts) {
    const itemQty = parseFloat(item.quantity) || 1
    const hppInfo = hppMap.get(dbProduct.id)

    if (hppInfo?.isVariable && hppInfo.ingredients.length > 0) {
      for (const recipe of hppInfo.ingredients) {
        const ingProd = recipe.ingredient
        if (ingProd && ingProd.stock_type === 'tracked') {
          const neededQty = Number(recipe.quantity) * itemQty
          const current = targetMoves.get(ingProd.id)
          if (current) {
            current.qty += neededQty
          } else {
            targetMoves.set(ingProd.id, { dbProduct: ingProd, qty: neededQty })
          }
        }
      }
    } else if (dbProduct.stock_type === 'tracked') {
      const variantId = isUuid(item.variant_id) ? item.variant_id : (isUuid(item.variation_id) ? item.variation_id : (isUuid(item.variantId) ? item.variantId : null))
      const moveKey = variantId ? `${dbProduct.id}_${variantId}` : dbProduct.id
      const variantCost = Number(item.cost_price || item.costPrice || dbProduct.cost_price || 0)
      const current = targetMoves.get(moveKey)
      if (current) {
        current.qty += itemQty
      } else {
        targetMoves.set(moveKey, { dbProduct, variantId, qty: itemQty, unitCost: variantCost })
      }
    }
  }

  if (targetMoves.size === 0) return new Map<string, CostingOutResult>()

  const actualCogsMap = new Map<string, CostingOutResult>()

  const isLayerMethod = (prod: any): boolean => {
    const m = String(prod?.valuation_method || '').toUpperCase()
    return m === 'FIFO' || m === 'LIFO'
  }

  // 2b. For DEDUCT: consume layers via 1-roundtrip Global Costing Engine BEFORE inserting stock_moves
  // so stock_moves.unit_cost & GL 501000/102000 carry exact FIFO/LIFO layer HPP.
  // 0ms Fast-Path: skip RPC completely when all items in the cart use AVERAGE.
  if (direction === 'deduct') {
    const batchOutItems = Array.from(targetMoves.entries())
      .filter(([, moveInfo]) => moveInfo && moveInfo.qty > 0 && moveInfo.dbProduct?.id && isLayerMethod(moveInfo.dbProduct))
      .map(([moveKey, moveInfo]) => ({
        key: moveKey,
        productId: moveInfo.dbProduct.id,
        variantId: moveInfo.variantId || null,
        qty: moveInfo.qty
      }))

    if (batchOutItems.length > 0) {
      const { byKey } = await recordCostingOutBatch(supabase, {
        businessId,
        sourceType: 'order',
        sourceId: isUuid(sourceId) ? sourceId : null,
        reference,
        consumedAt: createdAt || new Date().toISOString(),
        items: batchOutItems
      })

      for (const [k, res] of byKey.entries()) {
        actualCogsMap.set(k, res)
        if (res.method && res.method !== 'AVERAGE') {
          const moveInfo = targetMoves.get(k)
          if (moveInfo) {
            moveInfo.unitCost = Number(res.effective_unit_cost || 0)
          }
        }
      }
    }
  }

  // 2c. For RESTORE (order cancel): look up historical deducted unit_cost from original order stock_moves
  const historicalCostByKey = new Map<string, number>()
  if (direction === 'restore' && sourceType === 'order' && isUuid(sourceId)) {
    const { data: origMoves } = await supabase
      .from('stock_moves')
      .select('product_id, variant_id, unit_cost')
      .eq('business_id', businessId)
      .eq('source_type', 'order')
      .eq('source_id', sourceId)
      .eq('type', 'delivery')

    for (const om of origMoves || []) {
      const key = om.variant_id ? `${om.product_id}_${om.variant_id}` : om.product_id
      const uc = Number(om.unit_cost || 0)
      if (uc > 0 && !historicalCostByKey.has(key)) {
        historicalCostByKey.set(key, uc)
      }
    }
  }

  // 3. Prepare stock move inputs
  const stockMoveInputs: any[] = []
  const mainRestoreCostingItems: Array<{
    key: string
    productId: string
    variantId: string | null
    qty: number
    unitCost: number
    reference: string
    receivedAt: string
  }> = []

  for (const [moveKey, moveInfo] of targetMoves.entries()) {
    if (!moveInfo || moveInfo.qty <= 0) continue

    const isOrderReturn = direction === 'restore' && sourceType === 'order'
    const isPosOrder = reference.includes('POS') || reference.includes('Kasir')
    const assignedBucket =
      isOrderReturn && !isPosOrder
        ? (restoreBucket || 'quarantine')
        : 'main'
    const assignedStatus = isOrderReturn ? 'done' : status
    const resolvedUnitCost =
      direction === 'restore' && historicalCostByKey.has(moveKey)
        ? historicalCostByKey.get(moveKey)!
        : Number(moveInfo.unitCost !== undefined ? moveInfo.unitCost : (moveInfo.dbProduct.cost_price || 0))

    stockMoveInputs.push({
      businessId,
      productId: moveInfo.dbProduct.id,
      variantId: moveInfo.variantId || null,
      reference,
      qty: moveInfo.qty,
      unitCost: resolvedUnitCost,
      type: moveType,
      sourceType,
      sourceId,
      status: assignedStatus,
      bucket: assignedBucket,
      createdAt
    })

    // Only restore cost layers when FIFO/LIFO goods physically return into 'main' warehouse (GL 102000).
    // Goods routed to 'quarantine' (102100) create layers only upon QC acceptance into 'main'.
    // 0ms Fast-Path: AVERAGE restores do not require layer mutations.
    if (direction === 'restore' && assignedBucket === 'main' && isLayerMethod(moveInfo.dbProduct)) {
      mainRestoreCostingItems.push({
        key: moveKey,
        productId: moveInfo.dbProduct.id,
        variantId: moveInfo.variantId || null,
        qty: moveInfo.qty,
        unitCost: resolvedUnitCost,
        reference,
        receivedAt: createdAt || new Date().toISOString()
      })
    }
  }

  if (stockMoveInputs.length === 0) return actualCogsMap

  // 4. Record stock movements (PostgreSQL trigger trg_sync_product_stock_from_moves
  // will automatically and atomically sync products.stock_quantity from stock_moves).
  const smRes = await recordStockMovements(stockMoveInputs, supabase)

  // 5. For main-bucket restores, recreate/update cost layers via Global Costing Engine
  if (direction === 'restore' && mainRestoreCostingItems.length > 0 && smRes.inserted > 0) {
    await recordCostingInBatch(supabase, {
      businessId,
      sourceType: 'sales_return',
      sourceId: isUuid(sourceId) ? sourceId : null,
      reference,
      receivedAt: createdAt || new Date().toISOString(),
      qtyAlreadyApplied: true,
      items: mainRestoreCostingItems
    })
  }

  return actualCogsMap
}

