"use client"

import { useState, useMemo, useRef, useEffect, useCallback } from 'react'
import {
  QuickBoardConfig,
  QuickBoardPage,
  QuickBoardTile,
  MAX_QUICKBOARD_PAGES,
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

const TILE_MIN_HEIGHT = 92
const TILE_GAP = 10
const HEADER_HEIGHT = 50
const BOARD_VERTICAL_PADDING = 28

function getNextAvailableSlotIndex(page: QuickBoardPage): number {
  const used = new Set((page.tiles || []).map((t) => t.slotIndex))
  const maxSlots = Math.max(page.columns * page.rows, (page.tiles?.length || 0) + 1)
  for (let i = 0; i < maxSlots; i++) {
    if (!used.has(i)) return i
  }
  return maxSlots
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
    if (!next) setSelectedSwapTile(null)
  }

  // Tile editing & swap state scoped by (pageId, slotIndex)
  const [editingTarget, setEditingTarget] = useState<{ pageId: string; slotIndex: number } | null>(null)
  const [selectedSwapTile, setSelectedSwapTile] = useState<{ pageId: string; slotIndex: number } | null>(null)
  const dragTileRef = useRef<{ pageId: string; slotIndex: number } | null>(null)
  const dragGroupIdRef = useRef<string | null>(null)

  // Group add / rename / delete in-app dialogs (zero window.prompt / window.confirm)
  const [isPageDialogOpen, setIsPageDialogOpen] = useState(false)
  const [pageDialogMode, setPageDialogMode] = useState<'add' | 'rename'>('add')
  const [targetPageId, setTargetPageId] = useState<string | null>(null)
  const [pageNameInput, setPageNameInput] = useState('')
  const [deletePageTarget, setDeletePageTarget] = useState<QuickBoardPage | null>(null)

  useModalBackHandler(isPageDialogOpen, () => setIsPageDialogOpen(false))
  useModalBackHandler(Boolean(deletePageTarget), () => setDeletePageTarget(null))

  // Viewport height-aware row calculation (ResizeObserver -> dynamic grid-flow-col)
  const boardContainerRef = useRef<HTMLDivElement | null>(null)
  const [rowsThatFit, setRowsThatFit] = useState<number>(5)

  useEffect(() => {
    const el = boardContainerRef.current
    if (!el) return

    const updateRows = (height: number) => {
      const usable = height - BOARD_VERTICAL_PADDING - HEADER_HEIGHT - 16 - (isEditMode ? 48 : 0)
      const computed = Math.floor((usable + TILE_GAP) / (TILE_MIN_HEIGHT + TILE_GAP))
      setRowsThatFit(Math.max(2, Math.min(10, computed)))
    }

    updateRows(el.clientHeight)

    if (typeof ResizeObserver === 'undefined') {
      const onResize = () => updateRows(el.clientHeight)
      window.addEventListener('resize', onResize)
      return () => window.removeEventListener('resize', onResize)
    }

    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        updateRows(entry.contentRect.height)
      }
    })
    observer.observe(el)
    return () => observer.disconnect()
  }, [isEditMode])

  // Desktop horizontal scrolling: vertical mouse wheel -> horizontal scroll + arrow visibility
  const [canScrollLeft, setCanScrollLeft] = useState(false)
  const [canScrollRight, setCanScrollRight] = useState(false)

  const updateScrollButtons = useCallback(() => {
    const el = boardContainerRef.current
    if (!el) return
    setCanScrollLeft(el.scrollLeft > 4)
    setCanScrollRight(el.scrollLeft + el.clientWidth < el.scrollWidth - 4)
  }, [])

  useEffect(() => {
    const el = boardContainerRef.current
    if (!el) return

    updateScrollButtons()

    const onWheel = (e: WheelEvent) => {
      if (el.scrollWidth <= el.clientWidth) return
      if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
        e.preventDefault()
        el.scrollLeft += e.deltaY
        updateScrollButtons()
      }
    }

    const onScroll = () => updateScrollButtons()
    const onResize = () => updateScrollButtons()

    el.addEventListener('wheel', onWheel, { passive: false })
    el.addEventListener('scroll', onScroll, { passive: true })
    window.addEventListener('resize', onResize)
    return () => {
      el.removeEventListener('wheel', onWheel)
      el.removeEventListener('scroll', onScroll)
      window.removeEventListener('resize', onResize)
    }
  }, [updateScrollButtons, config.pages.length, isEditMode])

  const scrollBoardBy = useCallback((direction: 'left' | 'right') => {
    const el = boardContainerRef.current
    if (!el) return
    const delta = Math.max(260, Math.round(el.clientWidth * 0.6))
    el.scrollBy({ left: direction === 'right' ? delta : -delta, behavior: 'smooth' })
  }, [])

  const productMap = useMemo(() => {
    const map = new Map<string, any>()
    for (const p of products || []) {
      if (p?.id) map.set(p.id, p)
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

  const categoryCounts = useMemo(() => {
    const map = new Map<string, number>()
    for (const p of products || []) {
      if (p?.category_id) {
        map.set(p.category_id, (map.get(p.category_id) || 0) + 1)
      }
    }
    return map
  }, [products])

  const updatePageById = (pageId: string, updater: (page: QuickBoardPage) => QuickBoardPage) => {
    const nextPages = config.pages.map((p) => (p.id === pageId ? updater(p) : p))
    onUpdateConfig({ ...config, pages: nextPages }, true)
  }

  // Reorder group columns (left/right arrows or drag-and-drop)
  const moveGroup = (fromPageId: string, toIndex: number) => {
    const fromIndex = config.pages.findIndex((p) => p.id === fromPageId)
    if (fromIndex < 0 || toIndex < 0 || toIndex >= config.pages.length || fromIndex === toIndex) return
    const nextPages = [...config.pages]
    const [moved] = nextPages.splice(fromIndex, 1)
    nextPages.splice(toIndex, 0, moved)
    onUpdateConfig({ ...config, pages: nextPages }, true)
  }

  // Swap or move tiles inside the same group OR across different groups
  const moveOrSwapTile = (
    from: { pageId: string; slotIndex: number },
    to: { pageId: string; slotIndex: number }
  ) => {
    if (from.pageId === to.pageId && from.slotIndex === to.slotIndex) return
    if (from.pageId === to.pageId) {
      updatePageById(from.pageId, (page) => {
        const fromTile = page.tiles.find((t) => t.slotIndex === from.slotIndex)
        const toTile = page.tiles.find((t) => t.slotIndex === to.slotIndex)
        const rest = page.tiles.filter(
          (t) => t.slotIndex !== from.slotIndex && t.slotIndex !== to.slotIndex
        )
        if (fromTile) rest.push({ ...fromTile, slotIndex: to.slotIndex })
        if (toTile) rest.push({ ...toTile, slotIndex: from.slotIndex })
        return { ...page, tiles: rest.sort((a, b) => a.slotIndex - b.slotIndex) }
      })
      return
    }

    // Cross-group move/swap
    const fromPage = config.pages.find((p) => p.id === from.pageId)
    const toPage = config.pages.find((p) => p.id === to.pageId)
    if (!fromPage || !toPage) return
    const fromTile = fromPage.tiles.find((t) => t.slotIndex === from.slotIndex)
    const toTile = toPage.tiles.find((t) => t.slotIndex === to.slotIndex)
    if (!fromTile) return

    const nextPages = config.pages.map((p) => {
      if (p.id === from.pageId) {
        const rest = p.tiles.filter((t) => t.slotIndex !== from.slotIndex)
        if (toTile) rest.push({ ...toTile, slotIndex: from.slotIndex })
        return { ...p, tiles: rest.sort((a, b) => a.slotIndex - b.slotIndex) }
      }
      if (p.id === to.pageId) {
        const rest = p.tiles.filter((t) => t.slotIndex !== to.slotIndex)
        rest.push({ ...fromTile, slotIndex: to.slotIndex })
        return { ...p, tiles: rest.sort((a, b) => a.slotIndex - b.slotIndex) }
      }
      return p
    })
    onUpdateConfig({ ...config, pages: nextPages }, true)
  }

  const handleSaveTile = (tile: QuickBoardTile) => {
    if (!editingTarget) return
    updatePageById(editingTarget.pageId, (page) => {
      const rest = page.tiles.filter((t) => t.slotIndex !== tile.slotIndex)
      rest.push(tile)
      // Expand virtual capacity safely if a new item was appended beyond default cols*rows
      const requiredSlots = Math.max(page.columns * page.rows, tile.slotIndex + 1)
      const nextRows = Math.max(page.rows, Math.ceil(requiredSlots / Math.max(1, page.columns)))
      return {
        ...page,
        rows: Math.min(8, nextRows),
        tiles: rest.sort((a, b) => a.slotIndex - b.slotIndex)
      }
    })
    setSelectedSwapTile(null)
  }

  const handleRemoveTile = (slotIdx: number) => {
    if (!editingTarget) return
    updatePageById(editingTarget.pageId, (page) => ({
      ...page,
      tiles: page.tiles.filter((t) => t.slotIndex !== slotIdx)
    }))
    setSelectedSwapTile(null)
  }

  const handleOpenAddGroup = () => {
    if (config.pages.length >= MAX_QUICKBOARD_PAGES) return
    setPageDialogMode('add')
    setTargetPageId(null)
    setPageNameInput('')
    setIsPageDialogOpen(true)
  }

  const handleOpenRenameGroup = (page: QuickBoardPage) => {
    setPageDialogMode('rename')
    setTargetPageId(page.id)
    setPageNameInput(page.name)
    setIsPageDialogOpen(true)
  }

  const handleSubmitPageDialog = () => {
    const clean = pageNameInput.trim()
    if (!clean) return
    if (pageDialogMode === 'add') {
      const newPage: QuickBoardPage = {
        id: createQuickBoardPageId(),
        name: clean.slice(0, 32),
        columns: DEFAULT_QUICKBOARD_COLS,
        rows: DEFAULT_QUICKBOARD_ROWS,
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
    } else if (targetPageId) {
      updatePageById(targetPageId, (p) => ({ ...p, name: clean.slice(0, 32) }))
    }
    setIsPageDialogOpen(false)
  }

  const handleConfirmDeletePage = () => {
    if (!deletePageTarget || config.pages.length <= 1) {
      setDeletePageTarget(null)
      return
    }
    const nextPages = config.pages.filter((p) => p.id !== deletePageTarget.id)
    onUpdateConfig(
      {
        ...config,
        activePageId: nextPages[0].id,
        pages: nextPages
      },
      true
    )
    setSelectedSwapTile(null)
    setDeletePageTarget(null)
  }

  const handleTileClick = (pageId: string, tile: QuickBoardTile) => {
    if (isEditMode) {
      if (selectedSwapTile) {
        if (selectedSwapTile.pageId === pageId && selectedSwapTile.slotIndex === tile.slotIndex) {
          setSelectedSwapTile(null)
          setEditingTarget({ pageId, slotIndex: tile.slotIndex })
          return
        }
        moveOrSwapTile(selectedSwapTile, { pageId, slotIndex: tile.slotIndex })
        setSelectedSwapTile(null)
        return
      }
      setEditingTarget({ pageId, slotIndex: tile.slotIndex })
      return
    }

    if (tile.type === 'product') {
      const prod = productMap.get(tile.targetId)
      if (!prod) return
      const isOutOfStock =
        prod.stock_type === 'unavailable' ||
        (prod.stock_type === 'tracked' && Number(prod.stock_quantity || 0) <= 0)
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

  const editingTile = useMemo(() => {
    if (!editingTarget) return null
    const page = config.pages.find((p) => p.id === editingTarget.pageId)
    return page?.tiles.find((t) => t.slotIndex === editingTarget.slotIndex) || null
  }, [editingTarget, config.pages])

  const totalTilesAllGroups = useMemo(
    () => config.pages.reduce((sum, p) => sum + (p.tiles?.length || 0), 0),
    [config.pages]
  )

  return (
    <div className="flex flex-col h-full min-h-0">
      {/* Contextual Edit Mode Helper Bar */}
      {isEditMode && (
        <div className="px-3 sm:px-4 py-1.5 bg-amber-50 border-b border-amber-200 flex flex-wrap items-center justify-between gap-2 text-xs shrink-0">
          <div className="flex items-center gap-2 min-w-0">
            <span className="font-bold text-amber-950 shrink-0">Mode Edit</span>
            <span className="text-amber-800 text-[11px] truncate">
              Geser grup dengan ← → atau drag judul. Ketuk item untuk ubah warna/ukuran, atau tekan &ldquo;Pindah&rdquo; untuk tukar.
            </span>
          </div>
          {saving && <span className="text-[11px] font-semibold text-amber-800 shrink-0">Menyimpan...</span>}
        </div>
      )}

      {saveError && (
        <div className="px-4 py-1.5 bg-rose-50 border-b border-rose-200 text-rose-700 text-[11px] font-semibold shrink-0">
          {saveError}
        </div>
      )}

      {/* Horizontal Scrollable Grouped Columns Board (Height-Aware + Desktop Mouse Wheel) */}
      <div className="relative flex-1 min-h-0 flex flex-col">
        {canScrollLeft && (
          <button
            type="button"
            onClick={() => scrollBoardBy('left')}
            aria-label="Geser papan ke kiri"
            title="Geser ke kiri"
            className="hidden md:flex absolute left-2 top-1/2 -translate-y-1/2 z-20 w-9 h-9 rounded-full bg-white border border-slate-200 shadow-sm hover:bg-slate-50 text-slate-700 items-center justify-center cursor-pointer transition"
          >
            <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.4}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M15 19l-7-7 7-7" />
            </svg>
          </button>
        )}
        {canScrollRight && (
          <button
            type="button"
            onClick={() => scrollBoardBy('right')}
            aria-label="Geser papan ke kanan"
            title="Geser ke kanan"
            className="hidden md:flex absolute right-2 top-1/2 -translate-y-1/2 z-20 w-9 h-9 rounded-full bg-white border border-slate-200 shadow-sm hover:bg-slate-50 text-slate-700 items-center justify-center cursor-pointer transition"
          >
            <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.4}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
            </svg>
          </button>
        )}
        <div
          ref={boardContainerRef}
          className="flex-1 min-h-0 overflow-x-auto overflow-y-hidden px-4 py-3 pb-24 md:pb-4 bg-slate-50"
        >
        {!isEditMode && totalTilesAllGroups === 0 ? (
          <div className="h-full min-h-[260px] flex flex-col items-center justify-center text-center px-4">
            <div className="w-12 h-12 rounded-xl bg-white border border-slate-200 text-slate-500 flex items-center justify-center mb-3 shadow-2xs">
              <svg className="w-6 h-6" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M12 4v16m8-8H4" />
              </svg>
            </div>
            <h3 className="text-sm font-bold text-slate-900">Papan Menu Grup Masih Kosong</h3>
            <p className="text-xs text-slate-500 mt-1 max-w-sm">
              Buat grup menu berdampingan (mis. Favorit, Kopi, Makanan) agar kasir bisa transaksi 1-tap tanpa pindah tab.
            </p>
            <button
              type="button"
              onClick={() => setEditMode(true)}
              className="mt-4 px-4 py-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold cursor-pointer"
            >
              Mulai Susun Menu Grup
            </button>
          </div>
        ) : (
          <div className="flex items-start gap-5 h-full min-w-max">
            {config.pages.map((page, pageIdx) => {
              const sortedTiles = [...(page.tiles || [])].sort((a, b) => a.slotIndex - b.slotIndex)
              if (!isEditMode && sortedTiles.length === 0) return null

              const tileCount = sortedTiles.length
              const isFirst = pageIdx === 0
              const isLast = pageIdx === config.pages.length - 1

              return (
                <section
                  key={page.id}
                  draggable={isEditMode}
                  onDragStart={(e) => {
                    if (!isEditMode || dragTileRef.current) return
                    dragGroupIdRef.current = page.id
                    e.dataTransfer.effectAllowed = 'move'
                  }}
                  onDragOver={(e) => {
                    if (isEditMode) e.preventDefault()
                  }}
                  onDrop={() => {
                    if (isEditMode && dragGroupIdRef.current && dragGroupIdRef.current !== page.id) {
                      moveGroup(dragGroupIdRef.current, pageIdx)
                      dragGroupIdRef.current = null
                    }
                  }}
                  onDragEnd={() => {
                    dragGroupIdRef.current = null
                  }}
                  className="flex flex-col h-full min-h-0 shrink-0"
                >
                  {/* Group Header (Clean Editorial Minimalist Style) */}
                  <div
                    className={`h-[38px] pb-2 mb-3 border-b-2 border-slate-200 flex items-center justify-between gap-2 shrink-0 ${
                      isEditMode ? 'cursor-grab active:cursor-grabbing' : ''
                    }`}
                  >
                    <div className="flex items-baseline gap-2 min-w-0">
                      <span className="text-[13px] font-bold text-slate-900 tracking-tight truncate">
                        {page.name}
                      </span>
                      <span className="text-[11px] font-semibold text-slate-400 tabular-nums shrink-0">
                        {tileCount}
                      </span>
                    </div>

                    {isEditMode && (
                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          disabled={isFirst}
                          onClick={(e) => {
                            e.stopPropagation()
                            moveGroup(page.id, pageIdx - 1)
                          }}
                          className="w-6 h-6 rounded-md bg-white border border-slate-200 hover:bg-slate-100 text-slate-600 disabled:opacity-30 flex items-center justify-center cursor-pointer"
                          title="Geser grup ke kiri"
                          aria-label="Geser grup ke kiri"
                        >
                          <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.2}>
                            <path strokeLinecap="round" strokeLinejoin="round" d="M15 19l-7-7 7-7" />
                          </svg>
                        </button>
                        <button
                          type="button"
                          disabled={isLast}
                          onClick={(e) => {
                            e.stopPropagation()
                            moveGroup(page.id, pageIdx + 1)
                          }}
                          className="w-6 h-6 rounded-md bg-white border border-slate-200 hover:bg-slate-100 text-slate-600 disabled:opacity-30 flex items-center justify-center cursor-pointer"
                          title="Geser grup ke kanan"
                          aria-label="Geser grup ke kanan"
                        >
                          <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.2}>
                            <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
                          </svg>
                        </button>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation()
                            handleOpenRenameGroup(page)
                          }}
                          className="w-6 h-6 rounded-md bg-white border border-slate-200 hover:bg-slate-100 text-slate-600 flex items-center justify-center cursor-pointer"
                          title="Ganti nama grup"
                          aria-label="Ganti nama grup"
                        >
                          <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                            <path strokeLinecap="round" strokeLinejoin="round" d="M16.862 4.487l1.687-1.688a1.875 1.875 0 112.652 2.652L6.832 19.82a4.5 4.5 0 01-1.897 1.13l-2.685.8.8-2.685a4.5 4.5 0 011.13-1.897L16.863 4.487z" />
                          </svg>
                        </button>
                        {config.pages.length > 1 && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation()
                              setDeletePageTarget(page)
                            }}
                            className="w-6 h-6 rounded-md bg-white border border-rose-200 hover:bg-rose-50 text-rose-600 flex items-center justify-center cursor-pointer"
                            title="Hapus grup"
                            aria-label="Hapus grup"
                          >
                            <svg className="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.2}>
                              <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                            </svg>
                          </button>
                        )}
                      </div>
                    )}
                  </div>

                  {/* Height-Aware Vertical-First Grid Flow */}
                  <div
                    className="grid grid-flow-col auto-cols-[164px] sm:auto-cols-[172px] gap-2.5 min-h-0"
                    style={{
                      gridTemplateRows: `repeat(${rowsThatFit}, minmax(${TILE_MIN_HEIGHT}px, auto))`
                    }}
                  >
                    {sortedTiles.map((tile) => {
                      const token = getQuickBoardColorToken(tile.color)
                      const isSwapSelected =
                        selectedSwapTile?.pageId === page.id &&
                        selectedSwapTile?.slotIndex === tile.slotIndex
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
                          subtitle = 'Tap saat edit'
                        } else {
                          title = tile.shortLabel || prod.name || 'Produk'
                          const price = resolvePosItemPrice(prod, salesType, Number(prod.price || 0))
                          subtitle = `Rp ${price.toLocaleString('id-ID')}`
                          cartQty = cartQtyByProductId?.get(prod.id) || 0
                          isOutOfStock =
                            prod.stock_type === 'unavailable' ||
                            (prod.stock_type === 'tracked' && Number(prod.stock_quantity || 0) <= 0)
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
                          subtitle = 'Tap saat edit'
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
                          key={`${page.id}-${tile.slotIndex}`}
                          draggable={isEditMode}
                          onDragStart={(e) => {
                            if (!isEditMode) return
                            e.stopPropagation()
                            dragGroupIdRef.current = null
                            dragTileRef.current = { pageId: page.id, slotIndex: tile.slotIndex }
                          }}
                          onDragOver={(e) => {
                            if (isEditMode && dragTileRef.current) e.preventDefault()
                          }}
                          onDrop={(e) => {
                            if (isEditMode && dragTileRef.current) {
                              e.stopPropagation()
                              moveOrSwapTile(dragTileRef.current, { pageId: page.id, slotIndex: tile.slotIndex })
                              dragTileRef.current = null
                            }
                          }}
                          onDragEnd={() => {
                            dragTileRef.current = null
                          }}
                          onClick={() => handleTileClick(page.id, tile)}
                          className={`relative min-h-[92px] h-full rounded-xl border p-3 flex flex-col justify-between gap-2 select-none transition shadow-2xs ${
                            isOutOfStock && !isEditMode ? 'cursor-not-allowed' : 'cursor-pointer active:scale-[0.98]'
                          } ${
                            tile.rowSpan === 2 ? 'row-span-2' : ''
                          } ${
                            isMissing
                              ? 'bg-white border-dashed border-slate-300 text-slate-400'
                              : isOutOfStock
                              ? 'bg-white border-slate-200 text-slate-400'
                              : `${token.bg} ${token.hoverBg} border-black/10 ${token.text}`
                          } ${
                            isSwapSelected
                              ? 'ring-2 ring-amber-500 border-amber-500'
                              : cartQty > 0 && !isEditMode
                              ? 'ring-1 ring-slate-900/20'
                              : ''
                          }`}
                        >
                          {cartQty > 0 && !isEditMode && (
                            <span className="absolute top-2.5 right-2.5 min-w-[22px] h-[22px] px-1.5 rounded-full bg-white text-slate-900 shadow-xs text-[11px] font-bold tabular-nums flex items-center justify-center z-10 pointer-events-none">
                              {cartQty}
                            </span>
                          )}
                          <div className="flex flex-col gap-1 min-w-0 pr-6">
                            {badge && (
                              <span
                                className={`self-start text-[9px] font-bold tracking-wide px-1.5 py-0.5 rounded-md shrink-0 ${
                                  isOutOfStock
                                    ? 'bg-slate-100 text-slate-500'
                                    : isMissing
                                    ? 'bg-slate-100 text-slate-500'
                                    : token.id === 'amber'
                                    ? 'bg-slate-950/12 text-slate-950'
                                    : 'bg-white/20 text-white'
                                }`}
                              >
                                {badge}
                              </span>
                            )}
                            <span className="text-[12.5px] font-semibold leading-snug tracking-tight break-words whitespace-normal">
                              {title}
                            </span>
                          </div>

                          <div className="flex items-end justify-between gap-1">
                            <span
                              className={`text-[11px] font-medium tabular-nums ${
                                isMissing || isOutOfStock ? 'text-slate-400' : token.subText
                              }`}
                            >
                              {subtitle}
                            </span>
                            {isEditMode && (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation()
                                  setSelectedSwapTile((prev) =>
                                    prev && prev.pageId === page.id && prev.slotIndex === tile.slotIndex
                                      ? null
                                      : { pageId: page.id, slotIndex: tile.slotIndex }
                                  )
                                }}
                                className={`px-2 py-0.5 rounded-md text-[10px] font-bold shrink-0 cursor-pointer ${
                                  isSwapSelected
                                    ? 'bg-amber-400 text-slate-950'
                                    : 'bg-white/90 text-slate-800 hover:bg-white'
                                }`}
                              >
                                {isSwapSelected ? 'Tujuan' : 'Pindah'}
                              </button>
                            )}
                          </div>
                        </div>
                      )
                    })}

                    {/* Add Item Slot inside this group (Edit Mode only) */}
                    {isEditMode && (
                      <button
                        type="button"
                        onClick={() => {
                          const nextSlot = getNextAvailableSlotIndex(page)
                          if (selectedSwapTile) {
                            moveOrSwapTile(selectedSwapTile, { pageId: page.id, slotIndex: nextSlot })
                            setSelectedSwapTile(null)
                            return
                          }
                          setEditingTarget({ pageId: page.id, slotIndex: nextSlot })
                        }}
                        className={`min-h-[92px] h-full rounded-xl border-2 border-dashed flex flex-col items-center justify-center gap-1 transition cursor-pointer ${
                          selectedSwapTile
                            ? 'border-blue-500 bg-blue-50 text-blue-700'
                            : 'border-slate-300 bg-white hover:border-slate-400 hover:bg-slate-50 text-slate-500'
                        }`}
                      >
                        <svg className="w-5 h-5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.2}>
                          <path strokeLinecap="round" strokeLinejoin="round" d="M12 4v16m8-8H4" />
                        </svg>
                        <span className="text-[11px] font-bold">
                          {selectedSwapTile ? 'Pindah ke sini' : 'Tambah Item'}
                        </span>
                      </button>
                    )}
                  </div>
                </section>
              )
            })}

            {/* Add New Group Column Card (Edit Mode only) */}
            {isEditMode && config.pages.length < MAX_QUICKBOARD_PAGES && (
              <button
                type="button"
                onClick={handleOpenAddGroup}
                className="w-[164px] sm:w-[172px] h-[140px] rounded-xl border-2 border-dashed border-slate-300 bg-white hover:border-blue-500 hover:bg-blue-50 text-slate-600 hover:text-blue-700 flex flex-col items-center justify-center gap-1.5 transition cursor-pointer shrink-0"
              >
                <svg className="w-6 h-6" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M12 4v16m8-8H4" />
                </svg>
                <span className="text-xs font-bold">Grup Baru</span>
              </button>
            )}
          </div>
        )}
        </div>
      </div>

      {/* Add / Edit Tile Modal */}
      <QuickBoardTileModal
        isOpen={editingTarget !== null}
        onClose={() => setEditingTarget(null)}
        slotIndex={editingTarget?.slotIndex ?? 0}
        initialTile={editingTile}
        products={products}
        categories={categories}
        salesType={salesType}
        onSaveTile={handleSaveTile}
        onRemoveTile={handleRemoveTile}
      />

      {/* Add / Rename Group Dialog */}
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
              {pageDialogMode === 'add' ? 'Tambah Grup Menu' : 'Ganti Nama Grup'}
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

      {/* Delete Group Confirm Dialog */}
      {deletePageTarget && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 bg-slate-950/60 flex items-center justify-center p-4"
          onClick={() => setDeletePageTarget(null)}
        >
          <div
            className="w-full max-w-sm bg-white rounded-xl border border-slate-200 p-4 space-y-3"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-sm font-bold text-slate-900">Hapus Grup &ldquo;{deletePageTarget.name}&rdquo;?</h3>
            <p className="text-xs text-slate-600">
              Susunan tombol di grup ini akan dihapus. Produk asli di katalog tidak akan terhapus.
            </p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setDeletePageTarget(null)}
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
