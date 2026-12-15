"use client"

import { useState, useEffect, useRef, useMemo, useCallback } from 'react'
import { createPortal } from 'react-dom'
import { rankProductsByQuery } from '@/lib/productSearchHelper'
import { useComboboxNavigation } from '@/hooks/useComboboxNavigation'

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
  is_alias?: boolean
  alias_id?: string
  target_product_name?: string
  target_product_sku?: string | null
  supplier_name?: string | null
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

const MAX_VISIBLE_ITEMS = 50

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
  const [searchQuery, setSearchQuery] = useState('')
  const textareaRef = useRef<HTMLTextAreaElement>(null)

  const selectedProduct = useMemo(
    () =>
      products.find(p => {
        if (selectedProductId && p.id === selectedProductId) {
          if (selectedVariantId) return p.variant_id === selectedVariantId
          if (!p.variant_id) return true
        }
        if (selectedProductName && (p.name || '').toLowerCase() === selectedProductName.toLowerCase()) {
          return true
        }
        return false
      }),
    [products, selectedProductId, selectedVariantId, selectedProductName]
  )

  const sortedProducts = useMemo(
    () => rankProductsByQuery(products, searchQuery),
    [products, searchQuery]
  )

  // DOM Windowing: Limit rendered nodes to 50 items for 0ms dropdown open latency on > 1,000 products
  const visibleProducts = useMemo(
    () => sortedProducts.slice(0, MAX_VISIBLE_ITEMS),
    [sortedProducts]
  )

  const handleOutsideClose = useCallback(() => {
    setSearchQuery('')
    if (!onChangeCustomName && !selectedProductId) {
      onClearProduct()
    }
  }, [onChangeCustomName, selectedProductId, onClearProduct])

  const {
    isOpen,
    setIsOpen,
    activeIndex,
    setActiveIndex,
    dropdownStyle,
    updatePosition,
    containerRef,
    dropdownRef,
    itemRefs,
    handleKeyDown
  } = useComboboxNavigation({
    itemCount: visibleProducts.length,
    searchQuery,
    minWidth: 320,
    disabled,
    onOutsideClose: handleOutsideClose,
    onSelectIndex: idx => {
      const target = visibleProducts[idx]
      if (target) {
        onSelectProduct(target)
        setSearchQuery('')
        setIsOpen(false)
        textareaRef.current?.blur()
      }
    },
    onEscape: () => {
      setSearchQuery('')
      textareaRef.current?.blur()
    }
  })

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
    <div className="relative w-full" ref={containerRef} onKeyDown={handleKeyDown}>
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
          className="w-full min-h-[38px] px-3 py-2 pr-14 text-[13px] font-normal leading-snug rounded-md border border-slate-200 bg-white text-slate-800 disabled:bg-slate-50 disabled:text-slate-400 focus:ring-2 focus:ring-blue-500/15 focus:border-blue-500 outline-none transition-all resize-none overflow-hidden placeholder:text-slate-400"
        />

        <div className="absolute right-2 flex items-center gap-0.5">
          {hasSelection && !disabled && (
            <button
              type="button"
              tabIndex={-1}
              onClick={e => {
                e.stopPropagation()
                onClearProduct()
                setSearchQuery('')
                setIsOpen(false)
                textareaRef.current?.focus()
              }}
              className="p-1 text-slate-400 hover:text-rose-600 rounded transition-colors cursor-pointer"
              title="Hapus pilihan produk"
              aria-label="Hapus pilihan produk"
            >
              <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M18 6 6 18" />
                <path d="m6 6 12 12" />
              </svg>
            </button>
          )}

          <button
            type="button"
            tabIndex={-1}
            disabled={disabled}
            onClick={() => {
              if (disabled) return
              const next = !isOpen
              setIsOpen(next)
              if (next) {
                setSearchQuery('')
                textareaRef.current?.focus()
              }
            }}
            className="p-1 text-slate-400 hover:text-slate-600 rounded transition-colors cursor-pointer disabled:cursor-not-allowed"
            aria-label="Buka daftar produk"
          >
            <svg
              className={`w-3.5 h-3.5 transition-transform duration-150 ${isOpen ? 'rotate-180' : ''}`}
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <path d="m6 9 6 6 6-6" />
            </svg>
          </button>
        </div>
      </div>

      {/* Dropdown list via Portal so table overflow-x-auto never clips it */}
      {isOpen && !disabled && dropdownStyle && typeof document !== 'undefined' && createPortal(
        <div
          ref={dropdownRef}
          style={{ position: 'fixed', top: dropdownStyle.top, left: dropdownStyle.left, width: dropdownStyle.width, zIndex: 9999 }}
          className="flex flex-col max-h-64 overflow-hidden bg-white border border-slate-200 rounded-md shadow-lg"
        >
          <div className="flex-1 overflow-y-auto py-1">
            {visibleProducts.length > 0 ? (
            <>
              {visibleProducts.map((p, idx) => {
                const itemKey = p.alias_id ? `alias_${p.alias_id}` : p.variant_id ? `${p.id}_${p.variant_id}` : p.id
                const isSelected = p.is_alias
                  ? Boolean(selectedProductName && (p.name || '').toLowerCase() === selectedProductName.toLowerCase() && selectedProductId === p.id)
                  : (selectedProductId === p.id && ((selectedVariantId && p.variant_id === selectedVariantId) || (!selectedVariantId && !p.variant_id)) && !products.some(a => a.is_alias && a.id === p.id && (a.name || '').toLowerCase() === (selectedProductName || '').toLowerCase())) ||
                    Boolean(selectedProductName && (p.name || '').toLowerCase() === selectedProductName.toLowerCase())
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
                    onMouseDown={e => {
                      e.preventDefault()
                      onSelectProduct(p)
                      setSearchQuery('')
                      setIsOpen(false)
                      textareaRef.current?.blur()
                    }}
                    className={`w-full text-left px-3 py-2 text-[13px] transition-colors flex items-center justify-between gap-2.5 cursor-pointer ${
                      isHighlighted
                        ? 'bg-blue-50/80 text-blue-900'
                        : isSelected
                        ? 'bg-slate-50 text-slate-900'
                        : 'hover:bg-slate-50 text-slate-700'
                    }`}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center flex-wrap gap-1.5">
                        <span className="font-medium text-slate-800 leading-snug">{p.name}</span>
                        {p.is_alias && p.target_product_name && (
                          <span className="text-[10.5px] font-medium px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-700 border border-indigo-200/70">
                            → {p.target_product_name}
                          </span>
                        )}
                      </div>
                      {(p.sku || hasStockInfo || p.supplier_name) && (
                        <div className="flex items-center flex-wrap gap-1.5 mt-0.5">
                          {p.sku && (
                            <span className="text-[11px] font-mono text-slate-500">
                              SKU: {p.sku}
                            </span>
                          )}
                          {p.supplier_name && (
                            <span className="text-[11px] font-medium text-slate-500">
                              Vendor: {p.supplier_name}
                            </span>
                          )}
                          {hasStockInfo && (
                            <span
                              className={`text-[11px] font-medium px-1.5 py-0.2 rounded tabular-nums ${
                                Number(p.stock_quantity) > 0
                                  ? 'bg-emerald-50 text-emerald-700'
                                  : 'bg-rose-50 text-rose-700'
                              }`}
                            >
                              Stok: {p.stock_quantity}
                            </span>
                          )}
                        </div>
                      )}
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <span className="text-[12.5px] font-medium text-slate-700 tabular-nums">
                        {formatIDR(displayPrice)}
                      </span>
                      {isSelected && (
                        <svg className="w-4 h-4 text-blue-600 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                          <path d="M20 6 9 17l-5-5" />
                        </svg>
                      )}
                    </div>
                  </button>
                )
              })}
              {sortedProducts.length > MAX_VISIBLE_ITEMS && (
                <div className="px-3 py-1.5 bg-slate-50 border-t border-slate-100 text-[11px] text-slate-500 text-center">
                  Menampilkan {MAX_VISIBLE_ITEMS} dari {sortedProducts.length.toLocaleString('id-ID')} item — ketik nama atau SKU untuk memfilter
                </div>
              )}
            </>
          ) : (
            <div className="px-3 py-3 text-[12.5px] text-slate-500 text-center">
              Produk &quot;{searchQuery}&quot; tidak ditemukan.
            </div>
          )}
          </div>

          {((searchQuery.trim() && onChangeCustomName) || onAddNewProduct) && (
            <div className="shrink-0 border-t border-slate-100 bg-white">
              {searchQuery.trim() && onChangeCustomName && (
                <button
                  type="button"
                  onMouseDown={e => {
                    e.preventDefault()
                    setIsOpen(false)
                    onChangeCustomName(searchQuery.trim())
                  }}
                  className="w-full text-left px-3 py-2 text-[12.5px] text-slate-700 hover:bg-slate-50 font-medium flex items-center gap-1.5 transition-colors cursor-pointer"
                >
                  <svg className="w-3.5 h-3.5 text-slate-500 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M12 20h9" />
                    <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z" />
                  </svg>
                  <span>Gunakan &quot;{searchQuery.trim()}&quot; sebagai nama manual</span>
                </button>
              )}

              {onAddNewProduct && (
                <button
                  type="button"
                  onMouseDown={e => {
                    e.preventDefault()
                    setIsOpen(false)
                    onAddNewProduct(searchQuery.trim())
                  }}
                  className={`w-full text-left px-3 py-2 text-[12.5px] text-blue-600 hover:bg-blue-50/70 font-medium flex items-center gap-1.5 transition-colors cursor-pointer ${
                    searchQuery.trim() && onChangeCustomName ? 'border-t border-slate-100' : ''
                  }`}
                >
                  <svg className="w-3.5 h-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M5 12h14" />
                    <path d="M12 5v14" />
                  </svg>
                  <span>{searchQuery.trim() ? `Tambah "${searchQuery.trim()}" sebagai Produk Baru` : 'Tambah Produk Baru'}</span>
                </button>
              )}
            </div>
          )}
        </div>,
        document.body
      )}
    </div>
  )
}
