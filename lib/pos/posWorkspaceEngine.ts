/**
 * ─── Shared Headless POS Workspace Engine (Single Source of Truth) ──────────
 *
 * Centralizes cart math, wholesale tier recalculation, pre-payment stock &
 * HPP price-floor guards, authorization re-indexing, shift open/close,
 * session bootstrap, and customer receivables fetching so every POS mode
 * (Classic, F&B QuickBoard, Retail QuickBoard) shares identical business logic
 * ("Sekali Edit, Berubah Semua").
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { isPerVariantStockActive } from '@/lib/pos/posScanAndStock'
import { resolveInheritedItemCost, type PosCartLineBase } from '@/lib/pos/posCartPayloadHelper'
import { resolveWholesaleUnitPrice, isDimensionUnit } from '@/lib/pricing/wholesalePricing'
import { DEFAULT_PRICE_GUARD_SETTINGS, type PriceGuardSettings } from '@/lib/priceGuard/types'
import type { AuthorizationRecord } from '@/app/pos/components/PriceAuthorizationModal'

export interface PosCartLineWithPricing extends PosCartLineBase {
  discount: number
  isManualPriceOverride?: boolean
  isWholesale?: boolean
  appliedWholesaleMinQty?: number | null
}

export interface PosCartTotals {
  grossSubtotal: number
  itemDiscountTotal: number
  netSubtotal: number
  globalDiscountAmount: number
  grandTotal: number
  totalPcs: number
}

/**
 * Computes canonical POS cart totals per pos-session-ledger §13.3:
 * netSubtotal = grossSubtotal - itemDiscountTotal;
 * globalDiscountAmount applies on netSubtotal.
 */
export function computePosCartTotals(
  cart: PosCartLineBase[],
  globalDiscountType: 'nominal' | 'percent',
  globalDiscountValue: string | number
): PosCartTotals {
  let gross = 0
  let itemDisc = 0
  let pcs = 0
  for (const line of cart || []) {
    const qty = Number(line.quantity || 0)
    gross += Number(line.finalPrice || 0) * qty
    itemDisc += Number(line.discount || 0) * qty
    pcs += qty
  }
  const net = Math.max(0, gross - itemDisc)
  const parsedVal = Number(globalDiscountValue) || 0
  const gDisc =
    globalDiscountType === 'percent'
      ? Math.round((net * Math.min(100, Math.max(0, parsedVal))) / 100)
      : Math.min(net, Math.max(0, Math.round(parsedVal)))
  const total = Math.max(0, net - gDisc)

  return {
    grossSubtotal: gross,
    itemDiscountTotal: itemDisc,
    netSubtotal: net,
    globalDiscountAmount: gDisc,
    grandTotal: total,
    totalPcs: pcs
  }
}

/**
 * Re-indexes `item_N` authorization keys when removing a cart line (Contract #12).
 */
export function reIndexItemAuthorizations(
  prev: Map<string, AuthorizationRecord>,
  removedIndex: number
): Map<string, AuthorizationRecord> {
  if (prev.size === 0) return prev
  const next = new Map<string, AuthorizationRecord>()
  prev.forEach((val, key) => {
    if (key.startsWith('item_')) {
      const idx = Number(key.slice(5))
      if (idx < removedIndex) next.set(key, val)
      else if (idx > removedIndex) next.set(`item_${idx - 1}`, val)
    } else {
      next.set(key, val)
    }
  })
  return next
}

/**
 * Merges authorization records from both the live Map and any cart line (e.g. resumed Hold Orders).
 */
export function collectCartAuthorizations(
  authorizationsMap: Map<string, AuthorizationRecord>,
  cart: PosCartLineBase[]
): AuthorizationRecord[] {
  const result: AuthorizationRecord[] = Array.from(authorizationsMap.values())
  const seen = new Set(result)
  for (const line of cart || []) {
    if (line?.authorization && !seen.has(line.authorization)) {
      seen.add(line.authorization)
      result.push(line.authorization)
    }
  }
  return result
}

/**
 * Single Source of Truth builder for manual/custom fee cart lines across all POS modes.
 */
export function createPosCustomCartLine(name: string, price: number, seedId?: string): PosCartLineWithPricing {
  const cleanName = String(name || '').trim() || 'Item Manual / Custom'
  const cleanPrice = Math.max(0, Math.round(Number(price || 0)))
  const customId = seedId ? `custom-${seedId}` : `custom-${Date.now()}`

  return {
    product: {
      id: customId,
      name: cleanName,
      sku: 'CUSTOM',
      type: 'service',
      stock_type: 'available',
      cost_price: 0,
      stock_quantity: 0,
      price: cleanPrice
    },
    selectedVariant: null,
    selectedModifiers: [],
    quantity: 1,
    finalPrice: cleanPrice,
    discount: 0
  }
}

/**
 * Applies Wholesale Tiered Volume Pricing to a cart line while honoring all mandatory guards
 * (skips manual price overrides, manager authorizations, dimension products, and custom keypad items).
 */
export function applyCartLineWholesale<T extends PosCartLineWithPricing>(line: T, nextQty: number): T {
  if (
    line.authorization ||
    line.isManualPriceOverride ||
    line.dimension_spec ||
    String(line.product?.id || '').startsWith('custom-')
  ) {
    return { ...line, quantity: nextQty }
  }

  const basePrice = line.selectedVariant
    ? Number(line.selectedVariant.price ?? line.product?.price ?? 0)
    : Number(line.product?.price ?? 0)
  const tiers = line.selectedVariant?.wholesale_tiers ?? line.product?.wholesale_tiers
  const isDim = isDimensionUnit(line.product?.unit) || line.product?.pricing_type === 'area'
  const modExtra = Array.isArray(line.selectedModifiers)
    ? line.selectedModifiers.reduce((acc, m) => acc + Number(m?.priceExtra ?? m?.price_extra ?? 0), 0)
    : 0

  const resolved = resolveWholesaleUnitPrice({
    basePrice,
    wholesaleTiers: tiers,
    qty: nextQty,
    isDimensionProduct: isDim
  })

  return {
    ...line,
    quantity: nextQty,
    finalPrice: resolved.unitPrice + modExtra,
    isWholesale: resolved.isWholesale,
    appliedWholesaleMinQty: resolved.appliedTier?.min_qty ?? null
  }
}

/**
 * Evaluates whether a cart line is protected by HPP Price Floor Guard.
 */
export function isCartLinePriceGuarded(
  line: PosCartLineBase | null | undefined,
  priceGuardSettings: PriceGuardSettings
): boolean {
  if (!line?.product || String(line.product.id || '').startsWith('custom-')) return false
  if (priceGuardSettings.global_enabled) return true
  return Boolean(line.product.prevent_below_hpp)
}

export type CartGuardValidationResult =
  | { ok: true }
  | { ok: false; kind: 'empty'; message: string }
  | { ok: false; kind: 'stock'; message: string; product: any }
  | { ok: false; kind: 'price_floor'; message: string; itemIndex: number }
  | { ok: false; kind: 'global_discount'; message: string }

/**
 * Pre-payment validation covering:
 * 1. Aggregated parent product stock guard
 * 2. Aggregated per-variant stock guard (when per-variant stock is active)
 * 3. Line-item HPP Price Floor guard
 * 4. Global discount manager authorization guard
 */
export function validatePosCartBeforePayment(params: {
  cart: PosCartLineBase[]
  productByIdMap: Map<string, any>
  priceGuardSettings: PriceGuardSettings
  authorizations: Map<string, AuthorizationRecord>
  globalDiscountAmount: number
}): CartGuardValidationResult {
  const { cart, productByIdMap, priceGuardSettings, authorizations, globalDiscountAmount } = params
  if (!Array.isArray(cart) || cart.length === 0) {
    return { ok: false, kind: 'empty', message: 'Keranjang masih kosong' }
  }

  // 1. Aggregated Stock Guard (Parent + Per-Variant)
  const qtyByProduct = new Map<string, { qty: number; product: any }>()
  const qtyByVariant = new Map<string, { qty: number; product: any; variant: any }>()

  for (const line of cart) {
    const pid = String(line.product?.id || '')
    if (!pid || pid.startsWith('custom-')) continue
    const fresh = productByIdMap.get(pid) || line.product
    if (fresh?.stock_type !== 'tracked') continue

    const lineQty = Math.max(0, Number(line.quantity) || 0)
    const entry = qtyByProduct.get(pid) || { qty: 0, product: fresh }
    entry.qty += lineQty
    qtyByProduct.set(pid, entry)

    if (line.selectedVariant?.id) {
      const freshVariant = Array.isArray(fresh.product_variants)
        ? fresh.product_variants.find((v: any) => v.id === line.selectedVariant.id) || line.selectedVariant
        : line.selectedVariant
      if (isPerVariantStockActive(fresh, freshVariant)) {
        const vKey = `${pid}::${freshVariant.id}`
        const vEntry = qtyByVariant.get(vKey) || { qty: 0, product: fresh, variant: freshVariant }
        vEntry.qty += lineQty
        qtyByVariant.set(vKey, vEntry)
      }
    }
  }

  for (const [, { qty, product }] of qtyByProduct) {
    const avail = Math.max(0, Number(product.stock_quantity ?? 0))
    if (qty > avail) {
      return {
        ok: false,
        kind: 'stock',
        product,
        message: `Stok ${product.name} tidak cukup (tersedia ${avail}, di keranjang ${qty})`
      }
    }
  }

  for (const [, { qty, product, variant }] of qtyByVariant) {
    const avail = Math.max(0, Number(variant.stock_quantity ?? variant.stockQuantity ?? 0))
    if (qty > avail) {
      return {
        ok: false,
        kind: 'stock',
        product,
        message: `Stok ${product.name} (${variant.name || 'Varian'}) tidak cukup (tersedia ${avail}, di keranjang ${qty})`
      }
    }
  }

  // 2. Price Floor Guard (HPP)
  for (let i = 0; i < cart.length; i++) {
    const line = cart[i]
    if (!isCartLinePriceGuarded(line, priceGuardSettings)) continue
    const cost = resolveInheritedItemCost(line.product, line.selectedVariant, line.selectedModifiers)
    const netUnit = Number(line.finalPrice || 0) - Number(line.discount || 0)
    if (cost > 0 && netUnit < cost && !authorizations.get(`item_${i}`) && !line.authorization) {
      return {
        ok: false,
        kind: 'price_floor',
        itemIndex: i,
        message: `${line.product?.name}: harga di bawah batas minimum, butuh otorisasi`
      }
    }
  }

  // 3. Global Discount Guard
  if (
    priceGuardSettings.require_global_discount_auth &&
    globalDiscountAmount > 0 &&
    !authorizations.get('global_discount')
  ) {
    return {
      ok: false,
      kind: 'global_discount',
      message: 'Diskon global membutuhkan otorisasi manajer'
    }
  }

  return { ok: true }
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit = {},
  timeoutMs = 10_000
): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetch(url, { ...init, signal: controller.signal })
  } catch (err: any) {
    if (err?.name === 'AbortError') {
      throw new Error('Koneksi lambat / timeout. Silakan coba lagi.')
    }
    throw err
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Shared API helper: Open POS Shift with explicit business_id & header scoping.
 */
export async function openPosShiftRequest(params: {
  businessId: string
  initialCash: number
  note: string
  sourceAccountCode: string
  registerId?: string | null
}): Promise<any> {
  const { businessId, initialCash, note, sourceAccountCode, registerId } = params
  const res = await fetchWithTimeout(
    '/api/pos/shifts',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(businessId ? { 'x-business-id': businessId } : {})
      },
      body: JSON.stringify({
        action: 'open',
        business_id: businessId || undefined,
        initial_cash: initialCash,
        note,
        source_account_code: sourceAccountCode,
        register_id: registerId || null
      })
    },
    12_000
  )
  const data = await res.json().catch(() => null)
  if (!res.ok) throw new Error(data?.error || 'Gagal membuka shift')
  return data?.shift
}

/**
 * Shared API helper: Close POS Shift with explicit business_id & header scoping.
 */
export async function closePosShiftRequest(params: {
  businessId: string
  shiftId: string
  actualCash: number
  note: string
  targetAccountCode: string
}): Promise<void> {
  const { businessId, shiftId, actualCash, note, targetAccountCode } = params
  const res = await fetchWithTimeout(
    '/api/pos/shifts',
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(businessId ? { 'x-business-id': businessId } : {})
      },
      body: JSON.stringify({
        action: 'close',
        business_id: businessId || undefined,
        shift_id: shiftId,
        actual_cash: actualCash,
        note,
        target_account_code: targetAccountCode
      })
    },
    12_000
  )
  const data = await res.json().catch(() => null)
  if (!res.ok) throw new Error(data?.error || 'Gagal menutup shift')
}

export interface PosSessionBootstrapResult {
  activeShift?: any | null
  accounts?: any[]
  posRegisters?: any[]
  heldOrders?: any[]
  priceGuardSettings?: PriceGuardSettings
}

/**
 * Shared parallel bootstrap for POS workspaces:
 * loads shift/accounts/registers (with uppercase ['ASSET', 'EQUITY'] fallback),
 * held orders, and price guard settings in one parallel roundtrip.
 */
export async function fetchPosSessionBootstrap(
  supabase: SupabaseClient,
  businessId: string
): Promise<PosSessionBootstrapResult> {
  const headers: Record<string, string> = { 'x-business-id': businessId }
  const result: PosSessionBootstrapResult = {}

  const fetchHub = async () => {
    try {
      const res = await fetchWithTimeout(
        `/api/pos/shifts?mode=hub&business_id=${encodeURIComponent(businessId)}`,
        { headers },
        8_000
      )
      if (res.ok) {
        const data = await res.json().catch(() => null)
        if (data) {
          if (data.activeShift !== undefined) result.activeShift = data.activeShift
          if (Array.isArray(data.accounts)) result.accounts = data.accounts
          if (Array.isArray(data.posRegisters)) result.posRegisters = data.posRegisters
          return
        }
      }
    } catch {}

    // Fallback direct Supabase queries (Contract #9)
    try {
      const [accRes, regRes] = await Promise.all([
        supabase
          .from('accounts')
          .select('*')
          .eq('business_id', businessId)
          .in('type', ['ASSET', 'EQUITY'])
          .order('code', { ascending: true }),
        supabase
          .from('pos_registers')
          .select('*')
          .eq('business_id', businessId)
          .eq('status', 'active')
      ])
      if (Array.isArray(accRes.data)) result.accounts = accRes.data
      if (Array.isArray(regRes.data)) result.posRegisters = regRes.data
    } catch {}
  }

  const fetchHolds = async () => {
    try {
      const res = await fetchWithTimeout(
        `/api/pos/hold?business_id=${encodeURIComponent(businessId)}`,
        { headers },
        8_000
      )
      if (res.ok) {
        const data = await res.json().catch(() => null)
        if (Array.isArray(data?.heldOrders)) result.heldOrders = data.heldOrders
      }
    } catch {}
  }

  const fetchPriceGuard = async () => {
    try {
      const res = await fetchWithTimeout(
        `/api/settings/pos/price-guard?business_id=${encodeURIComponent(businessId)}`,
        { headers },
        8_000
      )
      if (res.ok) {
        const data = await res.json().catch(() => null)
        if (data?.settings) {
          result.priceGuardSettings = { ...DEFAULT_PRICE_GUARD_SETTINGS, ...data.settings }
        }
      }
    } catch {}
  }

  await Promise.all([fetchHub(), fetchHolds(), fetchPriceGuard()])
  return result
}

/**
 * Shared API helper: Fetch unpaid customer receivables for FIFO Waterfall payment in CashPaymentModal.
 */
export async function fetchCustomerUnpaidReceivables(
  businessId: string,
  customerId?: string | null
): Promise<any[]> {
  if (!businessId || !customerId || customerId === 'guest') return []
  try {
    const res = await fetchWithTimeout(
      `/api/pos/customer-receivables?customer_id=${encodeURIComponent(customerId)}&business_id=${encodeURIComponent(businessId)}`,
      { headers: { 'x-business-id': businessId } },
      8_000
    )
    const data = res.ok ? await res.json().catch(() => null) : null
    if (data?.success && Array.isArray(data.unpaidOrders)) {
      return data.unpaidOrders
    }
  } catch {}
  return []
}

export interface PriorDebtReceiptFields {
  priorOrderSettlements?: Array<{
    orderNumber: string
    previousBalance: number
    paidAmount: number
    remainingBalance: number
  }>
  otherUnpaidOrders?: Array<{
    orderNumber: string
    remainingBalance: number
    date?: string
  }>
  totalCustomerRemainingDebt?: number
}

/**
 * Computes receipt debt & FIFO Waterfall settlement blocks matching POSWorkspace.tsx
 * and pos-session-ledger §29.2 (100% thermal & HTML receipt parity).
 */
export function buildPriorDebtReceiptFields(
  customerUnpaidOrders: any[],
  paymentInfo: {
    priorOrderAllocations?: Array<{
      order_id: string
      order_number: string
      previous_balance: number
      allocated_amount: number
      remaining_after: number
    }>
    totalCustomerRemainingDebt?: number
  }
): PriorDebtReceiptFields {
  const hasPriorAllocations = Boolean(
    paymentInfo.priorOrderAllocations && paymentInfo.priorOrderAllocations.length > 0
  )
  const priorOrderSettlements = hasPriorAllocations
    ? paymentInfo.priorOrderAllocations!.map((a) => ({
        orderNumber: a.order_number,
        previousBalance: a.previous_balance,
        paidAmount: a.allocated_amount,
        remainingBalance: a.remaining_after
      }))
    : undefined

  const otherUnpaidOrders = (customerUnpaidOrders || [])
    .map((o) => {
      const alloc = paymentInfo.priorOrderAllocations?.find((a) => a.order_id === o.id)
      const remaining = alloc ? Number(alloc.remaining_after || 0) : Number(o.remaining_balance || 0)
      return {
        orderNumber: o.order_number,
        remainingBalance: remaining,
        date: o.order_date
      }
    })
    .filter((o) => o.remainingBalance > 0.01)

  return {
    priorOrderSettlements,
    otherUnpaidOrders: otherUnpaidOrders.length > 0 ? otherUnpaidOrders : undefined,
    totalCustomerRemainingDebt: paymentInfo.totalCustomerRemainingDebt
  }
}

