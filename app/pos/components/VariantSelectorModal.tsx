"use client"
import { useState, useMemo, useEffect, useRef } from 'react'
import { useModalBackHandler } from '@/hooks/useModalBackHandler'
import { supabase } from '@/lib/supabase'
import { PosSalesType, PosPriceTiers, resolvePosItemPrice } from '@/lib/posCatalogStore'
import { WholesaleTier, isDimensionUnit, resolveWholesaleUnitPrice } from '@/lib/pricing/wholesalePricing'

export type VariantOption = {
  id: string
  name: string
  price: number
  price_tiers?: PosPriceTiers | null
  wholesale_tiers?: WholesaleTier[] | null
  costPrice?: number
  cost_price?: number
  stockQuantity?: number
}

export type ModifierGroup = {
  id: string
  name: string
  required?: boolean
  options: {
    id: string
    name: string
    priceExtra: number
    costPrice?: number
  }[]
}

type Props = {
  isOpen: boolean
  onClose: () => void
  salesType?: PosSalesType
  existingProductQtyInCart?: number
  existingVariantQtyMap?: Record<string, number>
  product: {
    id: string
    name: string
    price: number
    cost_price?: number
    costPrice?: number
    price_tiers?: PosPriceTiers | null
    wholesale_tiers?: WholesaleTier[] | null
    unit?: string | null
    pricing_type?: string | null
    stock_type?: string | null
    stock_quantity: number
    variants?: VariantOption[]
    product_variants?: any[]
    modifiers?: ModifierGroup[]
    product_modifiers?: any[]
    has_variants?: boolean
  } | null
  onAddToCart: (item: {
    product: any
    selectedVariant?: VariantOption
    selectedModifiers: { group: string; name: string; priceExtra: number; costPrice?: number }[]
    note: string
    quantity?: number
    finalPrice: number
  }) => void
}

export default function VariantSelectorModal({
  isOpen,
  onClose,
  salesType = 'basic',
  existingProductQtyInCart = 0,
  existingVariantQtyMap = {},
  product,
  onAddToCart
}: Props) {
  useModalBackHandler(isOpen, onClose)

  // Fallback state if variants or modifiers need on-the-fly fetch
  const [fetchedVariants, setFetchedVariants] = useState<VariantOption[]>([])
  const [fetchedModifiers, setFetchedModifiers] = useState<any[]>([])
  const [isLoadingVariants, setIsLoadingVariants] = useState(false)

  // Fetch variants & modifiers from DB if not preloaded (Self-Healing POS Resilience)
  useEffect(() => {
    if (!isOpen || !product?.id) {
      setFetchedVariants([])
      setFetchedModifiers([])
      setIsLoadingVariants(false)
      return
    }

    const rawVars = (product as any).product_variants || product.variants
    const hasPreloadedVars = Array.isArray(rawVars) && rawVars.length > 0
    const rawMods = (product as any).product_modifiers || product.modifiers
    const hasPreloadedMods = Array.isArray(rawMods) && rawMods.length > 0

    if (!hasPreloadedVars || !hasPreloadedMods) {
      let active = true
      if (!hasPreloadedVars && product.has_variants) {
        setIsLoadingVariants(true)
      }

      Promise.all([
        !hasPreloadedVars
          ? supabase
              .from('product_variants')
              .select('*')
              .eq('product_id', product.id)
              .order('created_at', { ascending: true })
          : Promise.resolve({ data: null, error: null }),
        !hasPreloadedMods
          ? supabase
              .from('product_modifiers')
              .select('*')
              .eq('product_id', product.id)
              .order('created_at', { ascending: true })
          : Promise.resolve({ data: null, error: null })
      ]).then(([varRes, modRes]) => {
        if (!active) return
        setIsLoadingVariants(false)
        if (!varRes.error && varRes.data && varRes.data.length > 0) {
          const parentFallbackPrice = resolvePosItemPrice(product, salesType, Number(product.price || 0))
          setFetchedVariants(
            varRes.data.map((v: any) => ({
              id: v.id,
              name: v.name || '',
              price: resolvePosItemPrice(v, salesType, parentFallbackPrice),
              price_tiers: v.price_tiers || null,
              wholesale_tiers: v.wholesale_tiers || null,
              costPrice: Number(v.cost_price ?? v.costPrice ?? 0),
              cost_price: Number(v.cost_price ?? v.costPrice ?? 0),
              stockQuantity: Number(v.stock_quantity ?? 0)
            }))
          )
        }
        if (!modRes.error && modRes.data && modRes.data.length > 0) {
          setFetchedModifiers(modRes.data)
        }
      })

      return () => {
        active = false
      }
    } else {
      setFetchedVariants([])
      setFetchedModifiers([])
      setIsLoadingVariants(false)
    }
  }, [isOpen, product, salesType])

  // Resolve real database variants or props with Sales Type awareness
  const variants: VariantOption[] = useMemo(() => {
    if (!product) return []
    const parentEffectivePrice = resolvePosItemPrice(product, salesType, Number(product.price || 0))
    const raw = (product as any).product_variants || product.variants
    if (Array.isArray(raw) && raw.length > 0) {
      return raw.map((v: any) => ({
        id: v?.id || '',
        name: v?.name || '',
        price: resolvePosItemPrice(v, salesType, parentEffectivePrice),
        price_tiers: v?.price_tiers || null,
        wholesale_tiers: v?.wholesale_tiers || null,
        costPrice: Number(v?.cost_price ?? v?.costPrice ?? 0),
        cost_price: Number(v?.cost_price ?? v?.costPrice ?? 0),
        stockQuantity: Number(v?.stock_quantity ?? 0)
      }))
    }
    if (fetchedVariants.length > 0) {
      return fetchedVariants
    }
    return []
  }, [product, fetchedVariants, salesType])

  // Resolve real database modifiers or props
  const modifierGroups: ModifierGroup[] = useMemo(() => {
    if (!product) return []
    const raw =
      (Array.isArray((product as any).product_modifiers) && (product as any).product_modifiers.length > 0
        ? (product as any).product_modifiers
        : null) ||
      (Array.isArray(product.modifiers) && product.modifiers.length > 0 ? product.modifiers : null) ||
      fetchedModifiers

    if (Array.isArray(raw) && raw.length > 0) {
      if (raw[0]?.group_name) {
        const map: Record<string, ModifierGroup> = {}
        for (const m of raw) {
          if (!m) continue
          const gName = m.group_name || 'Kustomisasi'
          if (!map[gName]) {
            map[gName] = {
              id: `g-${gName}`,
              name: gName,
              required: Boolean(m.is_required),
              options: []
            }
          }
          map[gName].options.push({
            id: m.id || `${gName}-${m.option_name}`,
            name: m.option_name || '',
            priceExtra: Number(m.price_extra || 0),
            costPrice: Number(m.cost_price || 0)
          })
        }
        return Object.values(map)
      }
      return raw
    }
    return []
  }, [product, fetchedModifiers])

  // Check if variants follow the multi-attribute hyphen pattern (e.g. "Hitam - XL")
  const isMultiAttribute = useMemo(() => {
    return (
      variants.length > 1 &&
      variants.every((v) => typeof v?.name === 'string' && v.name.includes(' - '))
    )
  }, [variants])

  // Extract unique attribute dimensions
  const attributeDimensions = useMemo(() => {
    if (!isMultiAttribute || variants.length === 0 || !variants[0]?.name) return []
    const sampleParts = (variants[0].name || '').split(' - ')
    const numDimensions = sampleParts.length

    const dims: Array<{ label: string; values: string[] }> = []
    for (let i = 0; i < numDimensions; i++) {
      const uniqueValues = Array.from(
        new Set(
          variants
            .map((v) => {
              const parts = (v?.name || '').split(' - ')
              return parts[i]?.trim() || ''
            })
            .filter(Boolean)
        )
      )

      // Intelligent Auto-Naming for Group Labels
      let detectedLabel = `Pilihan Atribut ${i + 1}`
      const lowerVals = uniqueValues.map((v) => v.toLowerCase())
      const sizeKeywords = [
        's', 'm', 'l', 'xl', 'xxl', 'xxxl', 'all size',
        '28', '29', '30', '31', '32', '33', '34', '35', '36', '37', '38', '39', '40', '41', '42', '43', '44', '45',
        'small', 'medium', 'large'
      ]
      const colorKeywords = [
        'hitam', 'putih', 'merah', 'biru', 'kuning', 'hijau', 'navy', 'abu', 'cokelat', 'maroon', 'pink', 'gold', 'silver',
        'black', 'white', 'red', 'blue', 'green', 'cream', 'beige'
      ]
      const tempKeywords = ['panas', 'dingin', 'hangat', 'hot', 'ice', 'iced', 'less ice', 'normal ice', 'no ice']

      if (lowerVals.some((v) => colorKeywords.includes(v))) {
        detectedLabel = 'Warna'
      } else if (lowerVals.some((v) => sizeKeywords.includes(v))) {
        detectedLabel = 'Ukuran / Size'
      } else if (lowerVals.some((v) => tempKeywords.includes(v))) {
        detectedLabel = 'Suhu / Es'
      } else {
        detectedLabel = i === 0 ? 'Tipe / Atribut 1' : `Pilihan Atribut ${i + 1}`
      }

      dims.push({
        label: detectedLabel,
        values: uniqueValues
      })
    }
    return dims
  }, [variants, isMultiAttribute])

  const [selectedAttrValues, setSelectedAttrValues] = useState<Record<number, string>>({})
  const [selectedVariant, setSelectedVariant] = useState<VariantOption | null>(null)
  const [selectedModifiers, setSelectedModifiers] = useState<Record<string, { group: string; name: string; priceExtra: number; costPrice?: number }>>({})
  const [quantity, setQuantity] = useState(1)
  const [note, setNote] = useState('')
  const prevIsOpenRef = useRef(false)

  // Sync state ONLY when modal first opens (prevents wiping quantity/note if variants load later)
  useEffect(() => {
    const isTransitionToOpen = isOpen && !prevIsOpenRef.current
    prevIsOpenRef.current = isOpen

    if (!isOpen) {
      setSelectedVariant(null)
      setSelectedModifiers({})
      setQuantity(1)
      setNote('')
      setSelectedAttrValues({})
      return
    }

    if (!isTransitionToOpen) return

    setQuantity(1)
    setNote('')
    if (isMultiAttribute && attributeDimensions.length > 0) {
      const initialAttrs: Record<number, string> = {}
      attributeDimensions.forEach((dim, idx) => {
        initialAttrs[idx] = dim.values[0] || ''
      })
      setSelectedAttrValues(initialAttrs)
      const targetName = attributeDimensions.map((_, i) => initialAttrs[i]).filter(Boolean).join(' - ')
      const found = variants.find((v) => (v?.name || '').trim() === targetName)
      setSelectedVariant(found || variants[0] || null)
    } else {
      setSelectedVariant(variants[0] || null)
    }

    const initialMods: Record<string, { group: string; name: string; priceExtra: number; costPrice?: number }> = {}
    for (const g of modifierGroups) {
      if (g.required && g.options.length > 0) {
        initialMods[g.id] = { group: g.name, name: g.options[0].name, priceExtra: g.options[0].priceExtra, costPrice: g.options[0].costPrice }
      }
    }
    setSelectedModifiers(initialMods)
  }, [isOpen, product, variants, modifierGroups, isMultiAttribute, attributeDimensions])

  // Fallback: jika varian baru selesai dimuat setelah modal terbuka dan varian belum terpilih
  useEffect(() => {
    if (isOpen && variants.length > 0 && !selectedVariant) {
      setSelectedVariant(variants[0])
    }
  }, [isOpen, variants, selectedVariant])

  const maxAllowedQty: number | null = useMemo(() => {
    if (!product || product.stock_type !== 'tracked') return null
    const parentRemaining = Math.max(
      0,
      Number(product.stock_quantity ?? 0) - Number(existingProductQtyInCart || 0)
    )
    const perVariantStockActive = variants.some((v) => Number(v.stockQuantity ?? 0) > 0)
    if (selectedVariant?.id && perVariantStockActive) {
      const variantUsed = Number(existingVariantQtyMap?.[selectedVariant.id] || 0)
      const variantRemaining = Math.max(0, Number(selectedVariant.stockQuantity ?? 0) - variantUsed)
      return Math.min(parentRemaining, variantRemaining)
    }
    return parentRemaining
  }, [product, existingProductQtyInCart, variants, selectedVariant, existingVariantQtyMap])

  // Clamp quantity only if remaining stock drops below current quantity (never wipes note/selections)
  useEffect(() => {
    if (isOpen && maxAllowedQty !== null && maxAllowedQty > 0 && quantity > maxAllowedQty) {
      setQuantity(maxAllowedQty)
    }
  }, [isOpen, maxAllowedQty, quantity])

  // Calculate final unit price (with wholesale tier resolution)
  const extraTotal = Object.values(selectedModifiers).reduce((acc, m) => acc + (m?.priceExtra || 0), 0)
  const basePrice = selectedVariant
    ? Number(selectedVariant.price || 0)
    : resolvePosItemPrice(product, salesType, Number(product?.price || 0))
  const isDimProduct = isDimensionUnit(product?.unit) || product?.pricing_type === 'area'
  const wholesaleRes = resolveWholesaleUnitPrice({
    basePrice,
    wholesaleTiers: selectedVariant ? selectedVariant.wholesale_tiers : product?.wholesale_tiers,
    qty: quantity,
    isDimensionProduct: isDimProduct
  })
  const finalPrice = wholesaleRes.unitPrice + extraTotal

  const handleToggleModifier = (group: ModifierGroup, opt: { id: string; name: string; priceExtra: number; costPrice?: number }) => {
    setSelectedModifiers((prev) => {
      const copy = { ...prev }
      if (group.required) {
        // Single select (radio) for required groups
        copy[group.id] = { group: group.name, name: opt.name, priceExtra: opt.priceExtra, costPrice: opt.costPrice }
      } else {
        // Multi select (checkbox) for optional customization groups
        const key = `${group.id}__${opt.id}`
        if (copy[key]) {
          delete copy[key]
        } else {
          copy[key] = { group: group.name, name: opt.name, priceExtra: opt.priceExtra, costPrice: opt.costPrice }
        }
      }
      return copy
    })
  }

  const isOutOfStock = maxAllowedQty !== null && maxAllowedQty <= 0

  const handleConfirm = () => {
    if (!product || isOutOfStock) return
    const clampedQty =
      maxAllowedQty !== null ? Math.min(maxAllowedQty, Math.max(1, quantity)) : Math.max(1, quantity)
    const rawVarCost = Number(selectedVariant?.cost_price || selectedVariant?.costPrice || 0)
    const fallbackParentCost = Number(product?.cost_price || product?.costPrice || 0)
    const effectiveVarCost = rawVarCost > 0 ? rawVarCost : fallbackParentCost
    const resolvedVariant = selectedVariant ? {
      ...selectedVariant,
      cost_price: effectiveVarCost,
      costPrice: effectiveVarCost
    } : undefined

    onAddToCart({
      product,
      selectedVariant: resolvedVariant,
      selectedModifiers: Object.values(selectedModifiers),
      note,
      quantity: clampedQty,
      finalPrice
    })
    onClose()
  }

  // All Hooks have run unconditionally above. Early return guard is safe here.
  if (!isOpen || !product) return null

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/60 backdrop-blur-xs p-0 sm:p-4">
      <div className="w-full sm:max-w-lg bg-white rounded-t-2xl sm:rounded-2xl shadow-2xl overflow-hidden flex flex-col max-h-[90vh]">
        {/* Header */}
        <div className="px-5 py-4 border-b border-gray-100 flex items-center justify-between bg-gray-50/50">
          <div>
            <h3 className="font-bold text-gray-900 text-lg leading-tight">{product.name}</h3>
            <p className="text-xs text-gray-500">
              {variants.length > 0 && modifierGroups.length > 0
                ? 'Pilih opsi varian dan modifier produk'
                : variants.length > 0
                ? 'Pilih opsi varian produk'
                : 'Pilih modifier produk'}
            </p>
          </div>
          <button 
            onClick={onClose}
            className="w-8 h-8 rounded-full bg-gray-100 text-gray-500 hover:text-gray-700 flex items-center justify-center transition"
          >
            ✕
          </button>
        </div>

        {/* Content Body */}
        <div className="p-5 overflow-y-auto space-y-6 flex-1 text-sm">
          {/* Loading state for on-the-fly variant fetch */}
          {isLoadingVariants && (
            <div className="py-8 flex flex-col items-center justify-center gap-2 text-gray-400">
              <div className="w-6 h-6 border-2 border-indigo-600 border-t-transparent rounded-full animate-spin" />
              <p className="text-xs">Memuat varian produk...</p>
            </div>
          )}

          {/* Varian Selection */}
          {!isLoadingVariants && variants.length > 0 && (
            <div>
              {isMultiAttribute ? (
                /* Multi-Attribute Chip Selector (e.g. Warna -> Ukuran) */
                <div className="space-y-4">
                  {attributeDimensions.map((dim, dimIdx) => (
                    <div key={dimIdx}>
                      <label className="block text-xs font-semibold text-gray-700 uppercase tracking-wider mb-2">
                        {dim.label} <span className="text-red-500">*</span>
                      </label>
                      <div className="flex flex-wrap gap-2">
                        {dim.values.map(val => {
                          const isSelected = selectedAttrValues[dimIdx] === val
                          return (
                            <button
                              key={val}
                              type="button"
                              onClick={() => {
                                const updated = { ...selectedAttrValues, [dimIdx]: val }
                                setSelectedAttrValues(updated)
                                const targetName = attributeDimensions.map((_, i) => updated[i]).filter(Boolean).join(' - ')
                                const found = variants.find(v => (v?.name || '').trim() === targetName)
                                if (found) setSelectedVariant(found)
                              }}
                              className={`px-3.5 py-2 rounded-xl text-xs font-bold transition border ${
                                isSelected
                                  ? 'border-indigo-600 bg-indigo-600 text-white shadow-xs'
                                  : 'border-gray-200 text-gray-700 hover:bg-gray-50'
                              }`}
                            >
                              {val}
                            </button>
                          )
                        })}
                      </div>
                    </div>
                  ))}

                  {selectedVariant && (
                    <div className="p-3 bg-indigo-50/70 border border-indigo-100 rounded-xl flex items-center justify-between text-xs">
                      <div>
                        <span className="font-bold text-indigo-950">{selectedVariant.name}</span>
                        {selectedVariant.stockQuantity !== undefined && (
                          <span className="ml-2 text-[10px] text-slate-500 font-semibold">
                            (Stok: {selectedVariant.stockQuantity})
                          </span>
                        )}
                      </div>
                      <span className="font-extrabold text-indigo-700">
                        Rp {selectedVariant.price.toLocaleString('id-ID')}
                      </span>
                    </div>
                  )}
                </div>
              ) : (
                /* Classic 1D Grid Selection */
                <div>
                  <label className="block text-xs font-semibold text-gray-700 uppercase tracking-wider mb-2">
                    Opsi Varian <span className="text-red-500">*</span>
                  </label>
                  <div className="grid grid-cols-2 gap-2">
                    {variants.map((v) => {
                      const isSelected = selectedVariant?.id === v.id
                      return (
                        <button
                          key={v.id}
                          onClick={() => setSelectedVariant(v)}
                          className={`p-3 text-left rounded-xl border font-medium transition flex flex-col justify-between ${
                            isSelected 
                              ? 'border-indigo-600 bg-indigo-50/60 text-indigo-900 ring-1 ring-indigo-500' 
                              : 'border-gray-200 hover:border-gray-300 text-gray-800'
                          }`}
                        >
                          <span className="text-sm font-semibold">{v.name}</span>
                          <span className="text-xs text-indigo-600 font-bold mt-1">
                            Rp {v.price.toLocaleString('id-ID')}
                          </span>
                        </button>
                      )
                    })}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Modifier Groups */}
          {modifierGroups.map((group) => (
            <div key={group.id} className="pt-2">
              <div className="flex items-center justify-between mb-2">
                <label className="block text-xs font-semibold text-gray-700 uppercase tracking-wider">
                  {group.name}
                </label>
                {group.required ? (
                  <span className="text-[10px] bg-amber-50 text-amber-700 px-2 py-0.5 rounded font-medium">Wajib</span>
                ) : (
                  <span className="text-[10px] bg-gray-100 text-gray-500 px-2 py-0.5 rounded">Opsional</span>
                )}
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {group.options.map((opt) => {
                  const isSelected = group.required
                    ? selectedModifiers[group.id]?.name === opt.name
                    : Boolean(selectedModifiers[`${group.id}__${opt.id}`])
                  return (
                    <button
                      key={opt.id}
                      onClick={() => handleToggleModifier(group, opt)}
                      className={`px-3 py-2.5 rounded-xl border text-left text-xs transition flex items-center justify-between cursor-pointer ${
                        isSelected 
                          ? 'border-indigo-600 bg-indigo-50 text-indigo-900 font-bold ring-1 ring-indigo-500/30' 
                          : 'border-gray-200 text-gray-700 hover:bg-gray-50'
                      }`}
                    >
                      <span>{opt.name}</span>
                      {opt.priceExtra > 0 && (
                        <span className="text-[11px] font-semibold text-indigo-600">+Rp {opt.priceExtra.toLocaleString('id-ID')}</span>
                      )}
                    </button>
                  )
                })}
              </div>
            </div>
          ))}

          {/* Quantity Stepper */}
          <div className="pt-2">
            <div className="flex items-center justify-between gap-2 mb-2">
              <label className="block text-xs font-semibold text-gray-700 uppercase tracking-wider">
                Jumlah / Kuantitas
              </label>
              {maxAllowedQty !== null && (
                <span
                  className={`text-[11px] font-bold px-2 py-0.5 rounded-full ${
                    maxAllowedQty <= 0
                      ? 'bg-rose-100 text-rose-700 border border-rose-200'
                      : quantity >= maxAllowedQty
                        ? 'bg-amber-100 text-amber-800 border border-amber-200'
                        : 'bg-slate-100 text-slate-600'
                  }`}
                >
                  {maxAllowedQty <= 0 ? 'Stok habis / maksimal di keranjang' : `Sisa stok tersedia: ${maxAllowedQty}`}
                </span>
              )}
            </div>
            <div className="flex items-center justify-between bg-slate-50 border border-gray-200 rounded-xl p-1.5">
              <button
                type="button"
                onClick={() => setQuantity((q) => Math.max(1, q - 1))}
                disabled={quantity <= 1 || isOutOfStock}
                className="w-10 h-9 rounded-lg bg-white border border-gray-200 text-gray-700 hover:bg-gray-100 disabled:opacity-40 flex items-center justify-center font-black text-base transition shadow-2xs cursor-pointer"
              >
                -
              </button>
              <input
                type="number"
                min="1"
                max={maxAllowedQty !== null && maxAllowedQty > 0 ? maxAllowedQty : undefined}
                disabled={isOutOfStock}
                value={quantity}
                onChange={(e) => {
                  const parsed = Math.max(1, parseInt(e.target.value, 10) || 1)
                  setQuantity(maxAllowedQty !== null && maxAllowedQty > 0 ? Math.min(maxAllowedQty, parsed) : parsed)
                }}
                onWheel={(e) => e.currentTarget.blur()}
                className="w-20 text-center font-extrabold text-base bg-transparent text-gray-900 outline-none disabled:opacity-40"
              />
              <button
                type="button"
                onClick={() =>
                  setQuantity((q) =>
                    maxAllowedQty !== null ? Math.min(Math.max(1, maxAllowedQty), q + 1) : q + 1
                  )
                }
                disabled={isOutOfStock || (maxAllowedQty !== null && quantity >= maxAllowedQty)}
                className="w-10 h-9 rounded-lg bg-white border border-gray-200 text-gray-700 hover:bg-gray-100 disabled:opacity-40 flex items-center justify-center font-black text-base transition shadow-2xs cursor-pointer"
              >
                +
              </button>
            </div>
          </div>

          {/* Catatan Item */}
          <div className="pt-2">
            <label className="block text-xs font-semibold text-gray-700 uppercase tracking-wider mb-2">
              Catatan Pesanan (Notes)
            </label>
            <input 
              type="text" 
              placeholder="Contoh: Tanpa sedotan, pisahkan es..."
              value={note}
              onChange={(e) => setNote(e.target.value)}
              className="w-full px-3.5 py-2.5 rounded-xl border border-gray-200 text-xs focus:ring-2 focus:ring-indigo-500 outline-none"
            />
          </div>
        </div>

        {/* Footer */}
        <div className="p-4 border-t border-gray-100 bg-gray-50/80 flex items-center justify-between gap-3">
          <div>
            <div className="text-[10px] text-gray-500 uppercase tracking-wide flex items-center gap-1.5">
              <span>Total Harga {quantity > 1 ? `(${quantity}x)` : 'Item'}</span>
              {wholesaleRes.isWholesale && wholesaleRes.appliedTier && (
                <span className="px-1.5 py-0.5 rounded-full bg-amber-100 text-amber-800 font-black normal-case">
                  🏷️ Grosir ≥{wholesaleRes.appliedTier.min_qty}
                </span>
              )}
            </div>
            <div className="text-lg font-bold text-gray-900">
              Rp {(finalPrice * quantity).toLocaleString('id-ID')}
            </div>
          </div>
          <button
            onClick={handleConfirm}
            disabled={isOutOfStock}
            className="flex-1 py-3 px-4 bg-indigo-600 hover:bg-indigo-700 active:bg-indigo-800 disabled:bg-slate-300 disabled:text-slate-600 disabled:cursor-not-allowed text-white font-semibold rounded-xl text-sm transition shadow-sm text-center cursor-pointer"
          >
            {isOutOfStock ? 'Stok Habis / Maksimal di Keranjang' : '+ Tambahkan ke Cart'}
          </button>
        </div>
      </div>
    </div>
  )
}
