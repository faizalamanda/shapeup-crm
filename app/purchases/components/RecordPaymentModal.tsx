"use client"
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useModalBackHandler } from '@/hooks/useModalBackHandler'
import { Account, formatIDR, Purchase } from '../lib/purchaseTypes'

type Props = {
  isOpen: boolean
  purchase: Purchase | null
  accounts: Account[]
  businessId: string | null
  today: string
  onClose: () => void
  onPaid: () => void
}

const inputCls =
  'w-full p-2.5 border border-gray-300 rounded-lg text-xs font-semibold text-gray-800 outline-none focus:ring-2 focus:ring-blue-500/20 focus:border-blue-500 bg-white'
const labelCls = 'block text-[10px] font-bold uppercase tracking-wider text-gray-500 mb-1.5'

export function RecordPaymentModal({ isOpen, purchase, accounts, businessId, today, onClose, onPaid }: Props) {
  const [amount, setAmount] = useState('')
  const [accountId, setAccountId] = useState('')
  const [date, setDate] = useState(today)
  const [writeOff, setWriteOff] = useState('0')
  const [writeOffAccountId, setWriteOffAccountId] = useState('')
  const [notes, setNotes] = useState('')
  const [loading, setLoading] = useState(false)
  const [mounted, setMounted] = useState(false)
  const prevIsOpenRef = useRef(false)
  const isSubmittingRef = useRef(false)

  useModalBackHandler(isOpen, onClose)
  useEffect(() => setMounted(true), [])

  // One-time transition guard: reset only on closed → open
  useEffect(() => {
    if (isOpen && !prevIsOpenRef.current && purchase) {
      setAmount(String(Math.max(0, purchase.grand_total - purchase.amount_paid)))
      setAccountId('')
      setDate(today)
      setWriteOff('0')
      setWriteOffAccountId('')
      setNotes('')
    }
    prevIsOpenRef.current = isOpen
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen])

  if (!isOpen || !purchase || !mounted) return null

  const remaining = purchase.grand_total - purchase.amount_paid
  const paymentAccounts = accounts.filter(a => a.type === 'ASSET' && a.code.startsWith('101'))

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (isSubmittingRef.current) return
    const amt = parseFloat(amount) || 0
    const wo = parseFloat(writeOff) || 0
    if (amt <= 0) return alert('Nominal pembayaran harus lebih dari 0!')
    if (!accountId) return alert('Pilih Kas/Bank untuk pembayaran!')
    if (wo !== 0 && !writeOffAccountId) return alert('Pilih akun write-off jika ada selisih!')

    isSubmittingRef.current = true
    setLoading(true)
    try {
      const res = await fetch(`/api/purchases/${purchase.id}/pay`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(businessId ? { 'x-business-id': businessId } : {}) },
        body: JSON.stringify({
          amount: amt,
          payment_method_account_id: accountId,
          date,
          write_off_amount: wo,
          write_off_account_id: writeOffAccountId || null,
          notes: notes.trim() || null
        })
      })
      if (!res.ok) {
        const err = await res.json().catch(() => null)
        throw new Error(err?.error || 'Gagal mencatat pembayaran')
      }
      onPaid()
    } catch (err: unknown) {
      alert(err instanceof Error ? err.message : 'Gagal mencatat pembayaran')
    } finally {
      isSubmittingRef.current = false
      setLoading(false)
    }
  }

  return createPortal(
    <div className="fixed inset-0 bg-gray-900/40 backdrop-blur-xs flex items-center justify-center p-4 z-50 animate-in fade-in duration-200">
      <div className="bg-white rounded-xl shadow-lg border border-gray-200 max-w-md w-full overflow-hidden">
        <div className="bg-gray-50 border-b border-gray-200 px-6 py-4 flex justify-between items-center">
          <h2 className="text-xs font-black uppercase tracking-wider text-gray-700">💰 Catat Pembayaran</h2>
          <button onClick={onClose} className="text-gray-400 hover:text-gray-600 text-sm cursor-pointer" aria-label="Tutup">
            ✕
          </button>
        </div>
        <form onSubmit={handleSubmit} className="p-6 space-y-4">
          <div className="bg-gray-50 p-3 rounded-lg border border-gray-200 text-xs font-bold text-gray-700 space-y-1">
            <div className="flex justify-between">
              <span>No. Pembelian</span>
              <span className="text-gray-900">{purchase.purchase_number}</span>
            </div>
            <div className="flex justify-between">
              <span>Total</span>
              <span className="text-gray-900">{formatIDR(purchase.grand_total)}</span>
            </div>
            <div className="flex justify-between">
              <span>Sudah Dibayar</span>
              <span className="text-emerald-700">{formatIDR(purchase.amount_paid)}</span>
            </div>
            <div className="flex justify-between border-t border-gray-200 pt-1 text-sm font-black text-red-600">
              <span>Sisa Tagihan</span>
              <span>{formatIDR(remaining)}</span>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className={labelCls}>Tanggal *</label>
              <input type="date" required className={inputCls} value={date} onChange={e => setDate(e.target.value)} />
            </div>
            <div>
              <label className={labelCls}>Kas/Bank *</label>
              <select required className={inputCls} value={accountId} onChange={e => setAccountId(e.target.value)}>
                <option value="">-- Pilih --</option>
                {paymentAccounts.map(a => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className={labelCls}>Jumlah (Rp) *</label>
              <input type="number" required min="1" max={remaining} className={inputCls} value={amount} onChange={e => setAmount(e.target.value)} />
            </div>
            <div>
              <label className={labelCls}>Selisih / Write-off (+/-)</label>
              <input type="number" className={inputCls} value={writeOff} onChange={e => setWriteOff(e.target.value)} />
            </div>
          </div>

          {(parseFloat(writeOff) || 0) !== 0 && (
            <div>
              <label className={labelCls}>Akun Write-off *</label>
              <select required className={inputCls} value={writeOffAccountId} onChange={e => setWriteOffAccountId(e.target.value)}>
                <option value="">-- Pilih Akun Selisih --</option>
                {accounts.map(a => (
                  <option key={a.id} value={a.id}>
                    ({a.code}) {a.name}
                  </option>
                ))}
              </select>
            </div>
          )}

          <div>
            <label className={labelCls}>Catatan</label>
            <textarea rows={2} className={inputCls + ' resize-none'} placeholder="No. referensi transfer, dll." value={notes} onChange={e => setNotes(e.target.value)} />
          </div>

          <div className="pt-4 border-t border-gray-100 flex justify-end gap-2">
            <button type="button" onClick={onClose} className="px-4 py-2 border border-gray-300 text-gray-600 font-bold text-xs uppercase tracking-wider rounded-lg hover:bg-gray-50 cursor-pointer">
              Batal
            </button>
            <button
              type="submit"
              disabled={loading}
              className="px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs uppercase tracking-wider rounded-lg shadow-sm disabled:opacity-50 cursor-pointer"
            >
              {loading ? 'Menyimpan...' : 'Simpan Pembayaran'}
            </button>
          </div>
        </form>
      </div>
    </div>,
    document.body
  )
}

