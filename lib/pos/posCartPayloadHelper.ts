// Shared Headless Cart & Hold Payload Helper for POS Themes (Single Source of Truth)

import type { CartItemForSplit } from '@/app/pos/components/CashPaymentModal'

export interface PosCartLineBase {
  product: any
  selectedVariant?: any | null
  selectedModifiers?: any[]
  quantity: number
  finalPrice: number
  discount?: number
  note?: string
  dimension_spec?: any
  authorization?: any
}

export interface OrderItemPayload {
  id: string
  name: string
  price: number
  quantity: number
  discount: number
  variantId?: string
  variantName?: string
  costPrice: number
  modifiers: any[]
  note?: string
  dimension_spec?: any
}

/**
 * Computes effective HPP (cost price) honoring Variant Cost Inheritance:
 * uses variant cost when > 0, otherwise falls back to parent product cost,
 * plus the sum of selected modifier extra costs.
 */
export function resolveInheritedItemCost(
  product: any,
  selectedVariant?: any | null,
  selectedModifiers?: any[]
): number {
  const varCost = Number(selectedVariant?.cost_price ?? selectedVariant?.costPrice ?? 0)
  const parentCost = Number(product?.cost_price ?? product?.costPrice ?? 0)
  const baseCost = varCost > 0 ? varCost : parentCost
  const modCost = Array.isArray(selectedModifiers)
    ? selectedModifiers.reduce((acc, m) => acc + Number(m?.costPrice ?? m?.cost_price ?? 0), 0)
    : 0
  return baseCost + modCost
}

/**
 * Builds canonical itemsPayload matching POST /api/pos/order contract.
 */
export function buildOrderItemsPayload(cart: PosCartLineBase[]): OrderItemPayload[] {
  return (cart || []).map((item) => ({
    id: item.product.id,
    name: item.product.name,
    price: Number(item.finalPrice || 0),
    quantity: Number(item.quantity || 1),
    discount: Number(item.discount || 0),
    variantId: item.selectedVariant?.id,
    variantName: item.selectedVariant?.name,
    costPrice: resolveInheritedItemCost(item.product, item.selectedVariant, item.selectedModifiers),
    modifiers: Array.isArray(item.selectedModifiers) ? item.selectedModifiers : [],
    note: item.note,
    ...(item.dimension_spec !== undefined ? { dimension_spec: item.dimension_spec } : {})
  }))
}

/**
 * Maps cart lines to CartItemForSplit[] required by CashPaymentModal (Split-by-Item).
 */
export function mapCartToSplitItems(cart: PosCartLineBase[]): CartItemForSplit[] {
  return (cart || []).map((c) => ({
    id: c.product.id,
    name: c.product.name,
    price: c.finalPrice,
    quantity: c.quantity,
    variantName: c.selectedVariant?.name
  }))
}

/**
 * Normalizes cart_json from Held Orders (supports both selectedVariant and legacy variant key).
 */
export function normalizeHeldOrderCart<T extends PosCartLineBase>(rawItems: any): T[] {
  if (!Array.isArray(rawItems)) return []
  return rawItems.map((it: any) => ({
    product: it.product,
    selectedVariant: it.selectedVariant || it.variant || null,
    selectedModifiers: Array.isArray(it.selectedModifiers) ? it.selectedModifiers : [],
    quantity: Number(it.quantity || 1),
    finalPrice: Number(it.finalPrice ?? it.product?.price ?? 0),
    discount: Number(it.discount || 0),
    note: it.note || undefined,
    ...(it.dimension_spec !== undefined ? { dimension_spec: it.dimension_spec } : {}),
    ...(it.authorization !== undefined ? { authorization: it.authorization } : {})
  })) as T[]
}

/**
 * Saves or updates a Held Order with exact POST /api/pos/hold contract and business_id scoping.
 */
export async function saveHoldOrderRequest(params: {
  businessId?: string
  holdId?: string | null
  customerId?: string | null
  customerName?: string
  cart: PosCartLineBase[]
  grandTotal: number
  note?: string
}): Promise<{ heldOrder: any }> {
  const { businessId, holdId, customerId, customerName, cart, grandTotal, note } = params
  const res = await fetch('/api/pos/hold', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(businessId ? { 'x-business-id': businessId } : {})
    },
    body: JSON.stringify({
      action: 'save',
      business_id: businessId || undefined,
      hold_id: holdId || null,
      customer_id: customerId || null,
      customer_name: customerName || 'Walk-in',
      cart_json: cart,
      total_items: cart.length,
      grand_total: grandTotal,
      note
    })
  })
  const data = await res.json().catch(() => null)
  if (!res.ok || !data?.heldOrder) {
    throw new Error(data?.error || 'Gagal menahan transaksi.')
  }
  return { heldOrder: data.heldOrder }
}

/**
 * Deletes a Held Order with explicit business_id scoping.
 */
export async function deleteHoldOrderRequest(params: {
  businessId?: string
  holdId: string
}): Promise<void> {
  const { businessId, holdId } = params
  const res = await fetch('/api/pos/hold', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(businessId ? { 'x-business-id': businessId } : {})
    },
    body: JSON.stringify({
      action: 'delete',
      hold_id: holdId,
      business_id: businessId || undefined
    })
  })
  if (!res.ok) {
    const data = await res.json().catch(() => null)
    throw new Error(data?.error || 'Gagal menghapus draft')
  }
}
