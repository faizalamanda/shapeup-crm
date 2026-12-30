"use client"

import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import Link from 'next/link'
import { formatIDR } from '@/app/purchases/lib/purchaseTypes'
import { useModalBackHandler } from '@/hooks/useModalBackHandler'
import type { PurchasePaymentAllocation, PurchasePaymentBatchItem } from '../lib/paymentTypes'

type Props = {
  item: PurchasePaymentBatchItem
  businessId: string | null
  businessName?: string
  canVoid: boolean
  inModal?: boolean
  onClose?: () => void
  onVoided: (updatedItem: PurchasePaymentBatchItem, updatedPurchases?: any[]) => void
}

function StatusBadge({ status }: { status: 'posted' | 'partial_void' | 'void' }) {
  if (status === 'void') {
    return (
      <span className="inline-flex items-center px-2 py-0.5 rounded text-[11px] font-medium bg-rose-50 text-rose-700 border border-rose-200">
        Void
      </span>
    )
  }
  if (status === 'partial_void') {
    return (
      <span className="inline-flex items-center px-2 py-0.5 rounded text-[11px] font-medium bg-amber-50 text-amber-700 border border-amber-200">
        Sebagian Void
      </span>
    )
  }
  return (
    <span className="inline-flex items-center px-2 py-0.5 rounded text-[11px] font-medium bg-emerald-50 text-emerald-700 border border-emerald-200">
      Tercatat
    </span>
  )
}

function formatDateID(dateStr: string | null | undefined): string {
  if (!dateStr) return '-'
  try {
    const [y, m, d] = dateStr.slice(0, 10).split('-').map(Number)
    if (!y || !m || !d) return dateStr
    return new Intl.DateTimeFormat('id-ID', { day: '2-digit', month: 'short', year: 'numeric' }).format(
      new Date(y, m - 1, d)
    )
  } catch {
    return dateStr
  }
}

export function PaymentDetailPane({
  item,
  businessId,
  businessName = 'Bisnis',
  canVoid,
  inModal = false,
  onClose,
  onVoided
}: Props) {
  const [voidTarget, setVoidTarget] = useState<{
    type: 'batch' | 'payment'
    id: string
    label: string
    amount: number
  } | null>(null)
  const [voidReason, setVoidReason] = useState('')
  const [voidLoading, setVoidLoading] = useState(false)
  const [copiedWa, setCopiedWa] = useState(false)
  const [mounted, setMounted] = useState(false)
  const prevVoidOpenRef = useRef(false)
  const isSubmittingRef = useRef(false)

  const isVoidOpen = Boolean(voidTarget)
  useModalBackHandler(isVoidOpen, () => {
    if (!voidLoading) setVoidTarget(null)
  })

  useEffect(() => {
    setMounted(true)
  }, [])

  // One-time transition guard: reset void reason only on closed -> open
  useEffect(() => {
    const isOpening = isVoidOpen && !prevVoidOpenRef.current
    prevVoidOpenRef.current = isVoidOpen
    if (isOpening) {
      setVoidReason('')
    }
  }, [isVoidOpen])

  const activeAllocs = item.allocations.filter(a => a.status !== 'void')
  const hasMultipleActive = activeAllocs.length > 1

  const ribbonInfo = (() => {
    if (item.status === 'void') return { label: 'VOID', cls: 'bg-rose-600 text-white' }
    if (item.status === 'partial_void') return { label: 'PARSIAL VOID', cls: 'bg-amber-500 text-white' }
    return { label: 'TERCATAT', cls: 'bg-emerald-500 text-white' }
  })()

  const handleCopyWhatsApp = async () => {
    const lines = [
      `*BUKTI PEMBAYARAN*`,
      `No: ${item.payment_number}`,
      `Tanggal: ${formatDateID(item.date)}`,
      `Pemasok: ${item.supplier_name}`,
      `Metode: ${item.account_name}`,
      ...(item.reference_number ? [`Ref: ${item.reference_number}`] : []),
      ``,
      `*Rincian Faktur:*`,
      ...activeAllocs.map(a => `- ${a.purchase_number}: ${formatIDR(a.amount)}`),
      ``,
      `*Total Dibayar: ${formatIDR(item.active_amount)}*`
    ]
    try {
      await navigator.clipboard.writeText(lines.join('\n'))
      setCopiedWa(true)
      setTimeout(() => setCopiedWa(false), 2000)
    } catch {
      alert('Gagal menyalin teks ke clipboard')
    }
  }

  const handleConfirmVoid = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!voidTarget || isSubmittingRef.current) return
    isSubmittingRef.current = true
    setVoidLoading(true)
    try {
      const res = await fetch(`/api/purchases/payments/${voidTarget.id}/void`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(businessId ? { 'x-business-id': businessId } : {})
        },
        body: JSON.stringify({
          business_id: businessId || undefined,
          target_type: voidTarget.type,
          reason: voidReason.trim() || 'Dibatalkan pengguna'
        })
      })
      const data = await res.json().catch(() => null)
      if (!res.ok) {
        throw new Error(data?.error || 'Gagal membatalkan pembayaran')
      }

      const voidedSet = new Set<string>(Array.isArray(data?.voided_payment_ids) ? data.voided_payment_ids : [])
      const nextAllocs: PurchasePaymentAllocation[] = item.allocations.map(a =>
        voidedSet.has(a.id)
          ? {
              ...a,
              status: 'void',
              voided_at: new Date().toISOString(),
              void_reason: voidReason.trim() || 'Dibatalkan pengguna'
            }
          : a
      )
      const nextActive = nextAllocs.filter(a => a.status !== 'void').reduce((s, a) => s + a.amount, 0)
      const nextVoided = nextAllocs.filter(a => a.status === 'void').reduce((s, a) => s + a.amount, 0)
      const nextStatus: 'posted' | 'partial_void' | 'void' =
        nextActive <= 0 ? 'void' : nextVoided > 0 ? 'partial_void' : 'posted'

      const updatedItem: PurchasePaymentBatchItem = {
        ...item,
        status: nextStatus,
        active_amount: nextActive,
        voided_amount: nextVoided,
        void_reason: nextStatus === 'void' ? voidReason.trim() || 'Dibatalkan pengguna' : item.void_reason,
        allocations: nextAllocs
      }

      onVoided(updatedItem, data?.updated_purchases)
      setVoidTarget(null)
    } catch (err: unknown) {
      alert(err instanceof Error ? err.message : 'Gagal membatalkan pembayaran')
    } finally {
      isSubmittingRef.current = false
      setVoidLoading(false)
    }
  }

  return (
    <>
      <section
        className={`bg-[#f3f4f6] ${
          inModal ? 'min-h-full' : 'border border-slate-200 rounded-lg overflow-hidden sticky top-[68px] z-20 min-w-0'
        }`}
      >
        {/* Zoho/Purchase-style 2-Row Header */}
        <div className={`bg-white ${inModal ? 'sticky top-0 z-20' : ''}`}>
          {/* Row 1: Top Title Row */}
          <div className="px-4 py-2.5 flex items-start justify-between gap-3">
            <div className="min-w-0">
              <div className="text-[11px] font-medium text-slate-400 truncate">Unit: {businessName}</div>
              <div className="flex flex-wrap items-center gap-2 mt-0.5">
                {!inModal && <h2 className="text-base font-bold text-slate-900 truncate">{item.payment_number}</h2>}
                <StatusBadge status={item.status} />
                {item.is_supplier_credit && (
                  <span className="inline-flex items-center px-2 py-0.5 rounded text-[11px] font-medium bg-indigo-50 text-indigo-700 border border-indigo-200">
                    Kredit Pemasok
                  </span>
                )}
              </div>
            </div>

            {!inModal && onClose && (
              <div className="flex items-center gap-2 shrink-0 pt-0.5">
                <button
                  type="button"
                  onClick={onClose}
                  className="p-1 text-slate-400 hover:text-slate-700 rounded hover:bg-slate-100 cursor-pointer"
                  title="Tutup panel"
                  aria-label="Tutup panel"
                >
                  <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <path d="M18 6 6 18" />
                    <path d="m6 6 12 12" />
                  </svg>
                </button>
              </div>
            )}
          </div>

          {/* Row 2: Zoho/Purchase-style Segmented Action Toolbar */}
          <div className="border-y border-slate-200 bg-slate-50/70 flex flex-wrap items-center divide-x divide-slate-200 text-xs">
            <button
              type="button"
              onClick={handleCopyWhatsApp}
              className="inline-flex items-center gap-1.5 px-3 py-2 font-medium text-slate-700 hover:bg-white hover:text-blue-600 transition-colors cursor-pointer"
            >
              <svg className="w-3.5 h-3.5 text-slate-500" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <rect width="14" height="14" x="8" y="8" rx="2" ry="2" />
                <path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" />
              </svg>
              <span>{copiedWa ? 'Tersalin!' : 'Salin Bukti WA'}</span>
            </button>

            <button
              type="button"
              onClick={() => window.print()}
              className="inline-flex items-center gap-1.5 px-3 py-2 font-medium text-slate-700 hover:bg-white hover:text-blue-600 transition-colors cursor-pointer"
            >
              <svg className="w-3.5 h-3.5 text-slate-500" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <polyline points="6 9 6 2 18 2 18 9" />
                <path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2" />
                <rect width="12" height="8" x="6" y="14" />
              </svg>
              <span>Cetak</span>
            </button>

            {canVoid && activeAllocs.length > 0 && (
              <button
                type="button"
                onClick={() =>
                  setVoidTarget({
                    type: item.record_type === 'batch' ? 'batch' : 'payment',
                    id: item.record_type === 'batch' ? item.id : activeAllocs[0].id,
                    label: hasMultipleActive
                      ? `Seluruh Bukti ${item.payment_number} (${activeAllocs.length} Faktur)`
                      : `${item.payment_number} (${activeAllocs[0].purchase_number})`,
                    amount: item.active_amount
                  })
                }
                className="inline-flex items-center gap-1.5 px-3 py-2 font-semibold text-rose-600 hover:bg-rose-50 transition-colors cursor-pointer"
              >
                <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <circle cx="12" cy="12" r="10" />
                  <path d="m15 9-6 6" />
                  <path d="m9 9 6 6" />
                </svg>
                <span>{hasMultipleActive ? 'Void Semua' : 'Batalkan (Void)'}</span>
              </button>
            )}
          </div>
        </div>

        {/* Paper Document Sheet with Zoho Corner Ribbon */}
        <div className={inModal ? 'p-3 sm:p-4 space-y-4' : 'p-3 xl:p-4 max-h-[calc(100vh-8.5rem)] overflow-y-auto space-y-4'}>
          <div className="relative bg-white border border-slate-200 rounded-md shadow-xs p-4 xl:p-5 space-y-5 overflow-hidden">
            {/* Zoho Corner Ribbon */}
            <div className="pointer-events-none absolute top-0 left-0 w-28 h-28 overflow-hidden z-10">
              <div
                className={`absolute top-5 -left-8 w-32 text-center py-0.5 text-[10px] font-bold uppercase tracking-wider shadow-xs -rotate-45 ${ribbonInfo.cls}`}
              >
                {ribbonInfo.label}
              </div>
            </div>

            {/* Paper Header */}
            <div className="flex flex-wrap justify-between items-start gap-4 border-b border-slate-100 pb-4 pl-8">
              <div>
                <div className="text-[11px] font-medium text-slate-400 uppercase tracking-wider">Bukti Pembayaran</div>
                <div className="text-base font-bold text-slate-900 mt-0.5">{item.payment_number}</div>
                <div className="text-xs text-slate-500 mt-0.5">{item.supplier_name}</div>
              </div>
              <div className="grid grid-cols-2 gap-x-5 gap-y-1 text-xs text-right">
                <span className="text-slate-400">Tanggal</span>
                <span className="font-medium text-slate-800">{formatDateID(item.date)}</span>
                <span className="text-slate-400">Sumber Dana</span>
                <span className="font-medium text-slate-800">{item.account_name}</span>
                {item.reference_number && (
                  <>
                    <span className="text-slate-400">No. Referensi</span>
                    <span className="font-medium text-slate-800">{item.reference_number}</span>
                  </>
                )}
              </div>
            </div>

            {/* Amount Hero Box */}
            <div className="rounded-lg border border-slate-200 bg-slate-50/60 p-4 flex flex-wrap items-center justify-between gap-3">
              <div>
                <div className="text-[11px] font-medium uppercase tracking-wider text-slate-500">
                  {item.status === 'partial_void' ? 'Nominal Aktif Dibayar' : 'Total Pembayaran'}
                </div>
                <div
                  className={`text-2xl font-bold tabular-nums mt-0.5 ${
                    item.status === 'void' ? 'text-slate-400 line-through' : 'text-slate-900'
                  }`}
                >
                  {formatIDR(item.status === 'void' ? item.total_amount : item.active_amount)}
                </div>
                {item.status === 'partial_void' && (
                  <div className="text-xs text-amber-700 mt-1 tabular-nums">
                    Total awal {formatIDR(item.total_amount)} · Dibatalkan {formatIDR(item.voided_amount)}
                  </div>
                )}
              </div>
              <div className="text-right text-xs text-slate-500">
                <div>{item.allocations.length} faktur dialokasikan</div>
                {item.supplier_phone && <div className="mt-0.5">{item.supplier_phone}</div>}
              </div>
            </div>

            {/* Notes (if any) */}
            {item.notes && (
              <div className="p-3 rounded-lg border border-slate-100 bg-slate-50/40 text-xs">
                <div className="text-[11px] font-medium text-slate-400 mb-1">Catatan</div>
                <div className="text-slate-700 whitespace-pre-line">{item.notes}</div>
              </div>
            )}

            {/* Allocations Table (Per Invoice — Supports Individual Void) */}
            <div>
              <div className="flex flex-wrap items-center justify-between gap-1 mb-2">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500">
                  Alokasi Faktur Pembelian ({item.allocations.length})
                </h3>
                {hasMultipleActive && canVoid && (
                  <span className="text-[11px] text-slate-400">
                    Bisa void 1 faktur saja tanpa mengganggu faktur lain
                  </span>
                )}
              </div>
              <div className="border border-slate-200 rounded-lg overflow-x-auto">
                <table className="w-full text-xs min-w-[420px]">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-500">
                    <tr>
                      <th className="text-left py-2.5 px-3 font-medium">No. Faktur</th>
                      <th className="text-left py-2.5 px-3 font-medium">Status</th>
                      <th className="text-right py-2.5 px-3 font-medium">Dibayar</th>
                      {canVoid && <th className="text-right py-2.5 px-3 font-medium w-20">Aksi</th>}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {item.allocations.map(alloc => {
                      const isVoided = alloc.status === 'void'
                      return (
                        <tr key={alloc.id} className={isVoided ? 'bg-slate-50/60 text-slate-400' : 'hover:bg-slate-50/50'}>
                          <td className="py-2.5 px-3">
                            <Link
                              href={`/purchases?search=${encodeURIComponent(alloc.purchase_number)}`}
                              className={`font-medium hover:underline ${isVoided ? 'line-through text-slate-400' : 'text-blue-600'}`}
                            >
                              {alloc.purchase_number}
                            </Link>
                            <div className="text-[11px] text-slate-400 mt-0.5">
                              {formatDateID(alloc.purchase_date)}
                              {alloc.is_advance ? ' · DP / Uang Muka' : ''}
                            </div>
                            {isVoided && alloc.void_reason && (
                              <div className="text-[11px] text-rose-600 mt-0.5">Alasan: {alloc.void_reason}</div>
                            )}
                          </td>
                          <td className="py-2.5 px-3">
                            <StatusBadge status={isVoided ? 'void' : 'posted'} />
                          </td>
                          <td className={`py-2.5 px-3 text-right tabular-nums font-medium ${isVoided ? 'line-through' : 'text-slate-900'}`}>
                            {formatIDR(alloc.amount)}
                            {alloc.write_off_amount !== 0 && (
                              <div className="text-[10.5px] font-normal text-slate-400">
                                Selisih: {formatIDR(alloc.write_off_amount)}
                              </div>
                            )}
                          </td>
                          {canVoid && (
                            <td className="py-2.5 px-3 text-right">
                              {!isVoided ? (
                                <button
                                  type="button"
                                  onClick={() =>
                                    setVoidTarget({
                                      type: 'payment',
                                      id: alloc.id,
                                      label: `Alokasi ${alloc.purchase_number} pada ${item.payment_number}`,
                                      amount: alloc.amount
                                    })
                                  }
                                  className="text-[11px] font-medium text-rose-600 hover:text-rose-800 hover:underline cursor-pointer"
                                >
                                  Void
                                </button>
                              ) : (
                                <span className="text-[11px] text-slate-300">—</span>
                              )}
                            </td>
                          )}
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            </div>

            {item.attachment_url && (
              <div className="p-3 rounded-lg border border-slate-200 bg-slate-50/50 flex items-center justify-between gap-2 text-xs">
                <span className="text-slate-600 font-medium">Lampiran Bukti Transfer</span>
                <a
                  href={item.attachment_url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-blue-600 hover:underline font-medium"
                >
                  Buka Lampiran ↗
                </a>
              </div>
            )}
          </div>
        </div>
      </section>

      {/* Void Confirmation Modal (z-[1100] above FullScreenModal z-[1000], LIFO Back via useModalBackHandler) */}
      {mounted &&
        voidTarget &&
        createPortal(
          <div
            className="fixed inset-0 z-[1100] bg-slate-900/45 backdrop-blur-xs flex items-center justify-center p-4 animate-in fade-in duration-150"
            onClick={() => {
              if (!voidLoading) setVoidTarget(null)
            }}
          >
            <div
              role="dialog"
              aria-modal="true"
              aria-labelledby="void-payment-modal-title"
              onClick={e => e.stopPropagation()}
              className="bg-white rounded-xl shadow-xl border border-slate-200 max-w-md w-full overflow-hidden"
            >
              <div className="bg-rose-50/80 border-b border-rose-100 px-5 py-3.5 flex items-center justify-between gap-3">
                <div className="flex items-center gap-2 min-w-0">
                  <span className="inline-flex items-center justify-center w-6 h-6 rounded-full bg-rose-100 text-rose-600 shrink-0">
                    <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2">
                      <path d="M12 9v4" />
                      <path d="M12 17h.01" />
                      <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z" />
                    </svg>
                  </span>
                  <h3 id="void-payment-modal-title" className="text-sm font-semibold text-rose-950 truncate">
                    Konfirmasi Pembatalan (Void)
                  </h3>
                </div>
                <button
                  type="button"
                  disabled={voidLoading}
                  onClick={() => setVoidTarget(null)}
                  className="p-1 text-rose-400 hover:text-rose-700 rounded hover:bg-rose-100/70 disabled:opacity-40 cursor-pointer"
                  aria-label="Tutup modal konfirmasi void"
                >
                  <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                    <path d="M18 6 6 18" />
                    <path d="m6 6 12 12" />
                  </svg>
                </button>
              </div>

              <form onSubmit={handleConfirmVoid}>
                <div className="p-5 space-y-4">
                  <div className="rounded-lg bg-slate-50 border border-slate-200/80 p-3 space-y-1">
                    <p className="text-xs text-slate-700">
                      Anda akan membatalkan <span className="font-semibold text-slate-900">{voidTarget.label}</span>{' '}
                      senilai{' '}
                      <span className="font-semibold text-rose-700 tabular-nums">{formatIDR(voidTarget.amount)}</span>.
                    </p>
                    <p className="text-[11px] text-slate-500">
                      Jurnal pembalik akan diposting otomatis, sisa hutang faktur dibuka kembali, dan saldo kredit
                      pemasok dikembalikan bila pembayaran berasal dari kredit retur.
                    </p>
                  </div>

                  <div>
                    <label htmlFor="void-payment-reason" className="block text-xs font-medium text-slate-700 mb-1.5">
                      Alasan Pembatalan <span className="text-rose-600">*</span>
                    </label>
                    <textarea
                      id="void-payment-reason"
                      rows={3}
                      required
                      autoFocus
                      disabled={voidLoading}
                      value={voidReason}
                      onChange={e => setVoidReason(e.target.value)}
                      placeholder="Contoh: Salah pilih rekening bank / salah alokasi faktur"
                      className="w-full px-3 py-2 border border-slate-200 bg-white rounded-md text-xs text-slate-800 outline-none focus:ring-2 focus:ring-rose-500/20 focus:border-rose-500 resize-none disabled:bg-slate-50"
                    />
                  </div>
                </div>

                <div className="px-5 py-3.5 bg-slate-50/70 border-t border-slate-100 flex justify-end gap-2">
                  <button
                    type="button"
                    disabled={voidLoading}
                    onClick={() => setVoidTarget(null)}
                    className="px-3.5 py-2 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-md hover:bg-slate-50 disabled:opacity-50 cursor-pointer"
                  >
                    Batal
                  </button>
                  <button
                    type="submit"
                    disabled={voidLoading || !voidReason.trim()}
                    className="px-4 py-2 text-xs font-semibold text-white bg-rose-600 hover:bg-rose-700 rounded-md shadow-xs disabled:opacity-50 cursor-pointer"
                  >
                    {voidLoading ? 'Memproses...' : 'Ya, Void Pembayaran'}
                  </button>
                </div>
              </form>
            </div>
          </div>,
          document.body
        )}
    </>
  )
}
