"use client"

import { useState, useEffect, useRef, useMemo, useCallback } from 'react'
import { createPortal } from 'react-dom'
import { useComboboxNavigation } from '@/hooks/useComboboxNavigation'

export type SupplierComboboxItem = {
  id: string
  name: string
  phone?: string | null
  email?: string | null
}

interface SupplierSelectComboboxProps {
  suppliers: SupplierComboboxItem[]
  selectedSupplierId: string
  onSelectSupplier: (supplierId: string) => void
  onAddNewSupplier?: (query?: string) => void
  disabled?: boolean
  placeholder?: string
}

const MAX_VISIBLE_ITEMS = 50

export function SupplierSelectCombobox({
  suppliers,
  selectedSupplierId,
  onSelectSupplier,
  onAddNewSupplier,
  disabled = false,
  placeholder = 'Cari & pilih pemasok...'
}: SupplierSelectComboboxProps) {
  const [searchQuery, setSearchQuery] = useState('')
  const inputRef = useRef<HTMLInputElement>(null)

  const selectedSupplier = useMemo(
    () => suppliers.find(s => s.id === selectedSupplierId),
    [suppliers, selectedSupplierId]
  )

  useEffect(() => {
    if (selectedSupplier) {
      setSearchQuery('')
    }
  }, [selectedSupplier])

  const filteredSuppliers = useMemo(() => {
    const q = searchQuery.trim().toLowerCase()
    if (!q) return suppliers
    return suppliers.filter(s => {
      const name = (s.name || '').toLowerCase()
      const phone = (s.phone || '').toLowerCase()
      const email = (s.email || '').toLowerCase()
      return name.includes(q) || phone.includes(q) || email.includes(q)
    })
  }, [suppliers, searchQuery])

  const visibleSuppliers = useMemo(
    () => filteredSuppliers.slice(0, MAX_VISIBLE_ITEMS),
    [filteredSuppliers]
  )

  const handleOutsideClose = useCallback(() => {
    setSearchQuery('')
  }, [])

  const {
    isOpen,
    setIsOpen,
    activeIndex,
    setActiveIndex,
    dropdownStyle,
    containerRef,
    dropdownRef,
    itemRefs,
    handleKeyDown
  } = useComboboxNavigation({
    itemCount: visibleSuppliers.length,
    searchQuery,
    minWidth: 280,
    disabled,
    onOutsideClose: handleOutsideClose,
    onSelectIndex: idx => {
      const target = visibleSuppliers[idx]
      if (target) {
        onSelectSupplier(target.id)
        setSearchQuery('')
        setIsOpen(false)
        inputRef.current?.blur()
      }
    },
    onEscape: () => {
      setSearchQuery('')
      inputRef.current?.blur()
    }
  })

  return (
    <div className="relative w-full" ref={containerRef} onKeyDown={handleKeyDown}>
      <div className="relative flex items-center">
        <input
          ref={inputRef}
          type="text"
          disabled={disabled}
          placeholder={placeholder}
          value={isOpen ? searchQuery : (selectedSupplier ? selectedSupplier.name : searchQuery)}
          onFocus={() => {
            if (!disabled) {
              setIsOpen(true)
              setSearchQuery('')
            }
          }}
          onChange={e => {
            setSearchQuery(e.target.value)
            if (!isOpen) setIsOpen(true)
          }}
          className="w-full min-h-[38px] px-3 py-2 pr-14 text-[13px] font-normal leading-snug rounded-md border border-slate-200 bg-white text-slate-800 disabled:bg-slate-50 disabled:text-slate-400 focus:ring-2 focus:ring-blue-500/15 focus:border-blue-500 outline-none transition-all placeholder:text-slate-400"
        />

        <div className="absolute right-2 flex items-center gap-0.5">
          {selectedSupplierId && !disabled && (
            <button
              type="button"
              tabIndex={-1}
              onClick={e => {
                e.stopPropagation()
                onSelectSupplier('')
                setSearchQuery('')
                setIsOpen(false)
                inputRef.current?.focus()
              }}
              className="p-1 text-slate-400 hover:text-rose-600 rounded transition-colors cursor-pointer"
              title="Hapus pilihan pemasok"
              aria-label="Hapus pilihan pemasok"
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
                inputRef.current?.focus()
              }
            }}
            className="p-1 text-slate-400 hover:text-slate-600 rounded transition-colors cursor-pointer disabled:cursor-not-allowed"
            aria-label="Buka daftar pemasok"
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

      {isOpen && !disabled && dropdownStyle && typeof document !== 'undefined' && createPortal(
        <div
          ref={dropdownRef}
          style={{ position: 'fixed', top: dropdownStyle.top, left: dropdownStyle.left, width: dropdownStyle.width, zIndex: 9999 }}
          className="flex flex-col max-h-64 overflow-hidden bg-white border border-slate-200 rounded-md shadow-lg"
        >
          <div className="flex-1 overflow-y-auto py-1">
            {visibleSuppliers.length > 0 ? (
            <>
              {visibleSuppliers.map((s, idx) => {
                const isSelected = s.id === selectedSupplierId
                const isHighlighted = idx === activeIndex
                return (
                  <button
                    key={s.id}
                    ref={el => {
                      itemRefs.current[idx] = el
                    }}
                    type="button"
                    onMouseEnter={() => setActiveIndex(idx)}
                    onMouseDown={e => {
                      e.preventDefault()
                      onSelectSupplier(s.id)
                      setSearchQuery('')
                      setIsOpen(false)
                      inputRef.current?.blur()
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
                      <div className="font-medium text-slate-800 truncate">{s.name}</div>
                      {(s.phone || s.email) && (
                        <div className="text-[11.5px] text-slate-500 tabular-nums truncate mt-0.5">
                          {[s.phone, s.email].filter(Boolean).join(' · ')}
                        </div>
                      )}
                    </div>
                    {isSelected && (
                      <svg className="w-4 h-4 text-blue-600 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M20 6 9 17l-5-5" />
                      </svg>
                    )}
                  </button>
                )
              })}
              {filteredSuppliers.length > MAX_VISIBLE_ITEMS && (
                <div className="px-3 py-1.5 bg-slate-50 border-t border-slate-100 text-[11px] text-slate-500 text-center">
                  Menampilkan {MAX_VISIBLE_ITEMS} dari {filteredSuppliers.length.toLocaleString('id-ID')} pemasok — ketik nama / No. HP untuk memfilter
                </div>
              )}
            </>
          ) : (
            <div className="px-3 py-3 text-[12.5px] text-slate-500 text-center">
              Pemasok &quot;{searchQuery}&quot; tidak ditemukan.
            </div>
          )}
          </div>

          {onAddNewSupplier && (
            <div className="shrink-0 border-t border-slate-100 bg-white">
              <button
                type="button"
                onMouseDown={e => {
                  e.preventDefault()
                  setIsOpen(false)
                  onAddNewSupplier(searchQuery.trim())
                }}
                className="w-full text-left px-3 py-2 text-[12.5px] text-blue-600 hover:bg-blue-50/70 font-medium flex items-center gap-1.5 transition-colors cursor-pointer"
              >
                <svg className="w-3.5 h-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M5 12h14" />
                  <path d="M12 5v14" />
                </svg>
                <span>{searchQuery.trim() ? `Tambah "${searchQuery.trim()}" sebagai Pemasok Baru` : 'Tambah Pemasok Baru'}</span>
              </button>
            </div>
          )}
        </div>,
        document.body
      )}
    </div>
  )
}
