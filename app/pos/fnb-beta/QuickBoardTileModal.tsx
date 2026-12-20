"use client"

import { useState, useEffect, useMemo, useRef } from 'react'
import { FullScreenModal } from '@/components/ui/FullScreenModal'
import {
  QUICKBOARD_COLORS,
  QuickBoardTile,
  QuickBoardTileColor,
  QuickBoardTileType,
  createCustomTileId,
  getQuickBoardColorToken,
  pickDeterministicQuickBoardColor
} from '@/lib/pos/quickBoardStore'
import { PosSalesType, resolvePosItemPrice } from '@/lib/posCatalogStore'

const MAX_VISIBLE_ITEMS = 50

interface QuickBoardTileModalProps {
  isOpen: boolean
  onClose: () => void
  slotIndex: number
  initialTile: QuickBoardTile | null
  products: any[]
  categories: any[]
  salesType: PosSalesType
  onSaveTile: (tile: QuickBoardTile) => void
  onRemoveTile: (slotIndex: number) => void
}

export default function QuickBoardTileModal({
  isOpen,
  onClose,
  slotIndex,
  initialTile,
  products,
  categories,
  salesType,
  onSaveTile,
  onRemoveTile
}: QuickBoardTileModalProps) {
  const [tileType, setTileType] = useState<QuickBoardTileType>('product')
  const [searchQuery, setSearchQuery] = useState('')
  const [selectedTargetId, setSelectedTargetId] = useState('')
  const [shortLabel, setShortLabel] = useState('')
  const [customPrice, setCustomPrice] = useState('')
  const [selectedColor, setSelectedColor] = useState<QuickBoardTileColor>('slate')
  const [colSpan, setColSpan] = useState<1 | 2>(1)
  const [rowSpan, setRowSpan] = useState<1 | 2>(1)
  const [isPickingReplacement, setIsPickingReplacement] = useState(false)
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  const isEditMode = initialTile !== null
  // Picker view is shown when adding a new product/category OR when replacing an existing tile's target
  const showPickerView =
    (tileType === 'product' || tileType === 'category') && (!isEditMode || isPickingReplacement)

  // One-time transition guard (prevIsOpenRef invariant)
  const prevIsOpenRef = useRef(false)
  useEffect(() => {
    const isTransitionToOpen = isOpen && !prevIsOpenRef.current
    prevIsOpenRef.current = isOpen
    if (!isTransitionToOpen) return

    setSearchQuery('')
    setErrorMsg(null)
    setIsPickingReplacement(false)

    if (initialTile) {
      setTileType(initialTile.type)
      setSelectedTargetId(initialTile.targetId || '')
      setShortLabel(initialTile.shortLabel || '')
      setCustomPrice(
        initialTile.type === 'custom_item' && typeof initialTile.customPrice === 'number'
          ? String(initialTile.customPrice)
          : ''
      )
      setSelectedColor(initialTile.color || 'slate')
      setColSpan(initialTile.colSpan === 2 ? 2 : 1)
      setRowSpan(initialTile.rowSpan === 2 ? 2 : 1)
    } else {
      setTileType('product')
      setSelectedTargetId('')
      setShortLabel('')
      setCustomPrice('')
      setSelectedColor('blue')
      setColSpan(1)
      setRowSpan(1)
    }
  }, [isOpen, initialTile])

  const filteredProducts = useMemo(() => {
    if (!isOpen || !showPickerView || tileType !== 'product') return []
    const q = searchQuery.trim().toLowerCase()
    const list = Array.isArray(products) ? products : []
    if (!q) return list
    return list.filter((p) => {
      const name = (p?.name || '').toLowerCase()
      const sku = (p?.sku || '').toLowerCase()
      return name.includes(q) || sku.includes(q)
    })
  }, [isOpen, showPickerView, tileType, products, searchQuery])

  const visibleProducts = useMemo(() => filteredProducts.slice(0, MAX_VISIBLE_ITEMS), [filteredProducts])

  const filteredCategories = useMemo(() => {
    if (!isOpen || !showPickerView || tileType !== 'category') return []
    const q = searchQuery.trim().toLowerCase()
    const list = Array.isArray(categories) ? categories : []
    if (!q) return list
    return list.filter((c) => (c?.name || '').toLowerCase().includes(q))
  }, [isOpen, showPickerView, tileType, categories, searchQuery])

  const visibleCategories = useMemo(() => filteredCategories.slice(0, MAX_VISIBLE_ITEMS), [filteredCategories])

  const selectedProductObj = useMemo(() => {
    if (tileType !== 'product' || !selectedTargetId) return null
    return (products || []).find((p) => p?.id === selectedTargetId) || null
  }, [tileType, selectedTargetId, products])

  const selectedCategoryObj = useMemo(() => {
    if (tileType !== 'category' || !selectedTargetId) return null
    return (categories || []).find((c) => c?.id === selectedTargetId) || null
  }, [tileType, selectedTargetId, categories])

  const handleInstantSelectProduct = (p: any) => {
    if (!p?.id) return
    const colorToUse = isEditMode
      ? selectedColor
      : pickDeterministicQuickBoardColor(p.category_id || p.name)
    const labelToUse =
      isEditMode && p.id === initialTile?.targetId ? shortLabel.trim() || undefined : undefined

    onSaveTile({
      slotIndex,
      type: 'product',
      targetId: p.id,
      color: colorToUse,
      shortLabel: labelToUse,
      ...(colSpan === 2 ? { colSpan: 2 } : {}),
      ...(rowSpan === 2 ? { rowSpan: 2 } : {})
    })
    onClose()
  }

  const handleInstantSelectCategory = (c: any) => {
    if (!c?.id) return
    const colorToUse = isEditMode
      ? selectedColor
      : pickDeterministicQuickBoardColor(c.name)
    const labelToUse =
      isEditMode && c.id === initialTile?.targetId ? shortLabel.trim() || undefined : undefined

    onSaveTile({
      slotIndex,
      type: 'category',
      targetId: c.id,
      color: colorToUse,
      shortLabel: labelToUse,
      ...(colSpan === 2 ? { colSpan: 2 } : {}),
      ...(rowSpan === 2 ? { rowSpan: 2 } : {})
    })
    onClose()
  }

  const handleSave = () => {
    setErrorMsg(null)
    if (tileType === 'product') {
      if (!selectedTargetId) {
        setErrorMsg('Pilih produk terlebih dahulu.')
        return
      }
      onSaveTile({
        slotIndex,
        type: 'product',
        targetId: selectedTargetId,
        color: selectedColor,
        shortLabel: shortLabel.trim() || undefined,
        ...(colSpan === 2 ? { colSpan: 2 } : {}),
        ...(rowSpan === 2 ? { rowSpan: 2 } : {})
      })
      onClose()
      return
    }

    if (tileType === 'category') {
      if (!selectedTargetId) {
        setErrorMsg('Pilih kategori terlebih dahulu.')
        return
      }
      onSaveTile({
        slotIndex,
        type: 'category',
        targetId: selectedTargetId,
        color: selectedColor,
        shortLabel: shortLabel.trim() || undefined,
        ...(colSpan === 2 ? { colSpan: 2 } : {}),
        ...(rowSpan === 2 ? { rowSpan: 2 } : {})
      })
      onClose()
      return
    }

    // custom_item
    const labelClean = shortLabel.trim()
    if (!labelClean) {
      setErrorMsg('Masukkan nama tombol custom.')
      return
    }
    const priceNum = Number(String(customPrice).replace(/[^\d]/g, ''))
    if (!Number.isFinite(priceNum) || priceNum < 0) {
      setErrorMsg('Nominal harga tidak valid.')
      return
    }

    onSaveTile({
      slotIndex,
      type: 'custom_item',
      targetId:
        initialTile?.type === 'custom_item' && initialTile.targetId
          ? initialTile.targetId
          : createCustomTileId(),
      color: selectedColor,
      shortLabel: labelClean,
      customPrice: Math.round(priceNum),
      ...(colSpan === 2 ? { colSpan: 2 } : {}),
      ...(rowSpan === 2 ? { rowSpan: 2 } : {})
    })
    onClose()
  }

  const previewToken = getQuickBoardColorToken(selectedColor)
  const previewTitle =
    tileType === 'product'
      ? shortLabel.trim() || selectedProductObj?.name || 'Produk tidak ditemukan'
      : tileType === 'category'
      ? shortLabel.trim() || selectedCategoryObj?.name || 'Kategori tidak ditemukan'
      : shortLabel.trim() || 'Item Custom'
  const previewSubtitle =
    tileType === 'product'
      ? selectedProductObj
        ? `Rp ${resolvePosItemPrice(selectedProductObj, salesType, Number(selectedProductObj.price || 0)).toLocaleString('id-ID')}`
        : 'Perlu pilih ulang'
      : tileType === 'category'
      ? 'Folder Kategori'
      : `Rp ${Number(customPrice || 0).toLocaleString('id-ID')}`

  const modalTitle = showPickerView
    ? tileType === 'category'
      ? isEditMode
        ? 'Ganti Kategori'
        : 'Pilih Kategori'
      : isEditMode
      ? 'Ganti Produk'
      : 'Pilih Produk'
    : isEditMode
    ? `Edit Slot #${slotIndex + 1}`
    : `Custom Item #${slotIndex + 1}`

  const footer = (
    <div className="flex items-center justify-between gap-2 w-full">
      <div>
        {isEditMode && !isPickingReplacement && (
          <button
            type="button"
            onClick={() => {
              onRemoveTile(slotIndex)
              onClose()
            }}
            className="px-3.5 py-2.5 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 text-xs font-bold cursor-pointer min-h-[42px]"
          >
            Hapus Slot
          </button>
        )}
        {isEditMode && isPickingReplacement && (
          <button
            type="button"
            onClick={() => {
              setIsPickingReplacement(false)
              setSearchQuery('')
              setErrorMsg(null)
              if (initialTile) {
                setTileType(initialTile.type)
                setSelectedTargetId(initialTile.targetId || '')
              }
            }}
            className="px-3.5 py-2.5 rounded-lg bg-white hover:bg-slate-100 text-slate-700 border border-slate-300 text-xs font-bold cursor-pointer min-h-[42px]"
          >
            Kembali
          </button>
        )}
      </div>
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={onClose}
          className="px-4 py-2.5 rounded-lg bg-white hover:bg-slate-100 text-slate-700 border border-slate-300 text-xs font-bold cursor-pointer min-h-[42px]"
        >
          {showPickerView ? 'Tutup' : 'Batal'}
        </button>
        {!showPickerView && (
          <button
            type="button"
            onClick={handleSave}
            className="px-5 py-2.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold cursor-pointer min-h-[42px]"
          >
            Simpan Tile
          </button>
        )}
      </div>
    </div>
  )

  return (
    <FullScreenModal
      isOpen={isOpen}
      onClose={onClose}
      title={modalTitle}
      desktopSize="md"
      footer={footer}
    >
      <div className="p-4 sm:p-5 space-y-4">
        {/* Mode Tabs: always shown when adding new item, or when inspecting an existing item */}
        {!isPickingReplacement && (
          <div className="grid grid-cols-3 gap-1 bg-slate-100 p-1 rounded-lg border border-slate-200">
            <button
              type="button"
              onClick={() => {
                setTileType('product')
                setErrorMsg(null)
                setSearchQuery('')
                if (isEditMode && initialTile?.type !== 'product') {
                  setSelectedTargetId('')
                  setIsPickingReplacement(true)
                } else if (isEditMode && initialTile?.type === 'product') {
                  setSelectedTargetId(initialTile.targetId || '')
                  setIsPickingReplacement(false)
                }
              }}
              className={`py-2 px-2 rounded-md text-xs font-bold transition cursor-pointer ${
                tileType === 'product' ? 'bg-slate-900 text-white' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Produk
            </button>
            <button
              type="button"
              onClick={() => {
                setTileType('category')
                setErrorMsg(null)
                setSearchQuery('')
                if (isEditMode && initialTile?.type !== 'category') {
                  setSelectedTargetId('')
                  setIsPickingReplacement(true)
                } else if (isEditMode && initialTile?.type === 'category') {
                  setSelectedTargetId(initialTile.targetId || '')
                  setIsPickingReplacement(false)
                }
              }}
              className={`py-2 px-2 rounded-md text-xs font-bold transition cursor-pointer ${
                tileType === 'category' ? 'bg-slate-900 text-white' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Kategori
            </button>
            <button
              type="button"
              onClick={() => {
                setTileType('custom_item')
                setIsPickingReplacement(false)
                setErrorMsg(null)
              }}
              className={`py-2 px-2 rounded-md text-xs font-bold transition cursor-pointer ${
                tileType === 'custom_item' ? 'bg-slate-900 text-white' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              Custom Item
            </button>
          </div>
        )}

        {/* VIEW 1: Instant-Add / Replacement Catalog Picker */}
        {showPickerView && (
          <div className="space-y-3">
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={tileType === 'product' ? 'Cari nama produk atau SKU...' : 'Cari nama kategori...'}
              autoFocus
              className="w-full px-3.5 py-2.5 rounded-lg border border-slate-300 bg-white text-base sm:text-xs font-medium text-slate-900 focus:border-slate-900 focus:ring-1 focus:ring-slate-900 outline-none"
            />

            <p className="text-[11px] text-slate-500">
              {tileType === 'product'
                ? 'Ketuk produk untuk langsung memasang dan menutup.'
                : 'Ketuk kategori untuk langsung memasang dan menutup.'}
            </p>

            <div className="border border-slate-200 rounded-xl divide-y divide-slate-100 bg-white overflow-hidden">
              {tileType === 'product' ? (
                visibleProducts.length === 0 ? (
                  <div className="py-8 text-center text-xs text-slate-400">Tidak ada produk cocok</div>
                ) : (
                  visibleProducts.map((p) => {
                    const isCurrent = isEditMode && initialTile?.type === 'product' && initialTile.targetId === p.id
                    const price = resolvePosItemPrice(p, salesType, Number(p.price || 0))
                    return (
                      <button
                        key={p.id}
                        type="button"
                        onClick={() => handleInstantSelectProduct(p)}
                        className={`w-full px-3.5 py-3 flex items-center justify-between gap-3 text-left transition cursor-pointer ${
                          isCurrent ? 'bg-slate-100 text-slate-950' : 'hover:bg-slate-50 text-slate-800'
                        }`}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2 min-w-0">
                            <span className="text-xs font-bold truncate">{p.name}</span>
                            {isCurrent && (
                              <span className="text-[9px] font-bold px-1.5 py-0.5 rounded bg-slate-900 text-white shrink-0">
                                Saat ini
                              </span>
                            )}
                          </div>
                          <div className="text-[11px] text-slate-500 truncate mt-0.5">
                            {p.sku || 'Tanpa SKU'}
                            {Array.isArray(p.product_variants) && p.product_variants.length > 0
                              ? ` • ${p.product_variants.length} varian`
                              : ''}
                          </div>
                        </div>
                        <div className="text-xs font-bold tabular-nums shrink-0">
                          Rp {price.toLocaleString('id-ID')}
                        </div>
                      </button>
                    )
                  })
                )
              ) : visibleCategories.length === 0 ? (
                <div className="py-8 text-center text-xs text-slate-400">Tidak ada kategori cocok</div>
              ) : (
                visibleCategories.map((c) => {
                  const isCurrent = isEditMode && initialTile?.type === 'category' && initialTile.targetId === c.id
                  return (
                    <button
                      key={c.id}
                      type="button"
                      onClick={() => handleInstantSelectCategory(c)}
                      className={`w-full px-3.5 py-3 flex items-center justify-between gap-3 text-left transition cursor-pointer ${
                        isCurrent ? 'bg-slate-100 text-slate-950' : 'hover:bg-slate-50 text-slate-800'
                      }`}
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="text-xs font-bold truncate">{c.name}</span>
                        {isCurrent && (
                          <span className="text-[9px] font-bold px-1.5 py-0.5 rounded bg-slate-900 text-white shrink-0">
                            Saat ini
                          </span>
                        )}
                      </div>
                      <span className="text-[10px] font-semibold text-slate-400 shrink-0">Folder</span>
                    </button>
                  )
                })
              )}
            </div>

            {tileType === 'product' && filteredProducts.length > MAX_VISIBLE_ITEMS && (
              <p className="text-[11px] text-slate-500">
                Menampilkan {MAX_VISIBLE_ITEMS} dari {filteredProducts.length} produk — ketik nama atau SKU untuk memfilter.
              </p>
            )}
            {tileType === 'category' && filteredCategories.length > MAX_VISIBLE_ITEMS && (
              <p className="text-[11px] text-slate-500">
                Menampilkan {MAX_VISIBLE_ITEMS} dari {filteredCategories.length} kategori.
              </p>
            )}
          </div>
        )}

        {/* VIEW 2: Tile Inspector (Edit existing tile appearance OR create/edit Custom Item) */}
        {!showPickerView && (
          <div className="space-y-4">
            {/* Active Tile Preview & Replace Button (for existing Product / Category tiles) */}
            {(tileType === 'product' || tileType === 'category') && (
              <div className="flex items-center gap-3 p-3 rounded-xl bg-slate-50 border border-slate-200">
                <div
                  className={`w-28 min-h-[72px] rounded-xl border border-black/10 p-2.5 flex flex-col justify-between shrink-0 shadow-2xs ${previewToken.bg} ${previewToken.text}`}
                >
                  <span className="text-[11px] font-semibold leading-tight break-words line-clamp-2">
                    {previewTitle}
                  </span>
                  <span className={`text-[10px] font-medium tabular-nums ${previewToken.subText}`}>
                    {previewSubtitle}
                  </span>
                </div>
                <div className="flex-1 min-w-0 space-y-2">
                  <div className="min-w-0">
                    <div className="text-xs font-bold text-slate-900 truncate">
                      {tileType === 'product'
                        ? selectedProductObj?.name || 'Produk tidak ditemukan'
                        : selectedCategoryObj?.name || 'Kategori tidak ditemukan'}
                    </div>
                    <div className="text-[11px] text-slate-500 truncate">
                      {tileType === 'product'
                        ? selectedProductObj
                          ? previewSubtitle
                          : 'Produk ini sudah tidak ada di katalog'
                        : 'Menampilkan isi folder kategori'}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setSearchQuery('')
                      setErrorMsg(null)
                      setIsPickingReplacement(true)
                    }}
                    className="px-3 py-1.5 rounded-lg bg-white hover:bg-slate-100 border border-slate-300 text-slate-800 text-xs font-bold cursor-pointer transition"
                  >
                    {tileType === 'product' ? 'Ganti Produk' : 'Ganti Kategori'}
                  </button>
                </div>
              </div>
            )}

            {/* Custom Item Fields */}
            {tileType === 'custom_item' && (
              <div className="space-y-3">
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">Nama Tombol Custom</label>
                  <input
                    type="text"
                    maxLength={48}
                    value={shortLabel}
                    onChange={(e) => setShortLabel(e.target.value)}
                    placeholder="Contoh: Biaya Bungkus, Extra Es, Ongkir"
                    className="w-full px-3 py-2.5 rounded-lg border border-slate-300 bg-white text-base sm:text-xs font-medium text-slate-900 focus:border-slate-900 outline-none"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">Nominal Harga (Rp)</label>
                  <input
                    type="text"
                    inputMode="numeric"
                    value={customPrice}
                    onChange={(e) => setCustomPrice(e.target.value.replace(/[^\d]/g, ''))}
                    placeholder="Contoh: 2000"
                    className="w-full px-3 py-2.5 rounded-lg border border-slate-300 bg-white text-base sm:text-xs font-bold tabular-nums text-slate-900 focus:border-slate-900 outline-none"
                  />
                  {customPrice !== '' && (
                    <p className="text-[11px] text-slate-500 mt-1">
                      Tampilan: Rp {Number(customPrice || 0).toLocaleString('id-ID')} (non-stok, otomatis HPP Rp 0)
                    </p>
                  )}
                </div>
              </div>
            )}

            {/* Short label for product / category */}
            {tileType !== 'custom_item' && (
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">
                  Label Pendek di Tile <span className="font-normal text-slate-400">(opsional)</span>
                </label>
                <input
                  type="text"
                  maxLength={48}
                  value={shortLabel}
                  onChange={(e) => setShortLabel(e.target.value)}
                  placeholder="Kosongkan untuk memakai nama asli"
                  className="w-full px-3 py-2 rounded-lg border border-slate-300 bg-white text-base sm:text-xs font-medium text-slate-900 focus:border-slate-900 outline-none"
                />
              </div>
            )}

            {/* Solid Color Picker */}
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-2">Warna Tile</label>
              <div className="grid grid-cols-4 sm:grid-cols-8 gap-2">
                {QUICKBOARD_COLORS.map((c) => {
                  const selected = selectedColor === c.id
                  return (
                    <button
                      key={c.id}
                      type="button"
                      onClick={() => setSelectedColor(c.id)}
                      className={`h-10 rounded-lg ${c.swatch} border-2 transition cursor-pointer flex items-center justify-center ${
                        selected ? 'border-slate-950 ring-2 ring-blue-500 scale-105' : 'border-transparent hover:opacity-90'
                      }`}
                      title={c.label}
                      aria-label={`Warna ${c.label}`}
                    >
                      {selected && (
                        <span className={`text-xs font-black ${c.id === 'amber' ? 'text-slate-950' : 'text-white'}`}>✓</span>
                      )}
                    </button>
                  )
                })}
              </div>
            </div>

            {/* Tile Size Picker (1x1, 2x1, 1x2) */}
            <div>
              <label className="block text-xs font-bold text-slate-700 mb-2">Ukuran Tile</label>
              <div className="grid grid-cols-3 gap-2">
                {[
                  { id: '1x1', label: '1×1 Standar', c: 1 as const, r: 1 as const },
                  { id: '2x1', label: '2×1 Lebar', c: 2 as const, r: 1 as const },
                  { id: '1x2', label: '1×2 Tinggi', c: 1 as const, r: 2 as const }
                ].map((opt) => {
                  const active = colSpan === opt.c && rowSpan === opt.r
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => {
                        setColSpan(opt.c)
                        setRowSpan(opt.r)
                      }}
                      className={`py-2 px-3 rounded-lg border text-xs font-bold transition cursor-pointer ${
                        active
                          ? 'bg-slate-900 text-white border-slate-900'
                          : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-50'
                      }`}
                    >
                      {opt.label}
                    </button>
                  )
                })}
              </div>
            </div>
          </div>
        )}

        {errorMsg && (
          <div className="px-3 py-2 rounded-lg bg-rose-50 border border-rose-200 text-rose-700 text-xs font-semibold">
            {errorMsg}
          </div>
        )}
      </div>
    </FullScreenModal>
  )
}
