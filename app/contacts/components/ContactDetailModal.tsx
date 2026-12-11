"use client"

import { useState, useEffect, useRef } from 'react'
import { FullScreenModal } from '@/components/ui/FullScreenModal'
import { useModalBackHandler } from '@/hooks/useModalBackHandler'
import {
  type ContactDirectoryItem,
  type ContactAccessFlags,
  notifyContactDirectoryUpdate
} from '@/lib/contactDirectoryStore'

interface ContactDetailModalProps {
  isOpen: boolean
  onClose: () => void
  businessId: string
  contact: ContactDirectoryItem | null
  access?: ContactAccessFlags
  onEdit: (contact: ContactDirectoryItem) => void
  onUpdated?: (contact: ContactDirectoryItem) => void
}

interface SummaryData {
  totalOrders: number
  totalSales: number
  arOutstanding: number
  totalPurchases: number
  totalPurchaseAmount: number
  totalExpensesAmount: number
  apOutstanding: number
  netBalance: number
}

function formatIDR(val: number): string {
  return new Intl.NumberFormat('id-ID', {
    style: 'currency',
    currency: 'IDR',
    minimumFractionDigits: 0,
    maximumFractionDigits: 0
  }).format(Math.round(val || 0))
}

function formatDate(raw: string | null | undefined): string {
  if (!raw) return '-'
  const d = new Date(raw)
  if (Number.isNaN(d.getTime())) return String(raw)
  return d.toLocaleDateString('id-ID', { day: '2-digit', month: 'short', year: 'numeric' })
}

export function ContactDetailModal({
  isOpen,
  onClose,
  businessId,
  contact,
  access,
  onEdit,
  onUpdated
}: ContactDetailModalProps) {
  const [activeTab, setActiveTab] = useState<'profile' | 'sales' | 'purchases'>('profile')
  const [loading, setLoading] = useState(false)
  const [detailContact, setDetailContact] = useState<ContactDirectoryItem | null>(contact)
  const [summary, setSummary] = useState<SummaryData | null>(null)
  const [recentOrders, setRecentOrders] = useState<any[]>([])
  const [recentPurchases, setRecentPurchases] = useState<any[]>([])
  const [recentExpenses, setRecentExpenses] = useState<any[]>([])
  const [copiedMsg, setCopiedMsg] = useState('')
  const [confirmArchiveOpen, setConfirmArchiveOpen] = useState(false)
  const [mutating, setMutating] = useState(false)
  const [errorMsg, setErrorMsg] = useState('')

  const prevIsOpenRef = useRef(false)
  const lastFetchedIdRef = useRef<string>('')

  useModalBackHandler(confirmArchiveOpen, () => setConfirmArchiveOpen(false))

  useEffect(() => {
    const isTransitionToOpen = isOpen && !prevIsOpenRef.current
    prevIsOpenRef.current = isOpen
    if (isTransitionToOpen) {
      setActiveTab('profile')
      setConfirmArchiveOpen(false)
      setErrorMsg('')
      setCopiedMsg('')
    }
  }, [isOpen])

  useEffect(() => {
    if (!isOpen || !contact?.id || !businessId) {
      if (!isOpen) lastFetchedIdRef.current = ''
      return
    }

    setDetailContact(contact)
    let cancelled = false
    setLoading(true)
    setErrorMsg('')

    fetch(`/api/contacts/${contact.id}?with_summary=1&business_id=${encodeURIComponent(businessId)}`, {
      headers: { 'x-business-id': businessId }
    })
      .then(async res => {
        const json = await res.json().catch(() => ({}))
        if (!res.ok) throw new Error(json?.error || 'Gagal memuat detail kontak')
        return json
      })
      .then(json => {
        if (cancelled) return
        if (json.contact) setDetailContact(json.contact)
        if (json.summary) setSummary(json.summary)
        setRecentOrders(Array.isArray(json.recentOrders) ? json.recentOrders : [])
        setRecentPurchases(Array.isArray(json.recentPurchases) ? json.recentPurchases : [])
        setRecentExpenses(Array.isArray(json.recentExpenses) ? json.recentExpenses : [])
        lastFetchedIdRef.current = contact.id
      })
      .catch(err => {
        if (!cancelled) setErrorMsg(err?.message || 'Gagal memuat detail')
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })

    return () => {
      cancelled = true
    }
  }, [isOpen, contact, businessId])

  const active = detailContact || contact
  const canCustomer = access ? access.canViewCustomers : true
  const canVendor = access ? access.canViewVendors : true

  const handleCopyText = (val: string, label: string) => {
    if (!val || typeof navigator === 'undefined' || !navigator.clipboard) return
    navigator.clipboard.writeText(val).then(() => {
      setCopiedMsg(`${label} disalin!`)
      setTimeout(() => setCopiedMsg(''), 2000)
    }).catch(() => {})
  }

  const handlePromoteRole = async (targetRole: 'customer' | 'vendor') => {
    if (!active) return
    setMutating(true)
    setErrorMsg('')
    try {
      const res = await fetch(`/api/contacts/${active.id}/promote`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-business-id': businessId
        },
        body: JSON.stringify({ business_id: businessId, role: targetRole })
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json?.error || 'Gagal mengaktifkan peran')
      const updated = json.contact as ContactDirectoryItem
      setDetailContact(updated)
      notifyContactDirectoryUpdate(updated, 'upsert', businessId)
      onUpdated?.(updated)
    } catch (err: any) {
      setErrorMsg(err?.message || 'Gagal mengaktifkan peran')
    } finally {
      setMutating(false)
    }
  }

  const handleToggleArchive = async () => {
    if (!active) return
    setMutating(true)
    setErrorMsg('')
    try {
      const nextArchived = !active.archived_at
      const res = await fetch(`/api/contacts/${active.id}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          'x-business-id': businessId
        },
        body: JSON.stringify({
          business_id: businessId,
          archived: nextArchived
        })
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json?.error || 'Gagal mengubah status arsip')
      const updated = json.contact as ContactDirectoryItem
      setDetailContact(updated)
      notifyContactDirectoryUpdate(updated, 'upsert', businessId)
      onUpdated?.(updated)
      setConfirmArchiveOpen(false)
    } catch (err: any) {
      setErrorMsg(err?.message || 'Gagal memproses arsip kontak')
    } finally {
      setMutating(false)
    }
  }

  const primaryBank = active?.bank_accounts?.find(b => b.is_primary) || active?.bank_accounts?.[0]
  const waNumber = active?.phone ? active.phone.replace(/\D/g, '') : ''

  return (
    <FullScreenModal
      isOpen={isOpen && Boolean(active)}
      onClose={onClose}
      desktopSize="xl"
      title={
        <div className="flex flex-wrap items-center gap-2">
          <span>{active?.name || 'Detail Kontak'}</span>
          {active?.archived_at && (
            <span className="px-2 py-0.5 rounded-full bg-slate-200 text-slate-700 text-[10px] font-extrabold uppercase">
              Diarsipkan
            </span>
          )}
        </div>
      }
      description={
        active
          ? `${active.contact_type === 'company' ? 'Perusahaan' : 'Perorangan'}${active.phone ? ` • ${active.phone}` : ''}${active.email ? ` • ${active.email}` : ''}`
          : ''
      }
      footer={
        active ? (
          <div className="flex flex-wrap items-center justify-between gap-2 w-full">
            <button
              type="button"
              onClick={() => setConfirmArchiveOpen(true)}
              disabled={mutating}
              className="px-3.5 py-2.5 rounded-xl border border-slate-300 bg-white text-xs font-bold text-slate-700 hover:bg-slate-50 cursor-pointer disabled:opacity-50"
            >
              {active.archived_at ? 'Pulihkan Kontak' : 'Arsipkan'}
            </button>
            <div className="flex flex-wrap items-center gap-2">
              {waNumber && (
                <a
                  href={`https://wa.me/${waNumber}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="px-4 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-extrabold transition-colors"
                >
                  Chat WhatsApp
                </a>
              )}
              <button
                type="button"
                onClick={() => {
                  onClose()
                  onEdit(active)
                }}
                className="px-4 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white text-xs font-extrabold cursor-pointer"
              >
                Edit Kontak
              </button>
            </div>
          </div>
        ) : undefined
      }
    >
      {!active ? null : (
        <div className="space-y-4">
          {errorMsg && (
            <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs font-semibold text-rose-700">
              {errorMsg}
            </div>
          )}
          {copiedMsg && (
            <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-2.5 text-xs font-bold text-emerald-700">
              {copiedMsg}
            </div>
          )}

          {/* Responsive 2-Column Layout: Mobile sees Financial Summary first (order-1), Desktop sees Tabs left / Summary right */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
            {/* Summary Sidebar (Mobile Top / Desktop Right) */}
            <div className="order-1 lg:order-2 lg:col-span-4 min-w-0 space-y-4">
              <div className="rounded-xl border border-slate-200 bg-slate-50/80 p-4 space-y-4">
                <div className="flex flex-wrap items-center gap-1.5">
                  {active.is_customer && (
                    <span className="px-2.5 py-1 rounded-full bg-blue-100 text-blue-800 text-[11px] font-extrabold">
                      Pelanggan
                    </span>
                  )}
                  {active.is_vendor && (
                    <span className="px-2.5 py-1 rounded-full bg-amber-100 text-amber-800 text-[11px] font-extrabold">
                      Pemasok
                    </span>
                  )}
                  {active.is_other && (
                    <span className="px-2.5 py-1 rounded-full bg-slate-200 text-slate-800 text-[11px] font-extrabold">
                      Mitra Lainnya
                    </span>
                  )}
                </div>

                {/* AR / AP / Net Cards */}
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-1 gap-2.5">
                  {active.is_customer && canCustomer && (
                    <div className="rounded-xl border border-blue-200/80 bg-white p-3 min-w-0 overflow-hidden">
                      <div className="text-[11px] font-bold text-slate-500">Piutang Aktif (AR)</div>
                      <div
                        className="text-lg font-extrabold text-blue-700 tabular-nums truncate mt-0.5"
                        title={formatIDR(summary?.arOutstanding || 0)}
                      >
                        {loading ? '...' : formatIDR(summary?.arOutstanding || 0)}
                      </div>
                      <div className="text-[11px] text-slate-500 mt-1 tabular-nums truncate">
                        Total Belanja: {loading ? '...' : formatIDR(summary?.totalSales || 0)} ({summary?.totalOrders || 0} order)
                      </div>
                    </div>
                  )}

                  {active.is_vendor && canVendor && (
                    <div className="rounded-xl border border-amber-200/80 bg-white p-3 min-w-0 overflow-hidden">
                      <div className="text-[11px] font-bold text-slate-500">Hutang Aktif (AP)</div>
                      <div
                        className="text-lg font-extrabold text-amber-700 tabular-nums truncate mt-0.5"
                        title={formatIDR(summary?.apOutstanding || 0)}
                      >
                        {loading ? '...' : formatIDR(summary?.apOutstanding || 0)}
                      </div>
                      <div className="text-[11px] text-slate-500 mt-1 tabular-nums truncate">
                        Pembelian: {loading ? '...' : formatIDR(summary?.totalPurchaseAmount || 0)} ({summary?.totalPurchases || 0} PO)
                      </div>
                    </div>
                  )}

                  {active.is_customer && active.is_vendor && canCustomer && canVendor && (
                    <div className="rounded-xl border border-slate-300 bg-white p-3 min-w-0 overflow-hidden">
                      <div className="text-[11px] font-bold text-slate-500">Posisi Bersih (AR - AP)</div>
                      <div
                        className={`text-lg font-extrabold tabular-nums truncate mt-0.5 ${
                          (summary?.netBalance || 0) >= 0 ? 'text-emerald-700' : 'text-rose-700'
                        }`}
                      >
                        {loading ? '...' : formatIDR(summary?.netBalance || 0)}
                      </div>
                    </div>
                  )}
                </div>

                {/* Quick Copy Bank */}
                {active.is_vendor && canVendor && primaryBank?.account_number && (
                  <div className="rounded-xl border border-slate-200 bg-white p-3 space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11px] font-bold text-slate-500">Rekening Utama</span>
                      <button
                        type="button"
                        onClick={() => handleCopyText(primaryBank.account_number, 'No. rekening')}
                        className="text-[11px] font-extrabold text-blue-600 hover:text-blue-800 cursor-pointer"
                      >
                        Salin Rekening
                      </button>
                    </div>
                    <div className="text-xs font-extrabold text-slate-900">
                      {primaryBank.bank_name} • {primaryBank.account_number}
                    </div>
                    {primaryBank.account_holder && (
                      <div className="text-[11px] text-slate-500">a.n. {primaryBank.account_holder}</div>
                    )}
                  </div>
                )}

                {/* Quick Cross-Role Promote Actions */}
                <div className="space-y-2 pt-1">
                  {!active.is_vendor && canVendor && (
                    <button
                      type="button"
                      onClick={() => handlePromoteRole('vendor')}
                      disabled={mutating}
                      className="w-full px-3 py-2 rounded-xl border border-amber-300 bg-amber-50 hover:bg-amber-100 text-amber-800 text-xs font-extrabold transition-colors cursor-pointer disabled:opacity-50"
                    >
                      + Aktifkan Juga Sebagai Pemasok
                    </button>
                  )}
                  {!active.is_customer && canCustomer && (
                    <button
                      type="button"
                      onClick={() => handlePromoteRole('customer')}
                      disabled={mutating}
                      className="w-full px-3 py-2 rounded-xl border border-blue-300 bg-blue-50 hover:bg-blue-100 text-blue-800 text-xs font-extrabold transition-colors cursor-pointer disabled:opacity-50"
                    >
                      + Aktifkan Juga Sebagai Pelanggan
                    </button>
                  )}
                </div>
              </div>
            </div>

            {/* Tabs Content (Mobile Bottom / Desktop Left) */}
            <div className="order-2 lg:order-1 lg:col-span-8 min-w-0 space-y-4">
              {/* Touch-friendly Tab Pills */}
              <div className="flex items-center gap-2 overflow-x-auto no-scrollbar pb-1">
                <button
                  type="button"
                  onClick={() => setActiveTab('profile')}
                  className={`shrink-0 min-h-[40px] px-4 py-2 rounded-xl text-xs font-extrabold border transition-colors cursor-pointer ${
                    activeTab === 'profile'
                      ? 'bg-slate-900 text-white border-slate-900'
                      : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'
                  }`}
                >
                  Profil & Rekening
                </button>
                {active.is_customer && canCustomer && (
                  <button
                    type="button"
                    onClick={() => setActiveTab('sales')}
                    className={`shrink-0 min-h-[40px] px-4 py-2 rounded-xl text-xs font-extrabold border transition-colors cursor-pointer ${
                      activeTab === 'sales'
                        ? 'bg-slate-900 text-white border-slate-900'
                        : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'
                    }`}
                  >
                    Penjualan ({recentOrders.length})
                  </button>
                )}
                {active.is_vendor && canVendor && (
                  <button
                    type="button"
                    onClick={() => setActiveTab('purchases')}
                    className={`shrink-0 min-h-[40px] px-4 py-2 rounded-xl text-xs font-extrabold border transition-colors cursor-pointer ${
                      activeTab === 'purchases'
                        ? 'bg-slate-900 text-white border-slate-900'
                        : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'
                    }`}
                  >
                    Pembelian & Biaya ({recentPurchases.length + recentExpenses.length})
                  </button>
                )}
              </div>

              {activeTab === 'profile' && (
                <div className="space-y-4">
                  <div className="rounded-xl border border-slate-200 bg-white p-4 space-y-3">
                    <h4 className="text-xs font-extrabold uppercase tracking-wider text-slate-500">
                      Informasi Kontak
                    </h4>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                      <div>
                        <div className="text-slate-400 font-bold">Telepon / WhatsApp</div>
                        <div className="font-bold text-slate-900 mt-0.5">{active.phone || '-'}</div>
                      </div>
                      <div>
                        <div className="text-slate-400 font-bold">Email</div>
                        <div className="font-bold text-slate-900 mt-0.5 break-all">{active.email || '-'}</div>
                      </div>
                      <div>
                        <div className="text-slate-400 font-bold">Instansi / PIC</div>
                        <div className="font-bold text-slate-900 mt-0.5">
                          {active.metadata?.company || '-'}{active.metadata?.job_title ? ` (${active.metadata.job_title})` : ''}
                        </div>
                      </div>
                      <div>
                        <div className="text-slate-400 font-bold">Kategori</div>
                        <div className="font-bold text-slate-900 mt-0.5">{active.category || 'General'}</div>
                      </div>
                      <div>
                        <div className="text-slate-400 font-bold">NPWP / NIK</div>
                        <div className="font-bold text-slate-900 mt-0.5 tabular-nums break-all">{active.tax_id || '-'}</div>
                      </div>
                      <div className="sm:col-span-2">
                        <div className="text-slate-400 font-bold">Alamat</div>
                        <div className="font-semibold text-slate-800 mt-0.5">{active.address_text || '-'}</div>
                      </div>
                      {active.metadata?.notes && (
                        <div className="sm:col-span-2">
                          <div className="text-slate-400 font-bold">Catatan</div>
                          <div className="font-medium text-slate-700 mt-0.5 whitespace-pre-wrap">
                            {active.metadata.notes}
                          </div>
                        </div>
                      )}
                    </div>
                  </div>

                  {active.is_vendor && canVendor && (
                    <div className="rounded-xl border border-amber-200 bg-amber-50/30 p-4 space-y-3">
                      <h4 className="text-xs font-extrabold uppercase tracking-wider text-amber-800">
                        Termin & Rekening Pemasok
                      </h4>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                        <div>
                          <div className="text-slate-500 font-bold">Termin Pembayaran</div>
                          <div className="font-bold text-slate-900 mt-0.5">
                            {active.payment_terms_days > 0 ? `NET ${active.payment_terms_days} Hari` : 'Tunai / COD'}
                          </div>
                        </div>
                      </div>
                      {active.bank_accounts && active.bank_accounts.length > 0 && (
                        <div className="space-y-2 pt-1">
                          {active.bank_accounts.map((b, i) => (
                            <div
                              key={i}
                              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-200 bg-white px-3 py-2 text-xs"
                            >
                              <div>
                                <span className="font-extrabold text-slate-900">{b.bank_name}</span>{' '}
                                <span className="font-mono font-bold text-slate-700">{b.account_number}</span>
                                {b.account_holder && (
                                  <span className="text-slate-500"> — a.n. {b.account_holder}</span>
                                )}
                              </div>
                              {b.account_number && (
                                <button
                                  type="button"
                                  onClick={() => handleCopyText(b.account_number, 'No. rekening')}
                                  className="text-[11px] font-extrabold text-blue-600 hover:text-blue-800 cursor-pointer"
                                >
                                  Salin
                                </button>
                              )}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}

              {activeTab === 'sales' && (
                <div className="rounded-xl border border-slate-200 bg-white overflow-hidden">
                  {recentOrders.length === 0 ? (
                    <div className="p-8 text-center text-xs text-slate-500">
                      Belum ada riwayat order / invoice untuk pelanggan ini.
                    </div>
                  ) : (
                    <div className="overflow-x-auto">
                      <table className="w-full min-w-[540px] text-left text-xs">
                        <thead className="bg-slate-50 border-b border-slate-200 text-slate-500 font-bold uppercase text-[10px]">
                          <tr>
                            <th className="py-3 px-4">No. Order</th>
                            <th className="py-3 px-4">Tanggal</th>
                            <th className="py-3 px-4">Status</th>
                            <th className="py-3 px-4 text-right">Total</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {recentOrders.map(o => (
                            <tr key={o.id} className="hover:bg-slate-50/70">
                              <td className="py-3 px-4 font-bold text-slate-900">
                                {o.order_number || o.id.slice(0, 8)}
                                {o.source_platform && (
                                  <span className="ml-1.5 text-[10px] text-slate-400 font-normal">
                                    ({o.source_platform})
                                  </span>
                                )}
                              </td>
                              <td className="py-3 px-4 text-slate-600">{formatDate(o.order_date)}</td>
                              <td className="py-3 px-4">
                                <span className="px-2 py-0.5 rounded-full bg-slate-100 text-slate-700 font-bold text-[10px] uppercase">
                                  {o.status} / {o.payment_status || 'unpaid'}
                                </span>
                              </td>
                              <td className="py-3 px-4 text-right font-extrabold tabular-nums text-slate-900">
                                {formatIDR(Number(o.grand_total || 0))}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  )}
                </div>
              )}

              {activeTab === 'purchases' && (
                <div className="space-y-4">
                  <div className="rounded-xl border border-slate-200 bg-white overflow-hidden">
                    <div className="px-4 py-2.5 bg-slate-50 border-b border-slate-200 text-[11px] font-extrabold uppercase text-slate-600">
                      Riwayat Pembelian Stok ({recentPurchases.length})
                    </div>
                    {recentPurchases.length === 0 ? (
                      <div className="p-6 text-center text-xs text-slate-500">
                        Belum ada tagihan pembelian untuk pemasok ini.
                      </div>
                    ) : (
                      <div className="overflow-x-auto">
                        <table className="w-full min-w-[520px] text-left text-xs">
                          <thead className="border-b border-slate-200 text-slate-500 font-bold uppercase text-[10px]">
                            <tr>
                              <th className="py-2.5 px-4">No. Pembelian</th>
                              <th className="py-2.5 px-4">Tanggal</th>
                              <th className="py-2.5 px-4">Status Bayar</th>
                              <th className="py-2.5 px-4 text-right">Total</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-100">
                            {recentPurchases.map(p => (
                              <tr key={p.id}>
                                <td className="py-2.5 px-4 font-bold text-slate-900">{p.purchase_number}</td>
                                <td className="py-2.5 px-4 text-slate-600">{formatDate(p.date)}</td>
                                <td className="py-2.5 px-4">
                                  <span className="px-2 py-0.5 rounded-full bg-amber-50 text-amber-800 font-bold text-[10px] uppercase">
                                    {p.payment_status}
                                  </span>
                                </td>
                                <td className="py-2.5 px-4 text-right font-extrabold tabular-nums text-slate-900">
                                  {formatIDR(Number(p.grand_total || 0))}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>

                  {recentExpenses.length > 0 && (
                    <div className="rounded-xl border border-slate-200 bg-white overflow-hidden">
                      <div className="px-4 py-2.5 bg-slate-50 border-b border-slate-200 text-[11px] font-extrabold uppercase text-slate-600">
                        Pengeluaran Terkait Nama Vendor ({recentExpenses.length})
                      </div>
                      <div className="overflow-x-auto">
                        <table className="w-full min-w-[480px] text-left text-xs">
                          <thead className="border-b border-slate-200 text-slate-500 font-bold uppercase text-[10px]">
                            <tr>
                              <th className="py-2.5 px-4">Tanggal</th>
                              <th className="py-2.5 px-4">Deskripsi</th>
                              <th className="py-2.5 px-4 text-right">Nominal</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-100">
                            {recentExpenses.map(e => (
                              <tr key={e.id}>
                                <td className="py-2.5 px-4 text-slate-600">{formatDate(e.date)}</td>
                                <td className="py-2.5 px-4 text-slate-800">{e.description || e.vendor_name || '-'}</td>
                                <td className="py-2.5 px-4 text-right font-extrabold tabular-nums text-slate-900">
                                  {formatIDR(Number(e.amount || 0))}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Nested Archive Confirmation Sub-Modal (Registered to LIFO Back Handler) */}
      {confirmArchiveOpen && active && (
        <div
          className="fixed inset-0 z-[1000] flex items-center justify-center bg-slate-900/60 p-4"
          role="dialog"
          aria-modal="true"
        >
          <div className="w-full max-w-sm rounded-2xl bg-white p-5 shadow-2xl border border-slate-200 space-y-4">
            <h4 className="text-base font-extrabold text-slate-900">
              {active.archived_at ? 'Pulihkan Kontak?' : 'Arsipkan Kontak?'}
            </h4>
            <p className="text-xs text-slate-600 leading-relaxed">
              {active.archived_at
                ? `Kontak "${active.name}" akan kembali aktif di daftar Kontak.`
                : `Kontak "${active.name}" akan disembunyikan dari daftar aktif tanpa menghapus histori transaksi maupun akuntansi.`}
            </p>
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setConfirmArchiveOpen(false)}
                disabled={mutating}
                className="px-3.5 py-2 rounded-xl border border-slate-300 text-xs font-bold text-slate-700 cursor-pointer"
              >
                Batal
              </button>
              <button
                type="button"
                onClick={handleToggleArchive}
                disabled={mutating}
                className="px-4 py-2 rounded-xl bg-slate-900 text-white text-xs font-extrabold cursor-pointer disabled:opacity-50"
              >
                {mutating ? 'Memproses...' : active.archived_at ? 'Pulihkan' : 'Ya, Arsipkan'}
              </button>
            </div>
          </div>
        </div>
      )}
    </FullScreenModal>
  )
}

