"use client"

import { useState, useEffect, useMemo, useRef } from 'react'
import { Search, Tag, Package, Plus, CheckCircle2 } from './RetailIcons'
import { FullScreenModal } from '@/components/ui/FullScreenModal'
import { rankProductsByQuery } from '@/lib/productSearchHelper'
import {
  findExactSkuFromIndex,
  parseBarcodeQuantityPrefix,
  type SkuIndexEntry
} from '@/lib/pos/posScanAndStock'
import { normalizeWholesaleTiers } from '@/lib/pricing/wholesalePricing'

const MAX_VISIBLE_CATALOG = 50

interface RetailPriceCheckModalProps {
  isOpen: boolean
  initialTab: 'price_check' | 'catalog'
  onClose: () => void
  products: any[]
  categories: any[]
  skuIndexMap: Map<string, SkuIndexEntry<any, any>[]>
  onSelectProduct: (product: any, matchedVariant?: any | null) => void
  formatIDR: (val: number) => string
}

export default function RetailPriceCheckModal({
  isOpen,
  initialTab,
  onClose,
  products,
  categories,
  skuIndexMap,
  onSelectProduct,
  formatIDR
}: RetailPriceCheckModalProps) {
  const [activeTab, setActiveTab] = useState<'price_check' | 'catalog'>(initialTab)
  const [query, setQuery] = useState('')
  const [selectedCategoryId, setSelectedCategoryId] = useState<string>('all')
  const [inspectedProduct, setInspectedProduct] = useState<any | null>(null)
  const [inspectedVariant, setInspectedVariant] = useState<any | null>(null)

  const inputRef = useRef<HTMLInputElement | null>(null)
  const prevIsOpenRef = useRef(false)

  // One-time transition guard (prevIsOpenRef invariant)
  useEffect(() => {
    const isTransitionToOpen = isOpen && !prevIsOpenRef.current
    prevIsOpenRef.current = isOpen
    if (!isTransitionToOpen) return

    setActiveTab(initialTab)
    setQuery('')
    setSelectedCategoryId('all')
    setInspectedProduct(null)
    setInspectedVariant(null)

    const timer = setTimeout(() => {
      inputRef.current?.focus()
    }, 60)
    return () => clearTimeout(timer)
  }, [isOpen, initialTab])

  // Switch focus when user changes tabs inside the modal
  useEffect(() => {
    if (!isOpen) return
    const timer = setTimeout(() => {
      inputRef.current?.focus()
    }, 40)
    return () => clearTimeout(timer)
  }, [activeTab, isOpen])

  const sellableProducts = useMemo(
    () => (products || []).filter((p) => p && p.is_sellable !== false),
    [products]
  )

  const { filteredCatalog, totalMatchingCount } = useMemo(() => {
    if (!isOpen) return { filteredCatalog: [], totalMatchingCount: 0 }
    const byCat =
      selectedCategoryId === 'all'
        ? sellableProducts
        : sellableProducts.filter((p) => String(p.category_id || '') === selectedCategoryId)

    const q = query.trim()
    const matched = q ? rankProductsByQuery(byCat, q) : byCat
    return {
      filteredCatalog: matched.slice(0, MAX_VISIBLE_CATALOG),
      totalMatchingCount: matched.length
    }
  }, [isOpen, sellableProducts, selectedCategoryId, query])

  const handlePriceCheckSubmit = (e: React.FormEvent) => {
    e.preventDefault()
    const trimmed = query.trim()
    if (!trimmed) return

    const { code } = parseBarcodeQuantityPrefix(trimmed)
    const lookupCode = code || trimmed
    const exact = findExactSkuFromIndex(skuIndexMap, lookupCode)
    if (exact.status === 'single') {
      setInspectedProduct(exact.product)
      setInspectedVariant(exact.matchedVariant)
      setQuery('')
      inputRef.current?.focus()
      return
    }

    const ranked = rankProductsByQuery(sellableProducts, lookupCode)
    if (ranked.length > 0) {
      setInspectedProduct(ranked[0])
      setInspectedVariant(null)
    } else {
      setInspectedProduct(null)
      setInspectedVariant(null)
    }
    inputRef.current?.select()
  }

  const inspectedPrice = inspectedVariant
    ? Number(inspectedVariant.price || inspectedProduct?.price || 0)
    : Number(inspectedProduct?.price || 0)

  const inspectedTiers = useMemo(() => {
    if (!inspectedProduct) return []
    const raw = inspectedVariant?.wholesale_tiers ?? inspectedProduct?.wholesale_tiers
    return normalizeWholesaleTiers(raw)
  }, [inspectedProduct, inspectedVariant])

  const inspectedStock = useMemo(() => {
    if (!inspectedProduct) return null
    if (inspectedProduct.stock_type !== 'tracked') return null
    if (inspectedVariant && inspectedVariant.stock_quantity !== null && inspectedVariant.stock_quantity !== undefined) {
      const vs = Number(inspectedVariant.stock_quantity)
      if (Number.isFinite(vs) && vs > 0) return vs
    }
    return Number(inspectedProduct.stock_quantity ?? 0)
  }, [inspectedProduct, inspectedVariant])

  if (!isOpen) return null

  return (
    <FullScreenModal
      isOpen={isOpen}
      onClose={onClose}
      title={activeTab === 'price_check' ? 'Cek Harga Cepat (F6)' : 'Browse Katalog Produk (F10)'}
      desktopSize="lg"
      footer={
        <div className="flex items-center justify-between gap-2 w-full">
          <div className="text-xs text-slate-500">
            {activeTab === 'catalog'
              ? `Menampilkan ${filteredCatalog.length} dari ${totalMatchingCount} produk`
              : 'Scan barcode langsung untuk cek harga berikutnya'}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold cursor-pointer"
          >
            Tutup (Esc)
          </button>
        </div>
      }
    >
      <div className="flex flex-col gap-4">
        {/* Sticky Top Controls (no nested scrollbox per mobile-modal-ux) */}
        <div className="sticky -top-5 z-20 bg-white pt-5 pb-3 -mt-5 -mx-4 px-4 sm:-mx-6 sm:px-6 border-b border-slate-200 space-y-3">
          {/* Mode Switcher Tabs */}
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => {
                setActiveTab('price_check')
                setQuery('')
              }}
              className={`px-3.5 py-2 rounded-lg text-xs font-bold transition-colors cursor-pointer border ${
                activeTab === 'price_check'
                  ? 'bg-blue-600 text-white border-blue-600'
                  : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'
              }`}
            >
              Cek Harga (F6)
            </button>
            <button
              type="button"
              onClick={() => {
                setActiveTab('catalog')
                setQuery('')
              }}
              className={`px-3.5 py-2 rounded-lg text-xs font-bold transition-colors cursor-pointer border ${
                activeTab === 'catalog'
                  ? 'bg-blue-600 text-white border-blue-600'
                  : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'
              }`}
            >
              Browse Katalog &amp; Non-Barcode (F10)
            </button>
          </div>

          {/* Search / Scan Input */}
          <form onSubmit={handlePriceCheckSubmit} className="relative">
            <Search className="w-4 h-4 text-blue-600 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              ref={inputRef}
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={
                activeTab === 'price_check'
                  ? 'Scan barcode atau ketik nama / SKU lalu tekan Enter...'
                  : 'Cari nama produk atau SKU...'
              }
              className="w-full pl-10 pr-4 py-2.5 rounded-lg border-[1.5px] border-blue-500 bg-[#F8FAFF] focus:bg-white text-base sm:text-sm font-medium text-slate-900 outline-none focus:border-blue-600 focus:ring-2 focus:ring-blue-500/15"
            />
          </form>

          {/* Sticky Category Pills for Browse Catalog */}
          {activeTab === 'catalog' && (
            <div className="flex items-center gap-2 overflow-x-auto pb-0.5 [scrollbar-width:none] [-ms-overflow-style:none] [&::-webkit-scrollbar]:hidden">
              <button
                type="button"
                onClick={() => setSelectedCategoryId('all')}
                className={`px-3 py-1.5 rounded-full text-xs font-semibold shrink-0 cursor-pointer border ${
                  selectedCategoryId === 'all'
                    ? 'bg-blue-600 text-white border-blue-600'
                    : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                }`}
              >
                Semua Kategori
              </button>
              {(categories || []).map((cat) => (
                <button
                  key={cat.id}
                  type="button"
                  onClick={() => setSelectedCategoryId(String(cat.id))}
                  className={`px-3 py-1.5 rounded-full text-xs font-semibold shrink-0 cursor-pointer border ${
                    selectedCategoryId === String(cat.id)
                      ? 'bg-blue-600 text-white border-blue-600'
                      : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                  }`}
                >
                  {cat.name}
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Tab 1: Price Check Display */}
        {activeTab === 'price_check' && (
          <div className="space-y-4">
            {inspectedProduct ? (
              <div className="rounded-xl border border-slate-200 border-t-[3px] border-t-blue-600 bg-[#F8FAFF] p-5 space-y-4">
                <div className="flex flex-wrap items-start justify-between gap-4">
                  <div className="min-w-0 flex-1">
                    <div className="text-xs font-mono text-slate-500">
                      SKU: {inspectedVariant?.sku || inspectedProduct.sku || '-'}
                    </div>
                    <h4 className="text-lg font-bold text-slate-900 mt-0.5 break-words">
                      {inspectedProduct.name}
                      {inspectedVariant?.name && (
                        <span className="font-normal text-slate-600"> — {inspectedVariant.name}</span>
                      )}
                    </h4>
                    <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs">
                      <span className="px-2 py-0.5 rounded bg-white border border-slate-200 text-slate-600 font-medium">
                        Satuan: {inspectedProduct.unit || 'pcs'}
                      </span>
                      {inspectedStock !== null ? (
                        <span
                          className={`px-2 py-0.5 rounded font-bold ${
                            inspectedStock > 0
                              ? 'bg-emerald-100 text-emerald-800'
                              : 'bg-rose-100 text-rose-700'
                          }`}
                        >
                          Stok: {inspectedStock}
                        </span>
                      ) : (
                        <span className="px-2 py-0.5 rounded bg-slate-200 text-slate-700 font-medium">
                          Non-Stok / Jasa
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="text-right shrink-0">
                    <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                      Harga Jual
                    </div>
                    <div className="text-3xl font-mono font-extrabold text-blue-700 tabular-nums mt-0.5">
                      {formatIDR(inspectedPrice)}
                    </div>
                  </div>
                </div>

                {inspectedTiers.length > 0 && (
                  <div className="rounded-lg border border-emerald-200 bg-white p-3">
                    <div className="flex items-center gap-1.5 text-xs font-bold text-emerald-800 mb-2">
                      <Tag className="w-3.5 h-3.5" />
                      Harga Grosir Bertingkat
                    </div>
                    <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                      {inspectedTiers.map((t) => (
                        <div
                          key={t.min_qty}
                          className="px-3 py-2 rounded-md bg-emerald-50 border border-emerald-100 flex items-center justify-between gap-2"
                        >
                          <span className="text-xs font-semibold text-emerald-900">
                            &ge; {t.min_qty} {inspectedProduct.unit || 'pcs'}
                          </span>
                          <span className="text-xs font-mono font-bold text-emerald-800 tabular-nums">
                            {formatIDR(t.price)}
                          </span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}

                <div className="flex items-center justify-end gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => {
                      onSelectProduct(inspectedProduct, inspectedVariant)
                      onClose()
                    }}
                    className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold cursor-pointer"
                  >
                    <Plus className="w-4 h-4" />
                    Masukkan ke Keranjang
                  </button>
                </div>
              </div>
            ) : (
              <div className="rounded-xl border border-dashed border-slate-300 bg-[#F8FAFC] p-8 text-center">
                <CheckCircle2 className="w-8 h-8 text-blue-500 mx-auto mb-2" />
                <p className="text-sm font-semibold text-slate-800">Scan Barcode untuk Cek Harga</p>
                <p className="text-xs text-slate-500 mt-1">
                  Hasil harga normal, harga grosir, dan sisa stok akan tampil besar di sini tanpa menambah ke keranjang.
                </p>
              </div>
            )}

            {/* Quick matching suggestions when typing in Price Check */}
            {query.trim().length >= 2 && filteredCatalog.length > 0 && (
              <div className="border border-slate-200 rounded-xl overflow-hidden divide-y divide-slate-100">
                {filteredCatalog.slice(0, 8).map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => {
                      setInspectedProduct(p)
                      setInspectedVariant(null)
                      setQuery('')
                    }}
                    className="w-full px-4 py-2.5 text-left hover:bg-blue-50 flex items-center justify-between gap-3 cursor-pointer"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="text-xs font-semibold text-slate-900 truncate">{p.name}</div>
                      <div className="text-[11px] font-mono text-slate-500 truncate">
                        {p.sku || '-'} {p.stock_type === 'tracked' ? `• Stok ${p.stock_quantity ?? 0}` : ''}
                      </div>
                    </div>
                    <div className="text-xs font-mono font-bold text-slate-900 tabular-nums shrink-0">
                      {formatIDR(Number(p.price || 0))}
                    </div>
                  </button>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Tab 2: Browse Catalog by Category */}
        {activeTab === 'catalog' && (
          <div className="space-y-3">
            {/* Category Pills */}
            <div className="flex items-center gap-2 overflow-x-auto pb-1 [scrollbar-width:none] [-ms-overflow-style:none] [&::-webkit-scrollbar]:hidden">
              <button
                type="button"
                onClick={() => setSelectedCategoryId('all')}
                className={`px-3 py-1.5 rounded-full text-xs font-semibold shrink-0 cursor-pointer border ${
                  selectedCategoryId === 'all'
                    ? 'bg-blue-600 text-white border-blue-600'
                    : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                }`}
              >
                Semua Kategori
              </button>
              {(categories || []).map((cat) => (
                <button
                  key={cat.id}
                  type="button"
                  onClick={() => setSelectedCategoryId(String(cat.id))}
                  className={`px-3 py-1.5 rounded-full text-xs font-semibold shrink-0 cursor-pointer border ${
                    selectedCategoryId === String(cat.id)
                      ? 'bg-blue-600 text-white border-blue-600'
                      : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                  }`}
                >
                  {cat.name}
                </button>
              ))}
            </div>

            {/* Product List (DOM Windowed max 50) */}
            {filteredCatalog.length === 0 ? (
              <div className="py-10 text-center text-xs text-slate-500">
                <Package className="w-7 h-7 text-slate-300 mx-auto mb-2" />
                Tidak ada produk yang cocok.
              </div>
            ) : (
              <div className="border border-slate-200 rounded-xl overflow-hidden divide-y divide-slate-100">
                {filteredCatalog.map((p) => {
                  const isTracked = p.stock_type === 'tracked'
                  const isOut = isTracked && Number(p.stock_quantity ?? 0) <= 0
                  const hasVars = Array.isArray(p.product_variants) && p.product_variants.length > 0

                  return (
                    <button
                      key={p.id}
                      type="button"
                      disabled={isOut && !hasVars}
                      onClick={() => {
                        onSelectProduct(p, null)
                        onClose()
                      }}
                      className={`w-full px-4 py-3 text-left flex items-center justify-between gap-3 transition-colors ${
                        isOut && !hasVars
                          ? 'bg-slate-50 text-slate-400 cursor-not-allowed'
                          : 'bg-white hover:bg-blue-50 cursor-pointer'
                      }`}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="text-[13px] font-semibold text-slate-900 truncate">
                          {p.name}
                        </div>
                        <div className="flex flex-wrap items-center gap-2 mt-0.5 text-[11px] text-slate-500">
                          {p.sku && <span className="font-mono">{p.sku}</span>}
                          {isTracked && (
                            <span className={isOut ? 'text-rose-600 font-bold' : 'text-slate-500'}>
                              Stok: {p.stock_quantity ?? 0}
                            </span>
                          )}
                          {hasVars && (
                            <span className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 font-semibold">
                              {p.product_variants.length} Varian
                            </span>
                          )}
                        </div>
                      </div>
                      <div className="text-right shrink-0">
                        <div className="text-[13px] font-mono font-bold text-slate-950 tabular-nums">
                          {formatIDR(Number(p.price || 0))}
                        </div>
                        {p.unit && <div className="text-[10px] text-slate-400">/{p.unit}</div>}
                      </div>
                    </button>
                  )
                })}
              </div>
            )}
          </div>
        )}
      </div>
    </FullScreenModal>
  )
}
