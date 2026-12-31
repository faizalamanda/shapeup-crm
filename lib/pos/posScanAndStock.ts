/**
 * Pure utilities for fast POS barcode/SKU matching, Web Audio feedback,
 * and cart-level stock limit enforcement.
 */

import type { PosPriceTiers } from '@/lib/posCatalogStore'

export interface PosStockVariantLike {
  id?: string
  name?: string
  sku?: string | null
  price?: number | null
  price_tiers?: PosPriceTiers | null
  cost_price?: number | null
  costPrice?: number | null
  stock_quantity?: number | null
  stockQuantity?: number | null
  [key: string]: unknown
}

export interface PosStockProductLike {
  id?: string
  name?: string
  sku?: string | null
  price?: number | null
  price_tiers?: PosPriceTiers | null
  cost_price?: number | null
  costPrice?: number | null
  stock_type?: string | null
  stock_quantity?: number | null
  is_sellable?: boolean | null
  pricing_type?: string | null
  unit?: string | null
  type?: string | null
  has_variants?: boolean | null
  product_variants?: PosStockVariantLike[] | null
  variants?: PosStockVariantLike[] | null
  product_modifiers?: Array<{ required?: boolean | null }> | null
  [key: string]: unknown
}

export interface PosCartItemLike {
  product?: PosStockProductLike | null
  selectedVariant?: PosStockVariantLike | null
  quantity?: number | null
}

let sharedAudioCtx: AudioContext | null = null

function getAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null
  try {
    const Ctor =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (!Ctor) return null
    if (!sharedAudioCtx) {
      sharedAudioCtx = new Ctor()
    }
    if (sharedAudioCtx.state === 'suspended') {
      sharedAudioCtx.resume().catch(() => {})
    }
    return sharedAudioCtx
  } catch {
    return null
  }
}

export function playPosBeep(kind: 'success' | 'error'): void {
  try {
    const ctx = getAudioContext()
    if (!ctx) return

    const now = ctx.currentTime
    if (kind === 'success') {
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.type = 'sine'
      osc.frequency.setValueAtTime(1050, now)
      gain.gain.setValueAtTime(0.08, now)
      gain.gain.exponentialRampToValueAtTime(0.001, now + 0.075)
      osc.connect(gain)
      gain.connect(ctx.destination)
      osc.start(now)
      osc.stop(now + 0.08)
      return
    }

    // Error: two short low tones
    const playTone = (startAt: number, duration: number) => {
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.type = 'triangle'
      osc.frequency.setValueAtTime(280, startAt)
      gain.gain.setValueAtTime(0.09, startAt)
      gain.gain.exponentialRampToValueAtTime(0.001, startAt + duration)
      osc.connect(gain)
      gain.connect(ctx.destination)
      osc.start(startAt)
      osc.stop(startAt + duration + 0.005)
    }

    playTone(now, 0.08)
    playTone(now + 0.13, 0.09)
  } catch {
    // Ignore audio errors on restricted browsers/devices
  }
}

/**
 * Checks whether per-variant stock is actually tracked on this product
 * (returns false when all variants have unset/0 stock and stock lives on the parent product).
 */
export function isPerVariantStockActive(
  product: PosStockProductLike | null | undefined,
  selectedVariant?: PosStockVariantLike | null
): boolean {
  if (!selectedVariant) return false
  const rawVarStock = selectedVariant.stock_quantity ?? selectedVariant.stockQuantity
  if (rawVarStock === null || rawVarStock === undefined) return false
  const varStockNum = Number(rawVarStock)
  if (!Number.isFinite(varStockNum)) return false
  if (varStockNum > 0) return true

  const variants = Array.isArray(product?.product_variants)
    ? product.product_variants
    : Array.isArray(product?.variants)
      ? product.variants
      : []

  return variants.some((v) => {
    const val = Number(v?.stock_quantity ?? v?.stockQuantity ?? 0)
    return Number.isFinite(val) && val > 0
  })
}

export function getCartProductQty(
  cart: PosCartItemLike[],
  productId: string,
  excludeIndex?: number | null
): number {
  if (!Array.isArray(cart) || !productId) return 0
  let total = 0
  for (let i = 0; i < cart.length; i++) {
    if (excludeIndex !== null && excludeIndex !== undefined && i === excludeIndex) continue
    const item = cart[i]
    if (item?.product?.id === productId) {
      total += Math.max(0, Number(item.quantity) || 0)
    }
  }
  return total
}

export function getCartVariantQty(
  cart: PosCartItemLike[],
  productId: string,
  variantId: string,
  excludeIndex?: number | null
): number {
  if (!Array.isArray(cart) || !productId || !variantId) return 0
  let total = 0
  for (let i = 0; i < cart.length; i++) {
    if (excludeIndex !== null && excludeIndex !== undefined && i === excludeIndex) continue
    const item = cart[i]
    if (item?.product?.id === productId && item?.selectedVariant?.id === variantId) {
      total += Math.max(0, Number(item.quantity) || 0)
    }
  }
  return total
}

/**
 * Returns remaining stock available to add (or max total qty for row when `excludeIndex` is passed).
 * Returns `null` for non-tracked or custom products (unlimited).
 */
export function getRemainingAllowedQty(
  cart: PosCartItemLike[],
  product: PosStockProductLike | null | undefined,
  selectedVariant?: PosStockVariantLike | null,
  excludeIndex?: number | null
): number | null {
  if (!product) return null
  const prodId = String(product.id || '')
  if (!prodId || prodId.startsWith('custom-')) return null
  if (product.stock_type !== 'tracked') return null

  const parentStock = Math.max(0, Number(product.stock_quantity ?? 0))
  const usedParent = getCartProductQty(cart, prodId, excludeIndex)
  const parentRemaining = Math.max(0, parentStock - usedParent)

  if (selectedVariant?.id && isPerVariantStockActive(product, selectedVariant)) {
    const variantStock = Math.max(
      0,
      Number(selectedVariant.stock_quantity ?? selectedVariant.stockQuantity ?? 0)
    )
    const usedVariant = getCartVariantQty(cart, prodId, selectedVariant.id, excludeIndex)
    const variantRemaining = Math.max(0, variantStock - usedVariant)
    return Math.min(parentRemaining, variantRemaining)
  }

  return parentRemaining
}

export type ExactSkuMatchResult<
  TProduct extends PosStockProductLike = PosStockProductLike,
  TVariant extends PosStockVariantLike = PosStockVariantLike
> =
  | { status: 'single'; product: TProduct; matchedVariant: TVariant | null }
  | { status: 'multiple'; count: number }
  | { status: 'none' }

export function findExactSkuMatch<
  TProduct extends PosStockProductLike = PosStockProductLike,
  TVariant extends PosStockVariantLike = PosStockVariantLike
>(products: TProduct[], rawQuery: string): ExactSkuMatchResult<TProduct, TVariant> {
  const q = String(rawQuery || '').trim().toLowerCase()
  if (!q || /\s/.test(q) || !Array.isArray(products)) {
    return { status: 'none' }
  }

  const matches: { product: TProduct; matchedVariant: TVariant | null }[] = []
  const seen = new Set<string>()

  for (const p of products) {
    if (!p || p.is_sellable === false) continue

    const pSku = String(p.sku || '').trim().toLowerCase()
    if (pSku && pSku === q) {
      const key = `${p.id}::`
      if (!seen.has(key)) {
        seen.add(key)
        matches.push({ product: p, matchedVariant: null })
      }
    }

    const variants = Array.isArray(p.product_variants) ? (p.product_variants as TVariant[]) : []
    for (const v of variants) {
      if (!v) continue
      const vSku = String(v.sku || '').trim().toLowerCase()
      if (vSku && vSku === q) {
        const key = `${p.id}::${v.id || vSku}`
        if (!seen.has(key)) {
          seen.add(key)
          matches.push({ product: p, matchedVariant: v })
        }
      }
    }
  }

  if (matches.length === 1) {
    return {
      status: 'single',
      product: matches[0].product,
      matchedVariant: matches[0].matchedVariant
    }
  }
  if (matches.length > 1) {
    return { status: 'multiple', count: matches.length }
  }
  return { status: 'none' }
}

export interface ParsedBarcodeInput {
  quantity: number
  code: string
  hasPrefix: boolean
}

/**
 * Parses minimarket multiplier prefix syntax such as `5*8991234` or `12xSKU01`.
 * Falls back cleanly to `{ quantity: 1, code: trimmed, hasPrefix: false }` when no valid prefix exists.
 */
export function parseBarcodeQuantityPrefix(rawInput: string): ParsedBarcodeInput {
  const trimmed = String(rawInput || '').trim()
  if (!trimmed) return { quantity: 1, code: '', hasPrefix: false }

  const match = trimmed.match(/^(\d{1,4})[*xX](\S+)$/)
  if (match) {
    const qty = parseInt(match[1], 10)
    const code = match[2].trim()
    if (Number.isFinite(qty) && qty >= 1 && qty <= 9999 && code.length > 0) {
      return { quantity: qty, code, hasPrefix: true }
    }
  }

  return { quantity: 1, code: trimmed, hasPrefix: false }
}

export type SkuIndexEntry<
  TProduct extends PosStockProductLike = PosStockProductLike,
  TVariant extends PosStockVariantLike = PosStockVariantLike
> = {
  product: TProduct
  matchedVariant: TVariant | null
}

/**
 * Builds an O(1) lookup Map keyed by lowercased SKU for high-cardinality minimarket catalogs.
 */
export function buildSkuIndexMap<
  TProduct extends PosStockProductLike = PosStockProductLike,
  TVariant extends PosStockVariantLike = PosStockVariantLike
>(products: TProduct[]): Map<string, SkuIndexEntry<TProduct, TVariant>[]> {
  const index = new Map<string, SkuIndexEntry<TProduct, TVariant>[]>()
  if (!Array.isArray(products)) return index

  for (const p of products) {
    if (!p || p.is_sellable === false) continue

    const pSku = String(p.sku || '').trim().toLowerCase()
    if (pSku) {
      const bucket = index.get(pSku) || []
      if (!bucket.some((e) => e.product.id === p.id && e.matchedVariant === null)) {
        bucket.push({ product: p, matchedVariant: null })
        index.set(pSku, bucket)
      }
    }

    const variants = Array.isArray(p.product_variants) ? (p.product_variants as TVariant[]) : []
    for (const v of variants) {
      if (!v) continue
      const vSku = String(v.sku || '').trim().toLowerCase()
      if (vSku) {
        const bucket = index.get(vSku) || []
        if (!bucket.some((e) => e.product.id === p.id && e.matchedVariant?.id === v.id)) {
          bucket.push({ product: p, matchedVariant: v })
          index.set(vSku, bucket)
        }
      }
    }
  }

  return index
}

/**
 * O(1) synchronous exact-SKU lookup using a prebuilt index map from buildSkuIndexMap().
 */
export function findExactSkuFromIndex<
  TProduct extends PosStockProductLike = PosStockProductLike,
  TVariant extends PosStockVariantLike = PosStockVariantLike
>(
  index: Map<string, SkuIndexEntry<TProduct, TVariant>[]>,
  rawQuery: string
): ExactSkuMatchResult<TProduct, TVariant> {
  const q = String(rawQuery || '').trim().toLowerCase()
  if (!q || /\s/.test(q)) return { status: 'none' }

  const matches = index.get(q)
  if (!matches || matches.length === 0) return { status: 'none' }
  if (matches.length === 1) {
    return {
      status: 'single',
      product: matches[0].product,
      matchedVariant: matches[0].matchedVariant
    }
  }
  return { status: 'multiple', count: matches.length }
}

