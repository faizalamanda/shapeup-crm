"use client"

import { useState, useEffect, useMemo, useRef } from 'react'
import { FullScreenModal } from '@/components/ui/FullScreenModal'
import {
  QUICKBOARD_COLORS,
  QuickBoardTile,
  QuickBoardTileColor,
  QuickBoardTileType,
  createCustomTileId,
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
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  // One-time transition guard (prevIsOpenRef invariant)
  const prevIsOpenRef = useRef(false)
  useEffect(() => {
    const isTransitionToOpen = isOpen && !prevIsOpenRef.current
    prevIsOpenRef.current = isOpen
    if (!isTransitionToOpen) return

    setSearchQuery('')
    setErrorMsg(null)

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
    if (!isOpen || tileType !== 'product') return []
    const q = searchQuery.trim().toLowerCase()
    const list = Array.isArray(products) ? products : []
    if (!q) return list
    return list.filter((p) => {
      const name = (p?.name || '').toLowerCase()
      const sku = (p?.sku || '').toLowerCase()
      return name.includes(q) || sku.includes(q)
    })
  }, [isOpen, tileType, products, searchQuery])

  const visibleProducts = useMemo(() => filteredProducts.slice(0, MAX_VISIBLE_ITEMS), [filteredProducts])

  const filteredCategories = useMemo(() => {
    if (!isOpen || tileType !== 'category') return []
    const q = searchQuery.trim().toLowerCase()
    const list = Array.isArray(categories) ? categories : []
    if (!q) return list
    return list.filter((c) => (c?.name || '').toLowerCase().includes(q))
  }, [isOpen, tileType, categories, searchQuery])

  const visibleCategories = useMemo(() => filteredCategories.slice(0, MAX_VISIBLE_ITEMS), [filteredCategories])

  const selectedProductObj = useMemo(() => {
    if (tileType !== 'product' || !selectedTargetId) return null
    return (products || []).find((p) => p?.id === selectedTargetId) || null
  }, [tileType, selectedTargetId, products])

  const selectedCategoryObj = useMemo(() => {
    if (tileType !== 'category' || !selectedTargetId) return null
    return (categories || []).find((c) => c?.id === selectedTargetId) || null
  }, [tileType, selectedTargetId, categories])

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
      targetId: initialTile?.type === 'custom_item' && initialTile.targetId ? initialTile.targetId : createCustomTileId(),
      color: selectedColor,
      shortLabel: labelClean,
      customPrice: Math.round(priceNum),
      ...(colSpan === 2 ? { colSpan: 2 } : {}),
      ...(rowSpan === 2 ? { rowSpan: 2 } : {})
    })
    onClose()
  }

  const footer = (
    <div className="flex items-center justify-between gap-2 w-full">
      <div>
        {initialTile && (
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
      </div>
      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={onClose}
          className="px-4 py-2.5 rounded-lg bg-white hover:bg-slate-100 text-slate-700 border border-slate-300 text-xs font-bold cursor-pointer min-h-[42px]"
        >
          Batal
        </button>
        <button
          type="button"
          onClick={handleSave}
          className="px-5 py-2.5 rounded-lg bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold cursor-pointer min-h-[42px]"
        >
          Simpan Tile
        </button>
      </div>
    </div>
  )

  return (
    <FullScreenModal
      isOpen={isOpen}
      onClose={onClose}
      title={initialTile ? `Edit Slot #${slotIndex + 1}` : `Isi Slot #${slotIndex + 1}`}
      desktopSize="md"
      footer={footer}
    >
      <div className="p-4 sm:p-5 space-y-4">
        {/* Tile Type Tabs */}
        <div className="grid grid-cols-3 gap-1 bg-slate-100 p-1 rounded-lg border border-slate-200">
          <button
            type="button"
            onClick={() => {
              setTileType('product')
              setErrorMsg(null)
              if (initialTile?.type !== 'product') setSelectedTargetId('')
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
              if (initialTile?.type !== 'category') setSelectedTargetId('')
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
              setErrorMsg(null)
            }}
            className={`py-2 px-2 rounded-md text-xs font-bold transition cursor-pointer ${
              tileType === 'custom_item' ? 'bg-slate-900 text-white' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Custom Item
          </button>
        </div>

        {/* Product / Category Picker */}
        {(tileType === 'product' || tileType === 'category') && (
          <div className="space-y-2.5">
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder={tileType === 'product' ? 'Cari nama produk atau SKU...' : 'Cari nama kategori...'}
              className="w-full px-3 py-2.5 rounded-lg border border-slate-300 bg-white text-base sm:text-xs font-medium text-slate-900 focus:border-blue-600 focus:ring-1 focus:ring-blue-600 outline-none"
            />

            {tileType === 'product' && selectedProductObj && (
              <div className="px-3 py-2 rounded-lg bg-blue-50 border border-blue-200 flex items-center justify-between gap-2 text-xs">
                <div className="min-w-0">
                  <div className="font-bold text-blue-950 truncate">{selectedProductObj.name}</div>
                  <div className="text-[11px] text-blue-700">
                    Rp {resolvePosItemPrice(selectedProductObj, salesType, Number(selectedProductObj.price || 0)).toLocaleString('id-ID')}
                  </div>
                </div>
                <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-blue-600 text-white shrink-0">Terpilih</span>
              </div>
            )}

            {tileType === 'category' && selectedCategoryObj && (
              <div className="px-3 py-2 rounded-lg bg-blue-50 border border-blue-200 flex items-center justify-between gap-2 text-xs">
                <div className="font-bold text-blue-950 truncate">{selectedCategoryObj.name}</div>
                <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-blue-600 text-white shrink-0">Terpilih</span>
              </div>
            )}

            <div className="border border-slate-200 rounded-lg divide-y divide-slate-100 bg-white">
              {tileType === 'product' ? (
                visibleProducts.length === 0 ? (
                  <div className="py-6 text-center text-xs text-slate-400">Tidak ada produk cocok</div>
                ) : (
                  visibleProducts.map((p) => {
                    const active = selectedTargetId === p.id
                    const price = resolvePosItemPrice(p, salesType, Number(p.price || 0))
                    return (
                      <button
                        key={p.id}
                        type="button"
                        onClick={() => {
                          setSelectedTargetId(p.id)
                          if (!initialTile) {
                            setSelectedColor(pickDeterministicQuickBoardColor(p.category_id || p.name))
                          }
                          setErrorMsg(null)
                        }}
                        className={`w-full px-3 py-2.5 flex items-center justify-between gap-3 text-left transition cursor-pointer ${
                          active ? 'bg-blue-50 text-blue-950' : 'hover:bg-slate-50 text-slate-800'
                        }`}
                      >
                        <div className="min-w-0 flex-1">
                          <div className="text-xs font-bold truncate">{p.name}</div>
                          <div className="text-[11px] text-slate-500 truncate">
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
                <div className="py-6 text-center text-xs text-slate-400">Tidak ada kategori cocok</div>
              ) : (
                visibleCategories.map((c) => {
                  const active = selectedTargetId === c.id
                  return (
                    <button
                      key={c.id}
                      type="button"
                      onClick={() => {
                        setSelectedTargetId(c.id)
                        if (!initialTile) {
                          setSelectedColor(pickDeterministicQuickBoardColor(c.name))
                        }
                        setErrorMsg(null)
                      }}
                      className={`w-full px-3 py-2.5 flex items-center justify-between gap-3 text-left transition cursor-pointer ${
                        active ? 'bg-blue-50 text-blue-950' : 'hover:bg-slate-50 text-slate-800'
                      }`}
                    >
                      <span className="text-xs font-bold truncate">{c.name}</span>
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
                className="w-full px-3 py-2.5 rounded-lg border border-slate-300 bg-white text-base sm:text-xs font-medium text-slate-900 focus:border-blue-600 outline-none"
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
                className="w-full px-3 py-2.5 rounded-lg border border-slate-300 bg-white text-base sm:text-xs font-bold tabular-nums text-slate-900 focus:border-blue-600 outline-none"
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
              className="w-full px-3 py-2 rounded-lg border border-slate-300 bg-white text-base sm:text-xs font-medium text-slate-900 focus:border-blue-600 outline-none"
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

        {errorMsg && (
          <div className="px-3 py-2 rounded-lg bg-rose-50 border border-rose-200 text-rose-700 text-xs font-semibold">
            {errorMsg}
          </div>
        )}
      </div>
    </FullScreenModal>
  )
}
