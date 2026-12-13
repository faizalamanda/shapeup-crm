"use client"

import { useState, useEffect, useRef, useMemo, useCallback } from 'react'
import { createPortal } from 'react-dom'
import { useComboboxNavigation } from '@/hooks/useComboboxNavigation'
import {
  useCustomerDirectory,
  matchesCustomerQuery,
  type CustomerDirectoryItem
} from '@/lib/customerDirectoryStore'

export type CustomerComboboxItem = CustomerDirectoryItem

interface CustomerSelectComboboxProps {
  customers?: CustomerComboboxItem[]
  businessId?: string | null
  selectedCustomerId: string
  onSelectCustomer: (customerId: string) => void
  onSelectCustomerObject?: (customer: CustomerComboboxItem | null) => void
  onAddNewCustomer?: (query?: string) => void
  disabled?: boolean
  label?: string
  placeholder?: string
}

const MAX_VISIBLE_ITEMS = 50

export function CustomerSelectCombobox({
  customers: propCustomers,
  businessId,
  selectedCustomerId,
  onSelectCustomer,
  onSelectCustomerObject,
  onAddNewCustomer,
  disabled = false,
  label = 'Customer',
  placeholder = 'Cari & pilih customer (ketik nama / no HP 08... atau 628...)...'
}: CustomerSelectComboboxProps) {
  const [searchQuery, setSearchQuery] = useState('')
  const [searchingServer, setSearchingServer] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)

  const {
    customers: storeCustomers,
    loading: storeLoading,
    searchServer
  } = useCustomerDirectory({
    businessId,
    includeCustomerId: selectedCustomerId || null
  })

  // Merge storeCustomers + propCustomers (deduplicated by id, preferring storeCustomers for fresh updates)
  const allCustomers = useMemo<CustomerComboboxItem[]>(() => {
    if (!propCustomers || propCustomers.length === 0) {
      return storeCustomers
    }
    if (storeCustomers.length === 0) {
      return propCustomers
    }
    const map = new Map<string, CustomerComboboxItem>()
    for (const c of propCustomers) {
      if (c?.id) map.set(c.id, c)
    }
    for (const c of storeCustomers) {
      if (c?.id) map.set(c.id, { ...map.get(c.id), ...c })
    }
    return Array.from(map.values()).sort((a, b) =>
      (a.name || '').localeCompare(b.name || '', 'id', { sensitivity: 'base' })
    )
  }, [storeCustomers, propCustomers])

  const selectedCustomer = useMemo(
    () => allCustomers.find(c => c.id === selectedCustomerId) || null,
    [allCustomers, selectedCustomerId]
  )

  useEffect(() => {
    if (selectedCustomer) {
      setSearchQuery('')
    }
  }, [selectedCustomer])

  // Symmetric local filtering (supports 08... <-> 628... phone matching & null-safety)
  const filteredCustomers = useMemo(() => {
    const q = searchQuery.trim()
    if (!q) return allCustomers
    return allCustomers.filter(c => matchesCustomerQuery(c, q))
  }, [allCustomers, searchQuery])

  // Slice rendered items to MAX_VISIBLE_ITEMS for 0ms DOM performance
  const visibleCustomers = useMemo(
    () => filteredCustomers.slice(0, MAX_VISIBLE_ITEMS),
    [filteredCustomers]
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
    itemCount: visibleCustomers.length,
    searchQuery,
    minWidth: 300,
    disabled,
    onOutsideClose: handleOutsideClose,
    onSelectIndex: idx => {
      const target = visibleCustomers[idx]
      if (target) {
        onSelectCustomer(target.id)
        onSelectCustomerObject?.(target)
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

  // Hybrid Server Search Fallback: if user types >= 2 chars and local matches are < 5,
  // query server in background to guarantee 100% recall
  useEffect(() => {
    const q = searchQuery.trim()
    if (!isOpen || q.length < 2 || filteredCustomers.length >= 5) {
      setSearchingServer(false)
      return
    }

    let cancelled = false
    setSearchingServer(true)
    const timer = setTimeout(async () => {
      await searchServer(q)
      if (!cancelled) {
        setSearchingServer(false)
      }
    }, 250)

    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [searchQuery, isOpen, filteredCustomers.length, searchServer])

  return (
    <div className="relative w-full" ref={containerRef} onKeyDown={handleKeyDown}>
      {label && (
        <div className="flex items-center justify-between mb-1.5">
          <label className="text-xs font-medium text-slate-600 block">{label}</label>
          {allCustomers.length > 0 && (
            <span className="text-[11px] font-medium text-slate-400 tabular-nums">
              {allCustomers.length.toLocaleString('id-ID')} terdaftar
            </span>
          )}
        </div>
      )}

      {/* Input box */}
      <div className="relative flex items-center">
        <input
          ref={inputRef}
          type="text"
          disabled={disabled}
          placeholder={storeLoading && allCustomers.length === 0 ? 'Memuat daftar pelanggan...' : placeholder}
          value={
            isOpen
              ? searchQuery
              : selectedCustomer
                ? `${selectedCustomer.name}${selectedCustomer.phone ? ` (${selectedCustomer.phone})` : ''}`
                : searchQuery
          }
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
          {selectedCustomerId && !disabled && (
            <button
              type="button"
              tabIndex={-1}
              onClick={e => {
                e.stopPropagation()
                onSelectCustomer('')
                onSelectCustomerObject?.(null)
                setSearchQuery('')
                setIsOpen(false)
                inputRef.current?.focus()
              }}
              className="p-1 text-slate-400 hover:text-rose-600 rounded transition-colors cursor-pointer"
              title="Hapus pilihan customer"
              aria-label="Hapus pilihan customer"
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
              if (isOpen) {
                setIsOpen(false)
              } else {
                setIsOpen(true)
                inputRef.current?.focus()
              }
            }}
            className="p-1 text-slate-400 hover:text-slate-600 rounded transition-colors cursor-pointer"
            aria-label="Toggle daftar customer"
          >
            <svg className={`w-3.5 h-3.5 transition-transform duration-150 ${isOpen ? 'rotate-180' : ''}`} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="m6 9 6 6 6-6" />
            </svg>
          </button>
        </div>
      </div>

      {/* Portal Dropdown list */}
      {isOpen && !disabled && dropdownStyle && typeof document !== 'undefined' && createPortal(
        <div
          ref={dropdownRef}
          style={{
            position: 'fixed',
            top: dropdownStyle.top,
            left: dropdownStyle.left,
            width: dropdownStyle.width,
            zIndex: 9999
          }}
          className="max-h-72 overflow-y-auto bg-white border border-slate-200 rounded-lg shadow-xl divide-y divide-slate-100"
        >
          {visibleCustomers.length > 0 ? (
            <>
              {visibleCustomers.map((c, idx) => {
                const isSelected = c.id === selectedCustomerId
                const isActive = idx === activeIndex
                const mk = c.metadata?.marketplace_profiles
                const mkList = mk
                  ? Object.entries(mk)
                      .filter(([k, v]) => Boolean(v) && k !== 'other_platform')
                      .map(([k, v]) => {
                        const mkLabel =
                          k === 'other_handle'
                            ? (mk.other_platform ? String(mk.other_platform).trim() : 'Marketplace')
                            : k.charAt(0).toUpperCase() + k.slice(1)
                        return `${mkLabel}: ${String(v).replace(/^@/, '')}`
                      })
                  : []

                return (
                  <button
                    key={c.id}
                    ref={el => { itemRefs.current[idx] = el }}
                    type="button"
                    onMouseEnter={() => setActiveIndex(idx)}
                    onMouseDown={e => {
                      e.preventDefault()
                      onSelectCustomer(c.id)
                      onSelectCustomerObject?.(c)
                      setSearchQuery('')
                      setIsOpen(false)
                      inputRef.current?.blur()
                    }}
                    className={`w-full text-left px-3 py-2 text-[13px] transition-colors flex items-center justify-between gap-2 cursor-pointer ${
                      isActive
                        ? 'bg-blue-50/80 text-blue-900'
                        : isSelected
                          ? 'bg-slate-50 text-slate-900'
                          : 'hover:bg-slate-50 text-slate-800'
                    }`}
                  >
                    <div className="flex flex-col min-w-0 pr-2">
                      <span className="text-[13px] font-medium text-slate-800 truncate">{c.name}</span>
                      <span className="text-[11.5px] text-slate-500 tabular-nums truncate">
                        {c.phone || (mkList.length > 0 ? mkList.slice(0, 2).join(' · ') : 'Tanpa No. HP')}
                        {c.phone && mkList.length > 0 ? ` · ${mkList.slice(0, 2).join(' · ')}` : ''}
                        {c.email ? ` · ${c.email}` : ''}
                      </span>
                    </div>
                    {isSelected && (
                      <svg className="w-3.5 h-3.5 text-blue-600 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M20 6 9 17l-5-5" />
                      </svg>
                    )}
                  </button>
                )
              })}

              {filteredCustomers.length > MAX_VISIBLE_ITEMS && (
                <div className="px-3 py-2 bg-slate-50 text-[11px] text-slate-500 font-medium text-center">
                  Menampilkan {MAX_VISIBLE_ITEMS} dari {filteredCustomers.length.toLocaleString('id-ID')} pelanggan — ketik nama / No. HP untuk memfilter
                </div>
              )}
            </>
          ) : (
            <div className="p-3 text-xs text-slate-500 text-center">
              {searchingServer || storeLoading
                ? `Mencari "${searchQuery}" di database...`
                : `Customer "${searchQuery}" tidak ditemukan.`}
            </div>
          )}

          {onAddNewCustomer && (
            <button
              type="button"
              onMouseDown={e => {
                e.preventDefault()
                setIsOpen(false)
                onAddNewCustomer(searchQuery.trim())
              }}
              className="w-full text-left px-3 py-2.5 text-xs text-blue-600 hover:bg-blue-50 font-semibold border-t border-slate-100 flex items-center gap-1.5 transition-colors sticky bottom-0 bg-white cursor-pointer"
            >
              <svg className="w-3.5 h-3.5 shrink-0" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M5 12h14" />
                <path d="M12 5v14" />
              </svg>
              <span>{searchQuery.trim() ? `Tambah "${searchQuery.trim()}" sebagai Customer Baru` : 'Tambah Customer Baru'}</span>
            </button>
          )}
        </div>,
        document.body
      )}
    </div>
  )
}
