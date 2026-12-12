"use client"

import { useState, useEffect, useRef, useMemo, useCallback } from 'react'
import { createPortal } from 'react-dom'
import { rankProductsByQuery } from '@/lib/productSearchHelper'

export type ProductComboboxItem = {
  id: string
  variant_id?: string | null
  name: string
  price: number
  sku: string | null
  cost_price: number | null
  stock_quantity?: number | null
  stock_type?: string | null
  is_variant?: boolean
}

const formatIDR = (value: number) => {
  return new Intl.NumberFormat('id-ID', {
    style: 'currency',
    currency: 'IDR',
    maximumFractionDigits: 0
  }).format(value)
}

interface ProductSelectComboboxProps {
  products: ProductComboboxItem[]
  selectedProductId: string | null
  selectedVariantId?: string | null
  selectedProductName: string
  onSelectProduct: (product: ProductComboboxItem) => void
  onClearProduct: () => void
  onAddNewProduct?: (searchQuery: string) => void
  onChangeCustomName?: (name: string) => void
  disabled?: boolean
  placeholder?: string
  showCostPrice?: boolean
}

export function ProductSelectCombobox({
  products,
  selectedProductId,
  selectedVariantId = null,
  selectedProductName,
  onSelectProduct,
  onClearProduct,
  onAddNewProduct,
  onChangeCustomName,
  disabled = false,
  placeholder = 'Nama Produk',
  showCostPrice = false
}: ProductSelectComboboxProps) {
  const [isOpen, setIsOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [activeIndex, setActiveIndex] = useState(0)
  const [dropdownStyle, setDropdownStyle] = useState<{ top: number; left: number; width: number } | null>(null)
  const containerRef = useRef<HTMLDivElement>(null)
  const dropdownRef = useRef<HTMLDivElement>(null)
  const textareaRef = useRef<HTMLTextAreaElement>(null)
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([])

  const updatePosition = useCallback(() => {
    if (!containerRef.current) return
    const rect = containerRef.current.getBoundingClientRect()
    const vw = window.innerWidth
    const desiredWidth = Math.min(Math.max(rect.width, 300), vw - 24)
    const left = Math.max(12, Math.min(rect.left, vw - desiredWidth - 12))
    const spaceBelow = window.innerHeight - rect.bottom
    const openUpward = spaceBelow < 240 && rect.top > 240
    setDropdownStyle({
      top: openUpward ? Math.max(8, rect.top - 244) : rect.bottom + 4,
      left,
      width: desiredWidth
    })
  }, [])

  useEffect(() => {
    if (!isOpen) return
    updatePosition()
    window.addEventListener('scroll', updatePosition, true)
    window.addEventListener('resize', updatePosition)
    return () => {
      window.removeEventListener('scroll', updatePosition, true)
      window.removeEventListener('resize', updatePosition)
    }
  }, [isOpen, updatePosition])

  // Find stored product match (variant-aware)
  const selectedProduct = products.find(p => {
    if (selectedProductId && p.id === selectedProductId) {
      if (selectedVariantId) {
        return p.variant_id === selectedVariantId
      }
      if (!p.variant_id) {
        return true
      }
    }
    if (selectedProductName && p.name.toLowerCase() === selectedProductName.toLowerCase()) {
      return true
    }
    return false
  })

  // Close dropdown on outside click & reset search query if no product selected
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      const target = e.target as Node
      if (
        containerRef.current &&
        !containerRef.current.contains(target) &&
        (!dropdownRef.current || !dropdownRef.current.contains(target))
      ) {
        setIsOpen(false)
        setSearchQuery('')
        // Strict-select mode: if no valid product is linked (no ID) and custom names
        // are not allowed, clear the dangling text so invalid data can't be saved.
        if (!onChangeCustomName && !selectedProductId) {
          onClearProduct()
        }
      }
    }
    document.addEventListener('mousedown', handleClickOutside)
    return () => document.removeEventListener('mousedown', handleClickOutside)
  }, [selectedProductId, onChangeCustomName, onClearProduct])

  // Filter & rank products using Universal BM25F Product Search Engine:
  // - Prioritizes Product Name matches over partial SKU matches
  // - Automatically deactivates SKU matching/weighting when query contains space (including trailing space "SRJ ")
  const sortedProducts = useMemo(() => {
    return rankProductsByQuery(products, searchQuery)
  }, [products, searchQuery])
  const filteredProducts = sortedProducts

  // DOM Windowing: Limit rendered nodes to 50 items for 0ms dropdown open latency on > 1,000 products
  const MAX_VISIBLE_ITEMS = 50
  const visibleProducts = sortedProducts.slice(0, MAX_VISIBLE_ITEMS)

  useEffect(() => {
    setActiveIndex(0)
  }, [searchQuery, isOpen])

  useEffect(() => {
    if (!isOpen) return
    const el = itemRefs.current[activeIndex]
    if (el) el.scrollIntoView({ block: 'nearest' })
  }, [activeIndex, isOpen])

  const handleInputKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (disabled) return
    if (e.key === 'ArrowDown') {
      e.preventDefault()
      if (!isOpen) {
        setIsOpen(true)
        setActiveIndex(0)
      } else if (visibleProducts.length > 0) {
        setActiveIndex(prev => (prev + 1) % visibleProducts.length)
      }
    } else if (e.key === 'ArrowUp') {
      e.preventDefault()
      if (!isOpen) {
        setIsOpen(true)
        setActiveIndex(Math.max(0, visibleProducts.length - 1))
      } else if (visibleProducts.length > 0) {
        setActiveIndex(prev => (prev - 1 + visibleProducts.length) % visibleProducts.length)
      }
    } else if (e.key === 'Enter') {
      e.preventDefault()
      if (isOpen && visibleProducts.length > 0) {
        const target = visibleProducts[activeIndex] || visibleProducts[0]
        if (target) {
          onSelectProduct(target)
          setSearchQuery('')
          setIsOpen(false)
        }
      }
    } else if (e.key === 'Escape' && isOpen) {
      e.preventDefault()
      setIsOpen(false)
      setSearchQuery('')
    }
  }

  const hasSelection = Boolean(selectedProduct || selectedProductName)
  const displayValue = isOpen
    ? searchQuery
    : (selectedProduct ? selectedProduct.name : selectedProductName || searchQuery)

  useEffect(() => {
    const el = textareaRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${el.scrollHeight}px`
    if (isOpen) updatePosition()
  }, [displayValue, isOpen, updatePosition])

  return (
    <div className="relative w-full" ref={containerRef}>
      <div className="relative flex items-center">
        <textarea
          ref={textareaRef}
          rows={1}
          disabled={disabled}
          placeholder={placeholder}
          value={displayValue}
          onFocus={() => {
            if (!disabled) {
              setIsOpen(true)
              setSearchQuery('')
            }
          }}
          onChange={e => {
            const val = e.target.value.replace(/\r?\n/g, ' ')
            setSearchQuery(val)
            if (!isOpen) setIsOpen(true)
            if (onChangeCustomName) {
              onChangeCustomName(val)
            }
          }}
          onKeyDown={handleInputKeyDown}
          className="w-full min-h-[38px] px-3 py-2 pr-12 text-[13px] font-medium leading-snug rounded-md border border-slate-200 bg-white text-slate-800 disabled:bg-slate-50 disabled:text-slate-400 focus:ring-2 focus:ring-blue-500/15 focus:border-blue-500 outline-none transition-all resize-none overflow-hidden placeholder:text-slate-400"
        />

        <div className="absolute right-2 flex items-center gap-1">
          {hasSelection && !disabled && (
            <button
              type="button"
              onClick={e => {
                e.stopPropagation()
                onClearProduct()
                setSearchQuery('')
                setIsOpen(false)
              }}
              className="p-1 text-xs text-gray-400 hover:text-red-600 font-bold transition-colors cursor-pointer"
              title="Hapus pilihan produk"
            >
              ✕
            </button>
          )}

          <button
            type="button"
            disabled={disabled}
            onClick={() => !disabled && setIsOpen(!isOpen)}
            className="p-1 text-xs text-gray-400 hover:text-gray-600 cursor-pointer"
          >
            {isOpen ? '▲' : '▼'}
          </button>
        </div>
      </div>

      {/* Dropdown list via Portal so table overflow-x-auto never clips it */}
      {isOpen && !disabled && dropdownStyle && typeof document !== 'undefined' && createPortal(
        <div
          ref={dropdownRef}
          style={{ position: 'fixed', top: dropdownStyle.top, left: dropdownStyle.left, width: dropdownStyle.width, zIndex: 9999 }}
          className="max-h-60 overflow-y-auto bg-white border border-gray-200 rounded-lg shadow-xl divide-y divide-gray-100 animate-in fade-in zoom-in-95 duration-100"
        >
          {visibleProducts.length > 0 ? (
            <>
              {visibleProducts.map((p, idx) => {
                const itemKey = p.variant_id ? `${p.id}_${p.variant_id}` : p.id
                const isSelected =
                  (selectedProductId === p.id && ((selectedVariantId && p.variant_id === selectedVariantId) || (!selectedVariantId && !p.variant_id))) ||
                  (selectedProductName && (p.name || '').toLowerCase() === selectedProductName.toLowerCase())
                const isHighlighted = idx === activeIndex
                const displayPrice = showCostPrice ? (p.cost_price ?? p.price) : p.price
                const isTracked = !p.stock_type || p.stock_type === 'tracked'
                const hasStockInfo = isTracked && p.stock_quantity !== undefined && p.stock_quantity !== null

                return (
                  <button
                    key={itemKey}
                    ref={el => {
                      itemRefs.current[idx] = el
                    }}
                    type="button"
                    onMouseEnter={() => setActiveIndex(idx)}
                    onMouseDown={() => {
                      onSelectProduct(p)
                      setSearchQuery('')
                      setIsOpen(false)
                    }}
                    className={`w-full text-left p-2.5 text-xs transition-colors flex items-center justify-between gap-2 cursor-pointer ${
                      isHighlighted
                        ? 'bg-blue-50 font-semibold text-blue-900'
                        : isSelected
                        ? 'bg-blue-50/50 font-bold text-blue-900'
                        : 'hover:bg-gray-50 text-gray-800 font-medium'
                    }`}
                  >
                    <div className="min-w-0 flex-1">
                      <span className="font-bold text-gray-900">📦 {p.name}</span>
                      {p.sku && <span className="ml-1.5 text-[10px] font-mono text-gray-500">(SKU: {p.sku})</span>}
                      {hasStockInfo && (
                        <span className={`ml-1.5 text-[10px] font-bold px-1.5 py-0.5 rounded-md ${
                          Number(p.stock_quantity) > 0
                            ? 'bg-emerald-50 text-emerald-700'
                            : 'bg-rose-50 text-rose-700'
                        }`}>
                          Stok: {p.stock_quantity}
                        </span>
                      )}
                    </div>
                    <span className="text-blue-700 font-bold shrink-0">{formatIDR(displayPrice)}</span>
                  </button>
                )
              })}
              {filteredProducts.length > MAX_VISIBLE_ITEMS && (
                <div className="px-3 py-2 bg-slate-50 text-[11px] text-gray-500 font-semibold text-center">
                  Menampilkan {MAX_VISIBLE_ITEMS} dari {filteredProducts.length.toLocaleString('id-ID')} item — ketik nama atau SKU untuk memfilter
                </div>
              )}
            </>
          ) : (
            <div className="p-3 text-xs text-gray-500 font-medium text-center">
              Produk &quot;{searchQuery}&quot; tidak ditemukan.
            </div>
          )}

          {/* Quick Add Product action or Custom Name option */}
          {searchQuery.trim() && onChangeCustomName && (
            <button
              type="button"
              onMouseDown={() => {
                setIsOpen(false)
                onChangeCustomName(searchQuery.trim())
              }}
              className="w-full text-left p-2.5 text-xs text-blue-700 hover:bg-blue-50 font-bold border-t border-gray-100 flex items-center gap-1.5 transition-colors cursor-pointer"
            >
              ✏️ Gunakan &quot;{searchQuery.trim()}&quot; sebagai nama manual
            </button>
          )}

          {onAddNewProduct && (
            <button
              type="button"
              onMouseDown={() => {
                setIsOpen(false)
                onAddNewProduct(searchQuery.trim())
              }}
              className="w-full text-left p-2.5 text-xs text-blue-700 hover:bg-blue-50 font-black border-t border-gray-100 flex items-center gap-1.5 transition-colors cursor-pointer"
            >
              ➕ {searchQuery.trim() ? `Tambah "${searchQuery.trim()}" sebagai Produk Baru` : 'Tambah Produk Baru'}
            </button>
          )}
        </div>,
        document.body
      )}
    </div>
  )
}
