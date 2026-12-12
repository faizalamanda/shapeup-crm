"use client"
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useModalBackHandler } from '@/hooks/useModalBackHandler'
import { Purchase, PurchaseItemRow, ReceiptStatus } from '../lib/purchaseTypes'

export type ReceiveSuccessPayload = {
  purchaseId: string
  receipt_number: string
  receipt_status: ReceiptStatus
}

type Props = {
  isOpen: boolean
  purchase: Purchase | null
  businessId: string | null
  today: string
  onClose: () => void
  onReceived: (result: ReceiveSuccessPayload) => void
}

const inputCls =
  'w-full px-3 py-2 border border-slate-200 rounded-md text-[13px] text-slate-800 outline-none focus:ring-2 focus:ring-blue-500/15 focus:border-blue-500 bg-white'
const labelCls = 'block text-xs font-medium text-slate-600 mb-1.5'

export function ReceiveGoodsModal({ isOpen, purchase, businessId, today, onClose, onReceived }: Props) {
  const [items, setItems] = useState<PurchaseItemRow[]>([])
  const [qtyMap, setQtyMap] = useState<Record<string, number>>({})
  const [receivedDate, setReceivedDate] = useState(today)
  const [receiptNumber, setReceiptNumber] = useState('')
  const [notes, setNotes] = useState('')
  const [loadingItems, setLoadingItems] = useState(false)
  const [saving, setSaving] = useState(false)
  const [successInfo, setSuccessInfo] = useState<ReceiveSuccessPayload | null>(null)
  const [mounted, setMounted] = useState(false)
  const prevIsOpenRef = useRef(false)
  const isSubmittingRef = useRef(false)

  useModalBackHandler(isOpen, onClose)
  useEffect(() => setMounted(true), [])

  useEffect(() => {
    if (isOpen && !prevIsOpenRef.current && purchase) {
      setReceivedDate(today)
      setReceiptNumber(`PN-${Date.now().toString().slice(-6)}`)
      setNotes('')
      setSuccessInfo(null)
      setLoadingItems(true)
      fetch(`/api/purchases?id=${encodeURIComponent(purchase.id)}`)
        .then(r => (r.ok ? r.json() : null))
        .then(data => {
          const rows: PurchaseItemRow[] = Array.isArray(data?.purchase_items) ? data.purchase_items : []
          setItems(rows)
          const initial: Record<string, number> = {}
          for (const row of rows) {
            initial[row.id] = Math.max(0, Number(row.quantity) - Number(row.qty_received))
          }
          setQtyMap(initial)
        })
        .catch(() => setItems([]))
        .finally(() => setLoadingItems(false))
    }
    prevIsOpenRef.current = isOpen
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen])

  if (!isOpen || !purchase || !mounted) return null

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (isSubmittingRef.current) return
    const payloadItems = items
      .map(it => ({ purchase_item_id: it.id, quantity: Math.max(0, Number(qtyMap[it.id]) || 0) }))
      .filter(it => it.quantity > 0)

    if (payloadItems.length === 0) {
      return alert('Masukkan minimal 1 barang dengan jumlah diterima > 0.')
    }

    isSubmittingRef.current = true
    setSaving(true)
    try {
      const res = await fetch(`/api/purchases/${purchase.id}/receive`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(businessId ? { 'x-business-id': businessId } : {}) },
        body: JSON.stringify({
          business_id: businessId || undefined,
          received_date: receivedDate,
          receipt_number: receiptNumber.trim() || null,
          notes: notes.trim() || null,
          items: payloadItems
        })
      })
      const data = await res.json().catch(() => null)
      if (!res.ok) {
        throw new Error(data?.error || 'Gagal mencatat penerimaan barang')
      }
      const payload: ReceiveSuccessPayload = {
        purchaseId: purchase.id,
        receipt_number: data?.receipt_number || receiptNumber.trim(),
        receipt_status: data?.receipt_status || 'full'
      }
      // Inject directly into parent UI & cache immediately (0ms, no reload)
      onReceived(payload)
      setSuccessInfo(payload)
    } catch (err: unknown) {
      alert(err instanceof Error ? err.message : 'Gagal mencatat penerimaan barang')
    } finally {
      isSubmittingRef.current = false
      setSaving(false)
    }
  }

  return createPortal(
    <div className="fixed inset-0 bg-slate-900/40 backdrop-blur-xs flex items-center justify-center p-4 z-[1100] animate-in fade-in duration-200">
      <div className="bg-white rounded-lg shadow-lg border border-slate-200 max-w-xl w-full overflow-hidden">
        <div className="bg-[#f8fafc] border-b border-slate-200 px-6 py-4 flex justify-between items-center">
          <h2 className="text-sm font-semibold text-slate-800">
            {successInfo ? 'Penerimaan Barang Tersimpan' : `Terima Barang · ${purchase.purchase_number}`}
          </h2>
          <button onClick={onClose} className="text-slate-400 hover:text-slate-600 text-sm cursor-pointer" aria-label="Tutup">
            ✕
          </button>
        </div>

        {successInfo ? (
          <div className="p-6 text-center space-y-4">
            <div className="mx-auto w-11 h-11 rounded-full bg-emerald-50 text-emerald-600 flex items-center justify-center">
              <svg className="w-6 h-6" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.2}>
                <path strokeLinecap="round" strokeLinejoin="round" d="m4.5 12.75 6 6 9-13.5" />
              </svg>
            </div>
            <div>
              <h3 className="text-sm font-semibold text-slate-900">Penerimaan Barang Berhasil Dicatat</h3>
              <p className="text-xs text-slate-500 mt-1">
                {successInfo.receipt_number} · Status: {successInfo.receipt_status === 'full' ? 'Diterima Penuh' : 'Diterima Sebagian'}
              </p>
            </div>
            <button
              type="button"
              onClick={onClose}
              className="w-full px-4 py-2 bg-[#2563eb] hover:bg-[#1d4ed8] text-white font-medium text-[13px] rounded-md cursor-pointer"
            >
              Selesai
            </button>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="p-6 space-y-4 max-h-[80vh] overflow-y-auto">
            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className={labelCls}>Tanggal Terima *</label>
                <input type="date" required className={inputCls} value={receivedDate} onChange={e => setReceivedDate(e.target.value)} />
              </div>
              <div>
                <label className={labelCls}>No. Penerimaan</label>
                <input type="text" className={inputCls} value={receiptNumber} onChange={e => setReceiptNumber(e.target.value)} />
              </div>
            </div>

            {loadingItems ? (
              <div className="py-6 text-center text-xs text-slate-400">Memuat item pesanan...</div>
            ) : items.length === 0 ? (
              <div className="py-6 text-center text-xs text-slate-500">Item pembelian tidak ditemukan.</div>
            ) : (
              <div className="border border-slate-200 rounded-md overflow-hidden">
                <table className="w-full text-left text-[13px]">
                  <thead>
                    <tr className="bg-[#f8fafc] border-b border-slate-200 text-[11.5px] font-medium text-slate-500">
                      <th className="py-2 px-3">Barang</th>
                      <th className="py-2 px-3 text-right">Dipesan</th>
                      <th className="py-2 px-3 text-right">Sudah</th>
                      <th className="py-2 px-3 text-right w-24">Terima Skrg</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 text-slate-700">
                    {items.map(it => {
                      const remaining = Math.max(0, Number(it.quantity) - Number(it.qty_received))
                      return (
                        <tr key={it.id}>
                          <td className="py-2 px-3 font-medium text-slate-900">{it.description}</td>
                          <td className="py-2 px-3 text-right tabular-nums">{it.quantity}</td>
                          <td className="py-2 px-3 text-right tabular-nums text-slate-400">{it.qty_received}</td>
                          <td className="p-2">
                            <input
                              type="number"
                              min={0}
                              max={remaining}
                              disabled={remaining === 0}
                              className={inputCls + ' text-right tabular-nums'}
                              value={qtyMap[it.id] ?? 0}
                              onFocus={e => e.currentTarget.select()}
                              onChange={e => setQtyMap(prev => ({ ...prev, [it.id]: Math.min(remaining, Math.max(0, Number(e.target.value) || 0)) }))}
                            />
                          </td>
                        </tr>
                      )
                    })}
                  </tbody>
                </table>
              </div>
            )}

            <div>
              <label className={labelCls}>Catatan Surat Jalan</label>
              <input type="text" className={inputCls} placeholder="No. surat jalan / kondisi barang..." value={notes} onChange={e => setNotes(e.target.value)} />
            </div>

            <div className="pt-3 border-t border-slate-100 flex justify-end gap-2">
              <button type="button" onClick={onClose} className="px-4 py-2 border border-slate-200 text-slate-600 font-medium text-[13px] rounded-md hover:bg-slate-50 cursor-pointer">
                Batal
              </button>
              <button
                type="submit"
                disabled={saving || loadingItems}
                className="px-4 py-2 bg-[#2563eb] hover:bg-[#1d4ed8] text-white font-medium text-[13px] rounded-md shadow-xs disabled:opacity-50 cursor-pointer"
              >
                {saving ? 'Menyimpan...' : 'Simpan Penerimaan'}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>,
    document.body
  )
}
