"use client"

import { useState, useEffect, useRef, useMemo } from 'react'
import {
  useContactDirectory,
  matchesContactQuery,
  notifyContactDirectoryUpdate,
  type ContactDirectoryItem,
  type ContactRoleFilter
} from '@/lib/contactDirectoryStore'

interface ContactSelectComboboxProps {
  businessId?: string | null
  role?: ContactRoleFilter
  selectedContactId: string
  onSelectContact: (contactId: string) => void
  onSelectContactObject?: (contact: ContactDirectoryItem | null) => void
  onAddNewContact?: (query?: string) => void
  enableCrossRolePromote?: boolean
  disabled?: boolean
  placeholder?: string
}

const MAX_VISIBLE_ITEMS = 50

export function ContactSelectCombobox({
  businessId,
  role = 'all',
  selectedContactId,
  onSelectContact,
  onSelectContactObject,
  onAddNewContact,
  enableCrossRolePromote = false,
  disabled = false,
  placeholder = 'Cari & pilih kontak (ketik nama / no. HP 08... atau 628... / NPWP)...'
}: ContactSelectComboboxProps) {
  const [isOpen, setIsOpen] = useState(false)
  const [searchQuery, setSearchQuery] = useState('')
  const [searchingServer, setSearchingServer] = useState(false)
  const [promotingId, setPromotingId] = useState<string | null>(null)
  const containerRef = useRef<HTMLDivElement>(null)

  const { contacts, loading, searchServer } = useContactDirectory({
    businessId,
    role,
    includeContactId: selectedContactId || null
  })

  // Optional cross-role directory (only loaded when enableCrossRolePromote is enabled and role === 'vendor')
  const { contacts: allContacts } = useContactDirectory({
    businessId: enableCrossRolePromote && role === 'vendor' ? businessId : null,
    role: 'all'
  })

  const selectedContact = useMemo(
    () => contacts.find(c => c.id === selectedContactId) || null,
    [contacts, selectedContactId]
  )

  useEffect(() => {
    if (selectedContact) {
      setSearchQuery('')
    }
  }, [selectedContact])

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setIsOpen(false)
      }
    }
    document.addEventListener('mousedown', handleClickOutside)
    return () => document.removeEventListener('mousedown', handleClickOutside)
  }, [])

  const filteredContacts = useMemo(() => {
    const q = searchQuery.trim()
    if (!q) return contacts
    return contacts.filter(c => matchesContactQuery(c, q))
  }, [contacts, searchQuery])

  const crossRoleMatches = useMemo(() => {
    const q = searchQuery.trim()
    if (!enableCrossRolePromote || role !== 'vendor' || q.length < 2) return []
    return allContacts
      .filter(c => !c.is_vendor && matchesContactQuery(c, q))
      .slice(0, 5)
  }, [enableCrossRolePromote, role, allContacts, searchQuery])

  // Debounced hybrid server search fallback
  useEffect(() => {
    if (!isOpen || !businessId) return
    const q = searchQuery.trim()
    if (q.length < 2 || filteredContacts.length >= 5) return

    let cancelled = false
    const timer = setTimeout(async () => {
      setSearchingServer(true)
      try {
        await searchServer(q)
      } finally {
        if (!cancelled) setSearchingServer(false)
      }
    }, 250)

    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [isOpen, businessId, searchQuery, filteredContacts.length, searchServer])

  const visibleContacts = useMemo(
    () => filteredContacts.slice(0, MAX_VISIBLE_ITEMS),
    [filteredContacts]
  )

  const handlePromoteAndSelect = async (contact: ContactDirectoryItem) => {
    const targetBizId = businessId || contact.business_id
    if (!targetBizId) return
    setPromotingId(contact.id)
    try {
      const res = await fetch(`/api/contacts/${contact.id}/promote`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-business-id': targetBizId
        },
        body: JSON.stringify({
          business_id: targetBizId,
          role: 'vendor'
        })
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json?.error || 'Gagal mengaktifkan peran Pemasok')
      const updated = json.contact as ContactDirectoryItem
      notifyContactDirectoryUpdate(updated, 'upsert', targetBizId)
      onSelectContact(updated.id)
      onSelectContactObject?.(updated)
      setSearchQuery('')
      setIsOpen(false)
    } catch (err) {
      console.error('[ContactSelectCombobox] Promote error:', err)
    } finally {
      setPromotingId(null)
    }
  }

  return (
    <div className="relative w-full" ref={containerRef}>
      <div className="relative flex items-center">
        <input
          type="text"
          disabled={disabled}
          placeholder={placeholder}
          value={isOpen ? searchQuery : (selectedContact ? selectedContact.name : searchQuery)}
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
          className="w-full p-2.5 pr-14 text-xs font-semibold rounded-lg border border-gray-300 bg-white text-gray-800 disabled:bg-gray-50 focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 outline-none transition-all"
        />

        <div className="absolute right-2 flex items-center gap-1">
          {selectedContactId && !disabled && (
            <button
              type="button"
              onClick={e => {
                e.stopPropagation()
                onSelectContact('')
                onSelectContactObject?.(null)
                setSearchQuery('')
                setIsOpen(false)
              }}
              className="p-1 text-xs text-gray-400 hover:text-red-600 font-bold transition-colors cursor-pointer"
              title="Hapus pilihan kontak"
            >
              ✕
            </button>
          )}
          <button
            type="button"
            disabled={disabled}
            onClick={() => !disabled && setIsOpen(v => !v)}
            className="p-1 text-xs text-gray-400 hover:text-gray-600 cursor-pointer"
          >
            {isOpen ? '▲' : '▼'}
          </button>
        </div>
      </div>

      {isOpen && !disabled && (
        <div className="absolute left-0 right-0 mt-1 max-h-72 overflow-y-auto bg-white border border-gray-200 rounded-lg shadow-lg z-50 divide-y divide-gray-100">
          {loading && contacts.length === 0 ? (
            <div className="p-3 text-center text-xs text-gray-400 font-medium">
              Memuat direktori kontak...
            </div>
          ) : visibleContacts.length > 0 ? (
            <>
              {visibleContacts.map(c => {
                const isSelected = c.id === selectedContactId
                return (
                  <button
                    key={c.id}
                    type="button"
                    onClick={() => {
                      onSelectContact(c.id)
                      onSelectContactObject?.(c)
                      setSearchQuery('')
                      setIsOpen(false)
                    }}
                    className={`w-full text-left px-3 py-2 text-xs transition-colors flex items-center justify-between gap-2 cursor-pointer ${
                      isSelected ? 'bg-blue-50 text-blue-800 font-bold' : 'hover:bg-gray-50 text-gray-700'
                    }`}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="font-bold truncate">{c.name}</span>
                        {c.is_customer && (
                          <span className="px-1.5 py-0.5 rounded bg-blue-100 text-blue-700 text-[9px] font-extrabold">
                            Pelanggan
                          </span>
                        )}
                        {c.is_vendor && (
                          <span className="px-1.5 py-0.5 rounded bg-amber-100 text-amber-700 text-[9px] font-extrabold">
                            Pemasok
                          </span>
                        )}
                      </div>
                      {(c.phone || c.email) && (
                        <div className="text-[10px] text-gray-400 mt-0.5 truncate">
                          {c.phone ? `HP: ${c.phone}` : ''}
                          {c.phone && c.email ? ' • ' : ''}
                          {c.email || ''}
                        </div>
                      )}
                    </div>
                    {isSelected && <span className="text-blue-600 text-[10px] shrink-0">✓</span>}
                  </button>
                )
              })}
              {filteredContacts.length > MAX_VISIBLE_ITEMS && (
                <div className="px-3 py-1.5 bg-gray-50 text-[10px] font-medium text-gray-500 text-center">
                  Menampilkan {MAX_VISIBLE_ITEMS} dari {filteredContacts.length} kontak — ketik nama / No. HP untuk memfilter
                </div>
              )}
            </>
          ) : (
            <div className="p-3 text-center text-xs text-gray-400 font-medium">
              {searchingServer
                ? 'Mencari di server...'
                : searchQuery
                  ? `Tidak ada kontak yang cocok dengan "${searchQuery}"`
                  : 'Belum ada kontak terdaftar'}
            </div>
          )}

          {crossRoleMatches.length > 0 && (
            <div className="bg-amber-50/70 p-2 space-y-1">
              <div className="px-1 text-[10px] font-extrabold uppercase text-amber-800">
                Ditemukan di Pelanggan — Pilih &amp; Jadikan Pemasok:
              </div>
              {crossRoleMatches.map(c => (
                <button
                  key={`promote-${c.id}`}
                  type="button"
                  disabled={promotingId === c.id}
                  onClick={() => handlePromoteAndSelect(c)}
                  className="w-full text-left px-2.5 py-1.5 rounded-md bg-white hover:bg-amber-100/70 border border-amber-200 text-xs flex items-center justify-between gap-2 cursor-pointer"
                >
                  <div className="min-w-0">
                    <div className="font-bold text-slate-900 truncate">{c.name}</div>
                    {c.phone && <div className="text-[10px] text-slate-500">{c.phone}</div>}
                  </div>
                  <span className="shrink-0 text-[10px] font-extrabold text-amber-700">
                    {promotingId === c.id ? 'Mengaktifkan...' : '+ Jadikan Pemasok'}
                  </span>
                </button>
              ))}
            </div>
          )}

          {onAddNewContact && (
            <button
              type="button"
              onClick={() => {
                setIsOpen(false)
                onAddNewContact(searchQuery.trim())
              }}
              className="w-full text-left px-3 py-2.5 text-xs font-extrabold text-blue-600 hover:bg-blue-50 transition-colors flex items-center gap-1.5 cursor-pointer"
            >
              <span>➕</span>
              <span>Tambah Kontak Baru {searchQuery.trim() ? `"${searchQuery.trim()}"` : ''}</span>
            </button>
          )}
        </div>
      )}
    </div>
  )
}

