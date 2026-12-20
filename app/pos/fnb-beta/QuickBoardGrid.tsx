"use client"

import { useState, useMemo, useRef } from 'react'
import {
  QuickBoardConfig,
  QuickBoardPage,
  QuickBoardTile,
  MAX_QUICKBOARD_PAGES,
  MIN_GRID_COLS,
  MAX_GRID_COLS,
  MIN_GRID_ROWS,
  MAX_GRID_ROWS,
  DEFAULT_QUICKBOARD_COLS,
  DEFAULT_QUICKBOARD_ROWS,
  createQuickBoardPageId,
  getQuickBoardColorToken
} from '@/lib/pos/quickBoardStore'
import { PosSalesType, resolvePosItemPrice } from '@/lib/posCatalogStore'
import { useModalBackHandler } from '@/hooks/useModalBackHandler'
import QuickBoardTileModal from './QuickBoardTileModal'

interface QuickBoardGridProps {
  config: QuickBoardConfig
  onUpdateConfig: (nextConfig: QuickBoardConfig, persist?: boolean) => void
  products: any[]
  categories: any[]
  salesType: PosSalesType
  saving: boolean
  saveError: string | null
  onTapProduct: (product: any) => void
  onTapCategory: (categoryId: string) => void
  onTapCustomItem: (label: string, price: number, tileId: string) => void
  isEditMode?: boolean
  onToggleEditMode?: (next?: boolean) => void
  hidePagesBar?: boolean
  cartQtyByProductId?: Map<string, number>
}

export default function QuickBoardGrid({
  config,
  onUpdateConfig,
  products,
  categories,
  salesType,
  saving,
  saveError,
  onTapProduct,
  onTapCategory,
  onTapCustomItem,
  isEditMode: controlledEditMode,
  onToggleEditMode,
  hidePagesBar = false,
  cartQtyByProductId
}: QuickBoardGridProps) {
  const [internalEditMode, setInternalEditMode] = useState(false)
  const isEditMode = controlledEditMode !== undefined ? controlledEditMode : internalEditMode
  const setEditMode = (next: boolean) => {
    if (onToggleEditMode) {
      onToggleEditMode(next)
    } else {
      setInternalEditMode(next)
    }
    if (!next) setSelectedSwapSlot(null)
  }
  const [editingSlotIndex, setEditingSlotIndex] = useState<number | null>(null)
  const [selectedSwapSlot, setSelectedSwapSlot] = useState<number | null>(null)
  const dragSlotRef = useRef<number | null>(null)

  // Page add/rename/delete in-app dialogs (zero window.prompt / window.confirm)
  const [isPageDialogOpen, setIsPageDialogOpen] = useState(false)
  const [pageDialogMode, setPageDialogMode] = useState<'add' | 'rename'>('add')
  const [pageNameInput, setPageNameInput] = useState('')
  const [isDeletePageConfirmOpen, setIsDeletePageConfirmOpen] = useState(false)

  useModalBackHandler(isPageDialogOpen, () => setIsPageDialogOpen(false))
  useModalBackHandler(isDeletePageConfirmOpen, () => setIsDeletePageConfirmOpen(false))

  const productMap = useMemo(() => {
    const map = new Map<string, any>()
    for (const p of products || []) {
      if (p?.id) map.set(p.id, p)
    }
    return map
  }, [products])

  const categoryCounts = useMemo(() => {
    const map = new Map<string, number>()
    for (const p of products || []) {
      if (p?.category_id) {
        map.set(p.category_id, (map.get(p.category_id) || 0) + 1)
      }
    }
    return map
  }, [products])

  const categoryMap = useMemo(() => {
    const map = new Map<string, any>()
    for (const c of categories || []) {
      if (c?.id) map.set(c.id, c)
    }
    return map
  }, [categories])

  const activePage: QuickBoardPage = useMemo(() => {
    const found = config.pages.find((p) => p.id === config.activePageId)
    return found || config.pages[0]
  }, [config])

  const tileBySlot = useMemo(() => {
    const map = new Map<number, QuickBoardTile>()
    for (const t of activePage.tiles || []) {
      map.set(t.slotIndex, t)
    }
    return map
  }, [activePage])

  const totalSlots = activePage.columns * activePage.rows
  const slots = useMemo(() => Array.from({ length: totalSlots }, (_, i) => i), [totalSlots])

  const updateActivePage = (updater: (page: QuickBoardPage) => QuickBoardPage, persist = true) => {
    const nextPages = config.pages.map((p) => (p.id === activePage.id ? updater(p) : p))
    onUpdateConfig({ ...config, pages: nextPages, activePageId: activePage.id }, persist)
  }

  const swapSlots = (fromSlot: number, toSlot: number) => {
    if (fromSlot === toSlot || fromSlot < 0 || toSlot < 0 || fromSlot >= totalSlots || toSlot >= totalSlots) return
    updateActivePage((page) => {
      const fromTile = page.tiles.find((t) => t.slotIndex === fromSlot)
      const toTile = page.tiles.find((t) => t.slotIndex === toSlot)
      const rest = page.tiles.filter((t) => t.slotIndex !== fromSlot && t.slotIndex !== toSlot)
      if (fromTile) rest.push({ ...fromTile, slotIndex: toSlot })
      if (toTile) rest.push({ ...toTile, slotIndex: fromSlot })
      return { ...page, tiles: rest.sort((a, b) => a.slotIndex - b.slotIndex) }
    })
  }

  const handleSaveTile = (tile: QuickBoardTile) => {
    updateActivePage((page) => {
      const rest = page.tiles.filter((t) => t.slotIndex !== tile.slotIndex)
      rest.push(tile)
      return { ...page, tiles: rest.sort((a, b) => a.slotIndex - b.slotIndex) }
    })
    setSelectedSwapSlot(null)
  }

  const handleRemoveTile = (slotIdx: number) => {
    updateActivePage((page) => ({
      ...page,
      tiles: page.tiles.filter((t) => t.slotIndex !== slotIdx)
    }))
    setSelectedSwapSlot(null)
  }

  const handleSwitchPage = (pageId: string) => {
    setSelectedSwapSlot(null)
    onUpdateConfig({ ...config, activePageId: pageId }, false)
  }

  const handleOpenAddPage = () => {
    if (config.pages.length >= MAX_QUICKBOARD_PAGES) return
    setPageDialogMode('add')
    setPageNameInput('')
    setIsPageDialogOpen(true)
  }

  const handleOpenRenamePage = () => {
    setPageDialogMode('rename')
    setPageNameInput(activePage.name)
    setIsPageDialogOpen(true)
  }

  const handleSubmitPageDialog = () => {
    const clean = pageNameInput.trim()
    if (!clean) return
    if (pageDialogMode === 'add') {
      const newPage: QuickBoardPage = {
        id: createQuickBoardPageId(),
        name: clean.slice(0, 32),
        columns: activePage.columns || DEFAULT_QUICKBOARD_COLS,
        rows: activePage.rows || DEFAULT_QUICKBOARD_ROWS,
        tiles: []
      }
      onUpdateConfig(
        {
          ...config,
          activePageId: newPage.id,
          pages: [...config.pages, newPage]
        },
        true
      )
    } else {
      updateActivePage((p) => ({ ...p, name: clean.slice(0, 32) }), true)
    }
    setIsPageDialogOpen(false)
  }

  const handleConfirmDeletePage = () => {
    if (config.pages.length <= 1) {
      setIsDeletePageConfirmOpen(false)
      return
    }
    const nextPages = config.pages.filter((p) => p.id !== activePage.id)
    onUpdateConfig(
      {
        ...config,
        activePageId: nextPages[0].id,
        pages: nextPages
      },
      true
    )
    setSelectedSwapSlot(null)
    setIsDeletePageConfirmOpen(false)
  }

  const handleSlotClick = (slotIdx: number, tile?: QuickBoardTile) => {
    if (isEditMode) {
      if (selectedSwapSlot !== null) {
        if (selectedSwapSlot === slotIdx) {
          // Second tap on same slot -> open editor
          setSelectedSwapSlot(null)
          setEditingSlotIndex(slotIdx)
          return
        }
        // Swap / move
        swapSlots(selectedSwapSlot, slotIdx)
        setSelectedSwapSlot(null)
        return
      }
      setEditingSlotIndex(slotIdx)
      return
    }

    // Cashier transaction mode
    if (!tile) return
    if (tile.type === 'product') {
      const prod = productMap.get(tile.targetId)
      if (!prod) return
      const isOutOfStock = prod.stock_type === 'unavailable' || (prod.stock_type === 'tracked' && Number(prod.stock_quantity || 0) <= 0)
      if (isOutOfStock) return
      onTapProduct(prod)
      return
    }
    if (tile.type === 'category') {
      onTapCategory(tile.targetId)
      return
    }
    if (tile.type === 'custom_item') {
      onTapCustomItem(tile.shortLabel || 'Item Custom', Number(tile.customPrice || 0), tile.targetId)
    }
  }

  // Responsive grid template: mobile defaults to 3 columns; tablet/desktop uses configured columns
  const desktopColsClass =
    activePage.columns === 3
      ? 'sm:grid-cols-3'
      : activePage.columns === 4
      ? 'sm:grid-cols-4'
      : activePage.columns === 6
      ? 'sm:grid-cols-6'
      : 'sm:grid-cols-5'

  return (
    <div className="flex flex-col h-full min-h-0">
      {/* Pages Bar & Edit Toggle (hidden when unified into parent navigation bar) */}
      {!hidePagesBar && (
      <div className="px-3 sm:px-4 py-2 bg-white border-b border-slate-200 flex items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-1.5 overflow-x-auto min-w-0 py-0.5 [scrollbar-width:none] [-ms-overflow-style:none] [&::-webkit-scrollbar]:hidden">
          {config.pages.map((page) => {
            const active = page.id === activePage.id
            return (
              <button
                key={page.id}
                type="button"
                onClick={() => handleSwitchPage(page.id)}
                className={`px-3 py-1.5 rounded-lg text-xs font-bold whitespace-nowrap transition cursor-pointer shrink-0 border ${
                  active
                    ? 'bg-slate-900 text-white border-slate-900'
                    : 'bg-slate-100 text-slate-700 border-slate-200 hover:bg-slate-200'
                }`}
              >
                {page.name}
              </button>
            )
          })}

          {isEditMode && config.pages.length < MAX_QUICKBOARD_PAGES && (
            <button
              type="button"
              onClick={handleOpenAddPage}
              className="px-2.5 py-1.5 rounded-lg text-xs font-bold whitespace-nowrap bg-blue-50 text-blue-700 border border-blue-200 hover:bg-blue-100 cursor-pointer shrink-0"
            >
              + Halaman
            </button>
          )}
        </div>

        <div className="flex items-center gap-2 shrink-0">
          {saving && <span className="text-[11px] font-semibold text-slate-400 hidden sm:inline">Menyimpan...</span>}
          <button
            type="button"
            onClick={() => setEditMode(!isEditMode)}
            className={`px-3 py-1.5 rounded-lg text-xs font-bold border transition cursor-pointer whitespace-nowrap ${
              isEditMode
                ? 'bg-emerald-600 text-white border-emerald-700 hover:bg-emerald-700'
                : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-100'
            }`}
          >
            {isEditMode ? 'Selesai Edit' : 'Edit Grid'}
          </button>
        </div>
      </div>
      )}

      {/* Edit Mode Toolbar */}
      {isEditMode && (
        <div className="px-3 sm:px-4 py-2 bg-amber-50 border-b border-amber-200 flex flex-wrap items-center justify-between gap-2 text-xs shrink-0">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="font-bold text-amber-950">Mode Edit Aktif</span>
            <span className="text-amber-800 text-[11px]">
              Ketuk slot untuk isi/edit. Drag atau tekan &ldquo;Pindah&rdquo; untuk tukar posisi.
            </span>
          </div>
          <div className="flex items-center gap-1.5 flex-wrap">
            <label className="flex items-center gap-1 text-[11px] font-bold text-slate-700 bg-white border border-amber-300 rounded-md px-2 py-1">
              <span>Kolom</span>
              <select
                value={activePage.columns}
                onChange={(e) => {
                  const cols = Math.max(MIN_GRID_COLS, Math.min(MAX_GRID_COLS, Number(e.target.value)))
                  updateActivePage((p) => ({
                    ...p,
                    columns: cols,
                    tiles: p.tiles.filter((t) => t.slotIndex < cols * p.rows)
                  }))
                }}
                className="font-bold text-slate-900 bg-transparent outline-none cursor-pointer"
              >
                {[3, 4, 5, 6].map((n) => (
                  <option key={n} value={n}>{n}</option>
                ))}
              </select>
            </label>
            <label className="flex items-center gap-1 text-[11px] font-bold text-slate-700 bg-white border border-amber-300 rounded-md px-2 py-1">
              <span>Baris</span>
              <select
                value={activePage.rows}
                onChange={(e) => {
                  const rows = Math.max(MIN_GRID_ROWS, Math.min(MAX_GRID_ROWS, Number(e.target.value)))
                  updateActivePage((p) => ({
                    ...p,
                    rows,
                    tiles: p.tiles.filter((t) => t.slotIndex < p.columns * rows)
                  }))
                }}
                className="font-bold text-slate-900 bg-transparent outline-none cursor-pointer"
              >
                {[2, 3, 4, 5, 6, 7, 8].map((n) => (
                  <option key={n} value={n}>{n}</option>
                ))}
              </select>
            </label>
            {hidePagesBar && config.pages.length < MAX_QUICKBOARD_PAGES && (
              <button
                type="button"
                onClick={handleOpenAddPage}
                className="px-2.5 py-1 rounded-md bg-blue-50 border border-blue-200 text-blue-700 hover:bg-blue-100 font-bold text-[11px] cursor-pointer"
              >
                + Halaman
              </button>
            )}
            <button
              type="button"
              onClick={handleOpenRenamePage}
              className="px-2.5 py-1 rounded-md bg-white border border-amber-300 text-slate-700 hover:bg-slate-50 font-bold text-[11px] cursor-pointer"
            >
              Ganti Nama
            </button>
            {config.pages.length > 1 && (
              <button
                type="button"
                onClick={() => setIsDeletePageConfirmOpen(true)}
                className="px-2.5 py-1 rounded-md bg-rose-50 border border-rose-200 text-rose-700 hover:bg-rose-100 font-bold text-[11px] cursor-pointer"
              >
                Hapus Halaman
              </button>
            )}
          </div>
        </div>
      )}

      {saveError && (
        <div className="px-4 py-1.5 bg-rose-50 border-b border-rose-200 text-rose-700 text-[11px] font-semibold shrink-0">
          {saveError}
        </div>
      )}

      {/* Tiles Matrix */}
      <div className="flex-1 overflow-y-auto p-3 sm:p-4 pb-24 md:pb-4 bg-slate-100">
        {!isEditMode && activePage.tiles.length === 0 ? (
          <div className="h-full min-h-[260px] flex flex-col items-center justify-center text-center px-4">
            <div className="w-14 h-14 rounded-lg bg-slate-200 text-slate-600 flex items-center justify-center text-2xl font-black mb-3">
              +
            </div>
            <h3 className="text-sm font-bold text-slate-800">Papan Favorit &ldquo;{activePage.name}&rdquo; Masih Kosong</h3>
            <p className="text-xs text-slate-500 mt-1 max-w-sm">
              Susun tombol produk favorit, kategori, atau item custom 1-tap untuk mempercepat transaksi F&amp;B.
            </p>
            <button
              type="button"
              onClick={() => setEditMode(true)}
              className="mt-4 px-4 py-2.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold cursor-pointer"
            >
              Mulai Susun Grid Favorit
            </button>
          </div>
        ) : (
          <div className={`grid grid-cols-3 ${desktopColsClass} gap-2 sm:gap-2.5 items-stretch`}>
            {slots.map((slotIdx) => {
              const tile = tileBySlot.get(slotIdx)
              const isSwapSelected = selectedSwapSlot === slotIdx

              if (!tile) {
                if (!isEditMode) {
                  return <div key={slotIdx} className="min-h-[96px] sm:min-h-[108px] rounded-lg bg-slate-200/40" aria-hidden="true" />
                }
                return (
                  <button
                    key={slotIdx}
                    type="button"
                    onClick={() => handleSlotClick(slotIdx)}
                    onDragOver={(e) => e.preventDefault()}
                    onDrop={() => {
                      if (dragSlotRef.current !== null) {
                        swapSlots(dragSlotRef.current, slotIdx)
                        dragSlotRef.current = null
                      }
                    }}
                    className={`min-h-[96px] sm:min-h-[108px] rounded-lg border-2 border-dashed flex flex-col items-center justify-center gap-1 transition cursor-pointer ${
                      selectedSwapSlot !== null
                        ? 'border-blue-500 bg-blue-50 text-blue-700'
                        : 'border-slate-300 bg-white hover:border-slate-400 hover:bg-slate-50 text-slate-400'
                    }`}
                  >
                    <span className="text-lg font-bold leading-none">+</span>
                    <span className="text-[10px] font-bold">
                      {selectedSwapSlot !== null ? 'Pindah ke sini' : 'Tambah'}
                    </span>
                  </button>
                )
              }

              const token = getQuickBoardColorToken(tile.color)
              const spanClass = `${tile.colSpan === 2 ? 'sm:col-span-2' : ''} ${tile.rowSpan === 2 ? 'sm:row-span-2' : ''}`
              let title = ''
              let subtitle = ''
              let badge = ''
              let cartQty = 0
              let isMissing = false
              let isOutOfStock = false

              if (tile.type === 'product') {
                const prod = productMap.get(tile.targetId)
                if (!prod) {
                  isMissing = true
                  title = tile.shortLabel || 'Produk terhapus'
                  subtitle = 'Tap saat edit untuk ganti'
                } else {
                  title = tile.shortLabel || prod.name || 'Produk'
                  const price = resolvePosItemPrice(prod, salesType, Number(prod.price || 0))
                  subtitle = `Rp ${price.toLocaleString('id-ID')}`
                  cartQty = cartQtyByProductId?.get(prod.id) || 0
                  isOutOfStock = prod.stock_type === 'unavailable' || (prod.stock_type === 'tracked' && Number(prod.stock_quantity || 0) <= 0)
                  if (isOutOfStock) {
                    badge = 'HABIS'
                  } else if (Array.isArray(prod.product_variants) && prod.product_variants.length > 0) {
                    badge = `${prod.product_variants.length} Var`
                  }
                }
              } else if (tile.type === 'category') {
                const cat = categoryMap.get(tile.targetId)
                if (!cat) {
                  isMissing = true
                  title = tile.shortLabel || 'Kategori terhapus'
                  subtitle = 'Tap saat edit untuk ganti'
                } else {
                  const count = categoryCounts.get(cat.id) || 0
                  title = tile.shortLabel || cat.name || 'Kategori'
                  subtitle = `${count} item`
                  badge = 'KATEGORI'
                }
              } else {
                title = tile.shortLabel || 'Item Custom'
                subtitle = `Rp ${Number(tile.customPrice || 0).toLocaleString('id-ID')}`
                badge = 'CUSTOM'
              }

              return (
                <div
                  key={slotIdx}
                  draggable={isEditMode}
                  onDragStart={() => {
                    dragSlotRef.current = slotIdx
                  }}
                  onDragOver={(e) => {
                    if (isEditMode) e.preventDefault()
                  }}
                  onDrop={() => {
                    if (isEditMode && dragSlotRef.current !== null) {
                      swapSlots(dragSlotRef.current, slotIdx)
                      dragSlotRef.current = null
                    }
                  }}
                  onClick={() => handleSlotClick(slotIdx, tile)}
                  className={`relative min-h-[96px] sm:min-h-[108px] h-full rounded-lg border p-2.5 sm:p-3 flex flex-col justify-between gap-2 select-none transition cursor-pointer active:scale-[0.98] ${spanClass} ${
                    isMissing
                      ? 'bg-slate-200 border-slate-300 text-slate-600'
                      : isOutOfStock
                      ? 'bg-slate-300 border-slate-400 text-slate-600 opacity-75'
                      : `${token.bg} ${token.hoverBg} ${token.border} ${token.text}`
                  } ${isSwapSelected ? 'ring-4 ring-amber-400 border-amber-500' : cartQty > 0 && !isEditMode ? 'ring-2 ring-slate-950' : ''}`}
                >
                  <div className="flex flex-col gap-1 min-w-0">
                    {(badge || (cartQty > 0 && !isEditMode)) && (
                      <div className="flex items-center justify-between gap-1">
                        {badge ? (
                          <span
                            className={`text-[9px] font-black px-1.5 py-0.5 rounded shrink-0 ${
                              isOutOfStock
                                ? 'bg-rose-700 text-white'
                                : token.id === 'amber'
                                ? 'bg-slate-950/15 text-slate-950'
                                : 'bg-white/20 text-white'
                            }`}
                          >
                            {badge}
                          </span>
                        ) : (
                          <span />
                        )}
                        {cartQty > 0 && !isEditMode && (
                          <span className="text-[10px] font-black px-1.5 py-0.5 rounded-full bg-white text-slate-950 border border-slate-900 tabular-nums shrink-0">
                            ×{cartQty}
                          </span>
                        )}
                      </div>
                    )}
                    <span className="text-xs sm:text-[13px] font-bold leading-tight break-words whitespace-normal">
                      {title}
                    </span>
                  </div>

                  <div className="flex items-end justify-between gap-1">
                    <span
                      className={`text-[11px] font-bold tabular-nums ${
                        isMissing || isOutOfStock ? 'text-slate-600' : token.subText
                      }`}
                    >
                      {subtitle}
                    </span>

                    {isEditMode && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation()
                          setSelectedSwapSlot((prev) => (prev === slotIdx ? null : slotIdx))
                        }}
                        className={`px-1.5 py-0.5 rounded text-[10px] font-black shrink-0 cursor-pointer ${
                          isSwapSelected
                            ? 'bg-amber-400 text-slate-950'
                            : 'bg-white/90 text-slate-900 hover:bg-white'
                        }`}
                      >
                        {isSwapSelected ? 'Pilih Tujuan' : 'Pindah'}
                      </button>
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        )}
      </div>

      {/* Add / Edit Tile Modal */}
      <QuickBoardTileModal
        isOpen={editingSlotIndex !== null}
        onClose={() => setEditingSlotIndex(null)}
        slotIndex={editingSlotIndex ?? 0}
        initialTile={editingSlotIndex !== null ? tileBySlot.get(editingSlotIndex) || null : null}
        products={products}
        categories={categories}
        salesType={salesType}
        onSaveTile={handleSaveTile}
        onRemoveTile={handleRemoveTile}
      />

      {/* Add / Rename Page Dialog */}
      {isPageDialogOpen && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 bg-slate-950/60 flex items-center justify-center p-4"
          onClick={() => setIsPageDialogOpen(false)}
        >
          <div
            className="w-full max-w-sm bg-white rounded-xl border border-slate-200 p-4 space-y-3"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-sm font-bold text-slate-900">
              {pageDialogMode === 'add' ? 'Tambah Halaman Favorit' : 'Ganti Nama Halaman'}
            </h3>
            <input
              type="text"
              autoFocus
              maxLength={32}
              value={pageNameInput}
              onChange={(e) => setPageNameInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') handleSubmitPageDialog()
              }}
              placeholder="Contoh: Kopi, Makanan, Paket"
              className="w-full px-3 py-2.5 rounded-lg border border-slate-300 text-base sm:text-xs font-medium text-slate-900 focus:border-blue-600 outline-none"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setIsPageDialogOpen(false)}
                className="px-3.5 py-2 rounded-lg border border-slate-300 text-xs font-bold text-slate-700 hover:bg-slate-50 cursor-pointer"
              >
                Batal
              </button>
              <button
                type="button"
                onClick={handleSubmitPageDialog}
                disabled={!pageNameInput.trim()}
                className="px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white text-xs font-bold cursor-pointer"
              >
                Simpan
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Delete Page Confirm Dialog */}
      {isDeletePageConfirmOpen && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 bg-slate-950/60 flex items-center justify-center p-4"
          onClick={() => setIsDeletePageConfirmOpen(false)}
        >
          <div
            className="w-full max-w-sm bg-white rounded-xl border border-slate-200 p-4 space-y-3"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-sm font-bold text-slate-900">Hapus Halaman &ldquo;{activePage.name}&rdquo;?</h3>
            <p className="text-xs text-slate-600">
              Susunan tombol di halaman ini akan dihapus. Produk asli di katalog tidak akan terhapus.
            </p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setIsDeletePageConfirmOpen(false)}
                className="px-3.5 py-2 rounded-lg border border-slate-300 text-xs font-bold text-slate-700 hover:bg-slate-50 cursor-pointer"
              >
                Batal
              </button>
              <button
                type="button"
                onClick={handleConfirmDeletePage}
                className="px-4 py-2 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold cursor-pointer"
              >
                Hapus
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
