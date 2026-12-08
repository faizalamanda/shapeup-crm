"use client"

import { useState, useMemo } from 'react'
import { PageLayout } from '@/components/ui/PageLayout'
import { useUserContext } from '@/components/UserContext'
import {
  useContactDirectory,
  matchesContactQuery,
  type ContactDirectoryItem
} from '@/lib/contactDirectoryStore'
import { ContactFormModal } from './components/ContactFormModal'
import { ContactDetailModal } from './components/ContactDetailModal'

type RoleTab = 'all' | 'customer' | 'vendor' | 'dual' | 'archived'
type TypeFilter = 'all' | 'individual' | 'company'
type SortOption = 'name_asc' | 'name_desc' | 'newest'

const PAGE_SIZE = 50

export default function ContactsPage() {
  const { activeBusiness, bizLoading } = useUserContext()
  const businessId = activeBusiness?.id || ''

  const [roleTab, setRoleTab] = useState<RoleTab>('all')
  const [typeFilter, setTypeFilter] = useState<TypeFilter>('all')
  const [sortOption, setSortOption] = useState<SortOption>('name_asc')
  const [searchQuery, setSearchQuery] = useState('')
  const [page, setPage] = useState(1)

  // Modals
  const [formModalOpen, setFormModalOpen] = useState(false)
  const [editingContact, setEditingContact] = useState<ContactDirectoryItem | null>(null)
  const [detailModalOpen, setDetailModalOpen] = useState(false)
  const [selectedContact, setSelectedContact] = useState<ContactDirectoryItem | null>(null)

  const {
    contacts,
    loading,
    error,
    access,
    refresh
  } = useContactDirectory({
    businessId,
    role: 'all',
    includeArchived: true
  })

  const canCustomer = access ? access.canViewCustomers : true
  const canVendor = access ? access.canViewVendors : true

  // KPI Counts (active contacts only)
  const stats = useMemo(() => {
    let activeTotal = 0
    let customerCount = 0
    let vendorCount = 0
    let dualCount = 0
    let archivedCount = 0

    for (const c of contacts) {
      if (c.archived_at) {
        archivedCount += 1
        continue
      }
      activeTotal += 1
      if (c.is_customer) customerCount += 1
      if (c.is_vendor) vendorCount += 1
      if (c.is_customer && c.is_vendor) dualCount += 1
    }

    return { activeTotal, customerCount, vendorCount, dualCount, archivedCount }
  }, [contacts])

  // Filtered & Sorted list
  const filteredContacts = useMemo(() => {
    const q = searchQuery.trim()
    const filtered = contacts.filter(c => {
      if (roleTab === 'archived') {
        if (!c.archived_at) return false
      } else {
        if (c.archived_at) return false
        if (roleTab === 'customer' && !c.is_customer) return false
        if (roleTab === 'vendor' && !c.is_vendor) return false
        if (roleTab === 'dual' && !(c.is_customer && c.is_vendor)) return false
      }

      if (typeFilter !== 'all' && c.contact_type !== typeFilter) return false
      if (q && !matchesContactQuery(c, q)) return false
      return true
    })

    return [...filtered].sort((a, b) => {
      if (sortOption === 'name_desc') {
        return (b.name || '').localeCompare(a.name || '', 'id', { sensitivity: 'base' })
      }
      if (sortOption === 'newest') {
        const ta = a.created_at ? new Date(a.created_at).getTime() : 0
        const tb = b.created_at ? new Date(b.created_at).getTime() : 0
        return tb - ta
      }
      return (a.name || '').localeCompare(b.name || '', 'id', { sensitivity: 'base' })
    })
  }, [contacts, roleTab, typeFilter, searchQuery, sortOption])

  const totalPages = Math.max(1, Math.ceil(filteredContacts.length / PAGE_SIZE))
  const currentPage = Math.min(page, totalPages)
  const pagedContacts = useMemo(() => {
    const start = (currentPage - 1) * PAGE_SIZE
    return filteredContacts.slice(start, start + PAGE_SIZE)
  }, [filteredContacts, currentPage])

  const openAddModal = () => {
    setEditingContact(null)
    setFormModalOpen(true)
  }

  const openEditModal = (c: ContactDirectoryItem) => {
    setEditingContact(c)
    setFormModalOpen(true)
  }

  const openDetailModal = (c: ContactDirectoryItem) => {
    setSelectedContact(c)
    setDetailModalOpen(true)
  }

  const roleTabItems: Array<{ id: RoleTab; label: string; count: number; show: boolean }> = [
    { id: 'all', label: 'Semua Aktif', count: stats.activeTotal, show: true },
    { id: 'customer', label: 'Pelanggan', count: stats.customerCount, show: canCustomer },
    { id: 'vendor', label: 'Pemasok', count: stats.vendorCount, show: canVendor },
    { id: 'dual', label: 'Mitra Keduanya', count: stats.dualCount, show: canCustomer && canVendor },
    { id: 'archived', label: 'Diarsipkan', count: stats.archivedCount, show: true }
  ]

  return (
    <PageLayout
      width="xl"
      eyebrow={
        <span className="inline-flex items-center gap-2">
          <span className="px-2 py-0.5 rounded-full bg-blue-50 text-blue-700 border border-blue-200 text-[10px] font-extrabold uppercase tracking-wider">
            Unified Contacts • Beta
          </span>
          {activeBusiness?.name && (
            <span className="px-2 py-0.5 rounded-full bg-amber-50 text-amber-800 border border-amber-200 text-[10px] font-extrabold uppercase tracking-wider">
              {activeBusiness.name}
            </span>
          )}
        </span>
      }
      title="Direktori Kontak Terpadu"
      description="Kelola Pelanggan, Pemasok/Vendor, dan mitra peran ganda dalam satu tempat yang tersinkron otomatis."
      actions={
        <>
          <button
            type="button"
            onClick={() => refresh()}
            disabled={loading || !businessId}
            className="px-3.5 py-2.5 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 text-xs font-bold transition-colors cursor-pointer disabled:opacity-50"
          >
            {loading ? 'Menyinkronkan...' : '↻ Sinkron'}
          </button>
          <button
            type="button"
            onClick={openAddModal}
            disabled={!businessId}
            className="px-4 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-extrabold shadow-xs transition-colors cursor-pointer disabled:opacity-50"
          >
            + Tambah Kontak
          </button>
        </>
      }
    >
      <div className="w-full max-w-full min-w-0 space-y-5">
        {/* Access Error Banner */}
        {error && (
          <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs font-semibold text-rose-700">
            {error}
          </div>
        )}

        {/* KPI Cards Row (Responsive 1 -> 2 -> 4 columns with min-w-0 & tabular-nums) */}
        <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-4">
          <div className="rounded-xl border border-slate-200/90 bg-white p-4 shadow-2xs min-w-0 overflow-hidden">
            <div className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
              Total Kontak Aktif
            </div>
            <div className="text-xl 2xl:text-2xl font-extrabold text-slate-900 tabular-nums truncate mt-1">
              {stats.activeTotal.toLocaleString('id-ID')}
            </div>
            <div className="text-[11px] text-slate-400 mt-1 truncate">
              {stats.archivedCount} diarsipkan
            </div>
          </div>

          {canCustomer && (
            <div className="rounded-xl border border-blue-200/80 bg-white p-4 shadow-2xs min-w-0 overflow-hidden">
              <div className="text-[11px] font-bold uppercase tracking-wider text-blue-700">
                Pelanggan (Customer)
              </div>
              <div className="text-xl 2xl:text-2xl font-extrabold text-blue-700 tabular-nums truncate mt-1">
                {stats.customerCount.toLocaleString('id-ID')}
              </div>
              <div className="text-[11px] text-slate-400 mt-1 truncate">
                Sinkron dengan POS &amp; Invoice
              </div>
            </div>
          )}

          {canVendor && (
            <div className="rounded-xl border border-amber-200/80 bg-white p-4 shadow-2xs min-w-0 overflow-hidden">
              <div className="text-[11px] font-bold uppercase tracking-wider text-amber-700">
                Pemasok (Vendor)
              </div>
              <div className="text-xl 2xl:text-2xl font-extrabold text-amber-700 tabular-nums truncate mt-1">
                {stats.vendorCount.toLocaleString('id-ID')}
              </div>
              <div className="text-[11px] text-slate-400 mt-1 truncate">
                Sinkron dengan Pembelian
              </div>
            </div>
          )}

          {canCustomer && canVendor && (
            <div className="rounded-xl border border-emerald-200/80 bg-white p-4 shadow-2xs min-w-0 overflow-hidden">
              <div className="text-[11px] font-bold uppercase tracking-wider text-emerald-700">
                Mitra Peran Ganda
              </div>
              <div className="text-xl 2xl:text-2xl font-extrabold text-emerald-700 tabular-nums truncate mt-1">
                {stats.dualCount.toLocaleString('id-ID')}
              </div>
              <div className="text-[11px] text-slate-400 mt-1 truncate">
                Pelanggan sekaligus Pemasok
              </div>
            </div>
          )}
        </div>

        {/* 2-Row Toolbar (Prevents tab squeezing on 1280px screens) */}
        <div className="rounded-xl border border-slate-200/90 bg-white p-4 shadow-2xs space-y-3 min-w-0">
          {/* Row 1: Role Tabs */}
          <div className="flex items-center gap-2 overflow-x-auto no-scrollbar pb-1">
            {roleTabItems
              .filter(t => t.show)
              .map(tab => {
                const active = roleTab === tab.id
                return (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => {
                      setRoleTab(tab.id)
                      setPage(1)
                    }}
                    className={`shrink-0 min-h-[38px] px-3.5 py-1.5 rounded-xl text-xs font-extrabold border transition-colors cursor-pointer flex items-center gap-2 ${
                      active
                        ? 'bg-slate-900 text-white border-slate-900'
                        : 'bg-slate-50 text-slate-600 border-slate-200 hover:bg-slate-100'
                    }`}
                  >
                    <span>{tab.label}</span>
                    <span
                      className={`px-1.5 py-0.5 rounded-full text-[10px] tabular-nums ${
                        active ? 'bg-white/20 text-white' : 'bg-white text-slate-700 border border-slate-200'
                      }`}
                    >
                      {tab.count}
                    </span>
                  </button>
                )
              })}
          </div>

          {/* Row 2: Search + Filters */}
          <div className="flex flex-wrap items-center gap-3">
            <div className="relative flex-1 min-w-[220px]">
              <input
                type="text"
                value={searchQuery}
                onChange={e => {
                  setSearchQuery(e.target.value)
                  setPage(1)
                }}
                placeholder="Cari nama, No. HP (08... / 628...), email, NPWP, tag, atau akun marketplace..."
                className="w-full px-3.5 py-2.5 pl-9 rounded-xl border border-slate-300 text-xs font-semibold text-slate-900 focus:border-blue-500 focus:ring-2 focus:ring-blue-500/20 outline-none"
              />
              <span className="absolute left-3 top-2.5 text-slate-400 text-xs">🔍</span>
            </div>

            <select
              value={typeFilter}
              onChange={e => {
                setTypeFilter(e.target.value as TypeFilter)
                setPage(1)
              }}
              className="px-3 py-2.5 rounded-xl border border-slate-300 bg-white text-xs font-bold text-slate-700 outline-none"
            >
              <option value="all">Semua Entitas</option>
              <option value="individual">Perorangan</option>
              <option value="company">Perusahaan</option>
            </select>

            <select
              value={sortOption}
              onChange={e => {
                setSortOption(e.target.value as SortOption)
                setPage(1)
              }}
              className="px-3 py-2.5 rounded-xl border border-slate-300 bg-white text-xs font-bold text-slate-700 outline-none"
            >
              <option value="name_asc">Urut: Nama (A–Z)</option>
              <option value="name_desc">Urut: Nama (Z–A)</option>
              <option value="newest">Urut: Terbaru</option>
            </select>
          </div>
        </div>

        {/* List Content */}
        {bizLoading || (loading && contacts.length === 0) ? (
          <div className="rounded-xl border border-slate-200 bg-white p-10 text-center text-xs font-bold text-slate-400 uppercase tracking-widest">
            Memuat direktori kontak...
          </div>
        ) : pagedContacts.length === 0 ? (
          <div className="rounded-xl border border-slate-200 bg-white p-12 text-center shadow-2xs space-y-2">
            <div className="text-3xl">📇</div>
            <h3 className="text-sm font-extrabold text-slate-900 uppercase tracking-wide">
              {searchQuery ? 'Tidak ada kontak yang cocok' : 'Belum ada kontak pada filter ini'}
            </h3>
            <p className="text-xs text-slate-500 max-w-md mx-auto">
              {searchQuery
                ? `Coba kata kunci lain atau ubah filter peran di atas.`
                : `Tambahkan kontak baru atau ubah tab untuk melihat daftar Pelanggan dan Pemasok.`}
            </p>
          </div>
        ) : (
          <>
            {/* Desktop Table */}
            <div className="hidden md:block rounded-xl border border-slate-200/90 bg-white shadow-2xs overflow-hidden">
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead className="bg-slate-50 border-b border-slate-200 text-[10px] font-extrabold uppercase tracking-wider text-slate-500">
                    <tr>
                      <th className="py-3.5 px-5">Nama &amp; Peran</th>
                      <th className="py-3.5 px-4">Kontak (HP / Email)</th>
                      <th className="py-3.5 px-4">Info Bisnis / Termin</th>
                      <th className="py-3.5 px-5 text-right">Aksi</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 text-xs">
                    {pagedContacts.map(c => {
                      const waNum = c.phone ? c.phone.replace(/\D/g, '') : ''
                      return (
                        <tr
                          key={c.id}
                          onClick={() => openDetailModal(c)}
                          className="hover:bg-slate-50/80 transition-colors cursor-pointer"
                        >
                          <td className="py-3.5 px-5">
                            <div className="flex items-center gap-2 flex-wrap">
                              <span className="font-extrabold text-slate-900">{c.name}</span>
                              {c.contact_type === 'company' && (
                                <span className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 text-[10px] font-bold">
                                  PT/Toko
                                </span>
                              )}
                              {c.is_customer && (
                                <span className="px-2 py-0.5 rounded-full bg-blue-50 border border-blue-200 text-blue-700 text-[10px] font-extrabold">
                                  Pelanggan
                                </span>
                              )}
                              {c.is_vendor && (
                                <span className="px-2 py-0.5 rounded-full bg-amber-50 border border-amber-200 text-amber-800 text-[10px] font-extrabold">
                                  Pemasok
                                </span>
                              )}
                              {c.archived_at && (
                                <span className="px-2 py-0.5 rounded-full bg-slate-200 text-slate-700 text-[10px] font-extrabold">
                                  Arsip
                                </span>
                              )}
                            </div>
                            {c.address_text && (
                              <div className="text-[11px] text-slate-400 mt-1 line-clamp-1">
                                {c.address_text}
                              </div>
                            )}
                          </td>
                          <td className="py-3.5 px-4">
                            <div className="font-bold text-slate-800">{c.phone || '-'}</div>
                            {c.email && (
                              <div className="text-[11px] text-slate-400 mt-0.5">{c.email}</div>
                            )}
                          </td>
                          <td className="py-3.5 px-4">
                            <div className="flex flex-wrap items-center gap-1.5">
                              {c.is_customer && (
                                <span className="px-2 py-0.5 rounded bg-slate-100 text-slate-700 text-[10px] font-bold">
                                  {c.category || 'General'}
                                </span>
                              )}
                              {c.is_vendor && canVendor && (
                                <span className="px-2 py-0.5 rounded bg-amber-50 text-amber-800 text-[10px] font-bold">
                                  {c.payment_terms_days > 0 ? `NET ${c.payment_terms_days}` : 'Tunai'}
                                </span>
                              )}
                              {c.is_vendor && canVendor && c.tax_id && (
                                <span className="text-[10px] text-slate-500 font-semibold">
                                  NPWP: {c.tax_id}
                                </span>
                              )}
                            </div>
                          </td>
                          <td
                            className="py-3.5 px-5 text-right"
                            onClick={e => e.stopPropagation()}
                          >
                            <div className="inline-flex items-center gap-1.5">
                              <button
                                type="button"
                                onClick={() => openDetailModal(c)}
                                className="px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-[11px] font-bold text-slate-700 cursor-pointer"
                              >
                                Detail 360°
                              </button>
                              <button
                                type="button"
                                onClick={() => openEditModal(c)}
                                className="px-2.5 py-1.5 rounded-lg border border-blue-200 bg-blue-50 hover:bg-blue-100 text-[11px] font-bold text-blue-700 cursor-pointer"
                              >
                                Edit
                              </button>
                              {waNum && (
                                <a
                                  href={`https://wa.me/${waNum}`}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="px-2.5 py-1.5 rounded-lg bg-emerald-50 border border-emerald-200 hover:bg-emerald-100 text-[11px] font-bold text-emerald-700"
                                >
                                  WA
                                </a>
                              )}
                            </div>
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Mobile Interactive Cards */}
            <div className="block md:hidden space-y-3">
              {pagedContacts.map(c => {
                const waNum = c.phone ? c.phone.replace(/\D/g, '') : ''
                return (
                  <div
                    key={c.id}
                    className="rounded-xl border border-slate-200 bg-white p-4 shadow-2xs space-y-3"
                  >
                    <div
                      onClick={() => openDetailModal(c)}
                      className="space-y-1.5 cursor-pointer"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="font-extrabold text-sm text-slate-900 break-words">
                          {c.name}
                        </div>
                        <div className="flex flex-wrap justify-end gap-1 shrink-0">
                          {c.is_customer && (
                            <span className="px-2 py-0.5 rounded-full bg-blue-50 border border-blue-200 text-blue-700 text-[10px] font-extrabold">
                              Pelanggan
                            </span>
                          )}
                          {c.is_vendor && (
                            <span className="px-2 py-0.5 rounded-full bg-amber-50 border border-amber-200 text-amber-800 text-[10px] font-extrabold">
                              Pemasok
                            </span>
                          )}
                        </div>
                      </div>
                      <div className="text-xs font-semibold text-slate-600">
                        {c.phone || 'Tanpa No. HP'}{c.email ? ` • ${c.email}` : ''}
                      </div>
                      {c.address_text && (
                        <div className="text-[11px] text-slate-400 line-clamp-2">
                          {c.address_text}
                        </div>
                      )}
                    </div>

                    <div className="grid grid-cols-3 gap-2 pt-2 border-t border-slate-100">
                      <button
                        type="button"
                        onClick={() => openDetailModal(c)}
                        className="min-h-[42px] rounded-xl border border-slate-200 bg-slate-50 text-xs font-bold text-slate-800 cursor-pointer"
                      >
                        Detail
                      </button>
                      <button
                        type="button"
                        onClick={() => openEditModal(c)}
                        className="min-h-[42px] rounded-xl border border-blue-200 bg-blue-50 text-xs font-bold text-blue-700 cursor-pointer"
                      >
                        Edit
                      </button>
                      {waNum ? (
                        <a
                          href={`https://wa.me/${waNum}`}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="min-h-[42px] rounded-xl bg-emerald-600 text-white text-xs font-extrabold flex items-center justify-center"
                        >
                          WhatsApp
                        </a>
                      ) : (
                        <button
                          type="button"
                          disabled
                          className="min-h-[42px] rounded-xl bg-slate-100 text-slate-400 text-xs font-bold"
                        >
                          No WA
                        </button>
                      )}
                    </div>
                  </div>
                )
              })}
            </div>

            {/* Pagination Footer */}
            {totalPages > 1 && (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white px-4 py-3 text-xs">
                <div className="text-slate-500 font-semibold">
                  Menampilkan {(currentPage - 1) * PAGE_SIZE + 1}–
                  {Math.min(currentPage * PAGE_SIZE, filteredContacts.length)} dari{' '}
                  {filteredContacts.length.toLocaleString('id-ID')} kontak
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={currentPage <= 1}
                    onClick={() => setPage(p => Math.max(1, p - 1))}
                    className="px-3 py-1.5 rounded-lg border border-slate-300 bg-white font-bold text-slate-700 disabled:opacity-40 cursor-pointer"
                  >
                    ‹ Sebelumnya
                  </button>
                  <span className="font-extrabold text-slate-800 tabular-nums">
                    {currentPage} / {totalPages}
                  </span>
                  <button
                    type="button"
                    disabled={currentPage >= totalPages}
                    onClick={() => setPage(p => Math.min(totalPages, p + 1))}
                    className="px-3 py-1.5 rounded-lg border border-slate-300 bg-white font-bold text-slate-700 disabled:opacity-40 cursor-pointer"
                  >
                    Berikutnya ›
                  </button>
                </div>
              </div>
            )}
          </>
        )}
      </div>

      {/* Add / Edit Modal */}
      {businessId && (
        <ContactFormModal
          isOpen={formModalOpen}
          onClose={() => setFormModalOpen(false)}
          businessId={businessId}
          initialContact={editingContact}
          defaultRole={roleTab === 'vendor' ? 'vendor' : roleTab === 'dual' ? 'dual' : 'customer'}
          access={access}
          onSaved={saved => {
            if (selectedContact?.id === saved.id) {
              setSelectedContact(saved)
            }
          }}
        />
      )}

      {/* Detail 360 Modal */}
      {businessId && (
        <ContactDetailModal
          isOpen={detailModalOpen}
          onClose={() => setDetailModalOpen(false)}
          businessId={businessId}
          contact={selectedContact}
          access={access}
          onEdit={openEditModal}
          onUpdated={updated => setSelectedContact(updated)}
        />
      )}
    </PageLayout>
  )
}

