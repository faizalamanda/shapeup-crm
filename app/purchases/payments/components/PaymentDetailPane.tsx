"use client"

import { useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { formatIDR } from '@/app/purchases/lib/purchaseTypes'
import { useModalBackHandler } from '@/hooks/useModalBackHandler'
import type { PurchasePaymentAllocation, PurchasePaymentBatchItem } from '../lib/paymentTypes'

type Props = {
  item: PurchasePaymentBatchItem
  businessId: string | null
  canVoid: boolean
  inModal?: boolean
  onClose?: () => void
  onVoided: (updatedItem: PurchasePaymentBatchItem, updatedPurchases?: any[]) => void
}

function StatusBadge({ status }: { status: 'posted' | 'partial_void' | 'void' }) {
  if (status === 'void') {
    return (
      <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium bg-rose-50 text-rose-700 border border-rose-200">
        Void
      </span>
    )
  }
  if (status === 'partial_void') {
    return (
      <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium bg-amber-50 text-amber-700 border border-amber-200">
        Sebagian Void
      </span>
    )
  }
  return (
    <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium bg-emerald-50 text-emerald-700 border border-emerald-200">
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

export function PaymentDetailPane({ item, businessId, canVoid, inModal = false, onClose, onVoided }: Props) {
  const [voidTarget, setVoidTarget] = useState<{
    type: 'batch' | 'payment'
    id: string
    label: string
    amount: number
  } | null>(null)
  const [voidReason, setVoidReason] = useState('')
  const [voidLoading, setVoidLoading] = useState(false)
  const [copiedWa, setCopiedWa] = useState(false)
  const prevVoidOpenRef = useRef(false)
  const isSubmittingRef = useRef(false)
  const voidPanelRef = useRef<HTMLDivElement>(null)

  const isVoidOpen = Boolean(voidTarget)
  useModalBackHandler(isVoidOpen, () => {
    if (!voidLoading) setVoidTarget(null)
  })

  useEffect(() => {
    const isOpening = isVoidOpen && !prevVoidOpenRef.current
    prevVoidOpenRef.current = isVoidOpen
    if (isOpening) {
      setVoidReason('')
      requestAnimationFrame(() => {
        voidPanelRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
      })
    }
  }, [isVoidOpen])

  const activeAllocs = item.allocations.filter(a => a.status !== 'void')
  const hasMultipleActive = activeAllocs.length > 1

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

  const containerCls = inModal
    ? 'bg-white'
    : 'bg-white border border-slate-200/90 rounded-xl shadow-2xs sticky top-[68px] z-20 max-h-[calc(100vh-7.5rem)] overflow-y-auto'

  return (
    <>
      <div className={containerCls}>
        {/* Sticky Action Toolbar */}
        <div className="px-5 py-3.5 border-b border-slate-100 bg-slate-50/70 flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <span className="text-sm font-semibold text-slate-900 truncate">{item.payment_number}</span>
            <StatusBadge status={item.status} />
            {item.is_supplier_credit && (
              <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-medium bg-indigo-50 text-indigo-700 border border-indigo-200">
                Kredit Pemasok
              </span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={handleCopyWhatsApp}
              className="px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-md hover:bg-slate-50 cursor-pointer"
            >
              {copiedWa ? 'Tersalin!' : 'Salin Bukti WA'}
            </button>
            <button
              type="button"
              onClick={() => window.print()}
              className="px-2.5 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-md hover:bg-slate-50 cursor-pointer"
            >
              Cetak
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
                className="px-2.5 py-1.5 text-xs font-medium text-rose-700 bg-rose-50 border border-rose-200 rounded-md hover:bg-rose-100 cursor-pointer"
              >
                {hasMultipleActive ? 'Void Semua' : 'Void'}
              </button>
            )}
            {onClose && !inModal && (
              <button
                type="button"
                onClick={onClose}
                className="p-1.5 text-slate-400 hover:text-slate-600 rounded-md cursor-pointer"
                aria-label="Tutup panel detail"
              >
                ✕
              </button>
            )}
          </div>
        </div>

        {/* Receipt Body */}
        <div className="p-5 space-y-5">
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
            <div className="text-right text-xs text-slate-600 space-y-0.5">
              <div>Tanggal: <span className="font-medium text-slate-900">{formatDateID(item.date)}</span></div>
              <div>Sumber Dana: <span className="font-medium text-slate-900">{item.account_name}</span></div>
              {item.reference_number && (
                <div>No. Referensi: <span className="font-medium text-slate-900">{item.reference_number}</span></div>
              )}
            </div>
          </div>

          {/* Vendor Info */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
            <div className="p-3 rounded-lg border border-slate-100 bg-white">
              <div className="text-slate-400 mb-1">Dibayarkan Kepada</div>
              <div className="text-sm font-semibold text-slate-900">{item.supplier_name}</div>
              {item.supplier_phone && <div className="text-slate-500 mt-0.5">{item.supplier_phone}</div>}
            </div>
            <div className="p-3 rounded-lg border border-slate-100 bg-white">
              <div className="text-slate-400 mb-1">Catatan</div>
              <div className="text-slate-700 whitespace-pre-line">{item.notes || 'Tidak ada catatan'}</div>
            </div>
          </div>

          {/* Allocations Table (Per Invoice — Supports Individual Void) */}
          <div>
            <div className="flex items-center justify-between mb-2">
              <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-500">
                Alokasi Faktur Pembelian ({item.allocations.length})
              </h3>
              {hasMultipleActive && canVoid && (
                <span className="text-[11px] text-slate-400">
                  Anda dapat membatalkan 1 faktur saja tanpa mengganggu faktur lainnya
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

          {/* Inline Destructive Confirmation Panel (Non-Modal: Recognition > Recall, Zero Nested Modals) */}
          {voidTarget && (
            <div
              ref={voidPanelRef}
              className="rounded-xl border border-rose-200 bg-rose-50/70 p-4 space-y-3"
            >
              <div className="flex items-start justify-between gap-2">
                <div>
                  <h4 className="text-xs font-semibold text-rose-900">
                    Konfirmasi Pembatalan (Void)
                  </h4>
                  <p className="text-xs text-rose-800 mt-1">
                    Anda akan membatalkan <span className="font-semibold">{voidTarget.label}</span> senilai{' '}
                    <span className="font-semibold tabular-nums">{formatIDR(voidTarget.amount)}</span>.
                  </p>
                  <p className="text-[11px] text-rose-700/80 mt-0.5">
                    Jurnal pembalik akan diposting otomatis, sisa hutang faktur dibuka kembali, dan saldo kredit
                    pemasok dikembalikan bila pembayaran berasal dari kredit retur.
                  </p>
                </div>
                <button
                  type="button"
                  disabled={voidLoading}
                  onClick={() => setVoidTarget(null)}
                  className="text-rose-400 hover:text-rose-600 text-xs p-1 cursor-pointer"
                  aria-label="Tutup konfirmasi void"
                >
                  ✕
                </button>
              </div>

              <form onSubmit={handleConfirmVoid} className="space-y-3">
                <div>
                  <label className="block text-[11.5px] font-medium text-rose-900 mb-1">
                    Alasan Pembatalan *
                  </label>
                  <textarea
                    rows={2}
                    required
                    value={voidReason}
                    onChange={e => setVoidReason(e.target.value)}
                    placeholder="Contoh: Salah pilih rekening bank / salah alokasi faktur"
                    className="w-full px-3 py-2 border border-rose-200 bg-white rounded-md text-xs text-slate-800 outline-none focus:ring-2 focus:ring-rose-500/20 focus:border-rose-500 resize-none"
                  />
                </div>

                <div className="flex flex-wrap justify-end gap-2">
                  <button
                    type="button"
                    disabled={voidLoading}
                    onClick={() => setVoidTarget(null)}
                    className="px-3 py-1.5 text-xs font-medium text-slate-700 bg-white border border-slate-200 rounded-md hover:bg-slate-50 cursor-pointer"
                  >
                    Batal
                  </button>
                  <button
                    type="submit"
                    disabled={voidLoading || !voidReason.trim()}
                    className="px-3.5 py-1.5 text-xs font-semibold text-white bg-rose-600 hover:bg-rose-700 rounded-md disabled:opacity-50 cursor-pointer"
                  >
                    {voidLoading ? 'Memproses...' : 'Ya, Void Pembayaran'}
                  </button>
                </div>
              </form>
            </div>
          )}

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
    </>
  )
}
