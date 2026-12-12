"use client"
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useModalBackHandler } from '@/hooks/useModalBackHandler'
import { Account, formatIDR, getPurchaseBalance, Purchase } from '../lib/purchaseTypes'

export type PaymentSuccessPayload = {
  purchaseId: string
  paidCash: number
  writeOff: number
  amount_paid: number
  payment_status: 'unpaid' | 'partial' | 'paid'
}

type Props = {
  isOpen: boolean
  purchase: Purchase | null
  accounts: Account[]
  businessId: string | null
  today: string
  onClose: () => void
  onPaid: (result: PaymentSuccessPayload) => void
}

const inputCls =
  'w-full px-3 py-2 border border-slate-200 rounded-md text-[13px] text-slate-800 outline-none focus:ring-2 focus:ring-blue-500/15 focus:border-blue-500 bg-white'
const labelCls = 'block text-xs font-medium text-slate-600 mb-1.5'

export function RecordPaymentModal({ isOpen, purchase, accounts, businessId, today, onClose, onPaid }: Props) {
  const [amount, setAmount] = useState('')
  const [accountId, setAccountId] = useState('')
  const [date, setDate] = useState(today)
  const [writeOff, setWriteOff] = useState('0')
  const [writeOffAccountId, setWriteOffAccountId] = useState('')
  const [notes, setNotes] = useState('')
  const [supplierCreditBal, setSupplierCreditBal] = useState(0)
  const [creditContactId, setCreditContactId] = useState<string | null>(null)
  const [useSupplierCredit, setUseSupplierCredit] = useState(false)
  const [loading, setLoading] = useState(false)
  const [successInfo, setSuccessInfo] = useState<PaymentSuccessPayload | null>(null)
  const [mounted, setMounted] = useState(false)
  const prevIsOpenRef = useRef(false)
  const isSubmittingRef = useRef(false)

  useModalBackHandler(isOpen, onClose)
  useEffect(() => setMounted(true), [])

  // One-time transition guard: reset only on closed → open
  useEffect(() => {
    if (isOpen && !prevIsOpenRef.current && purchase) {
      setAmount(String(getPurchaseBalance(purchase)))
      setAccountId('')
      setDate(today)
      setWriteOff('0')
      setWriteOffAccountId('')
      setNotes('')
      setUseSupplierCredit(false)
      setSupplierCreditBal(0)
      setCreditContactId(null)
      setSuccessInfo(null)
      if (purchase.supplier_id) {
        fetch(`/api/suppliers/credit?supplier_id=${encodeURIComponent(purchase.supplier_id)}`)
          .then(r => (r.ok ? r.json() : null))
          .then(d => {
            setSupplierCreditBal(Number(d?.balance || 0))
            setCreditContactId(d?.contact_id || null)
          })
          .catch(() => {})
      }
    }
    prevIsOpenRef.current = isOpen
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen])

  if (!isOpen || !purchase || !mounted) return null

  const remaining = getPurchaseBalance(purchase)
  const paymentAccounts = accounts.filter(a => a.type === 'ASSET' && a.code.startsWith('101'))

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (isSubmittingRef.current) return
    const amt = parseFloat(amount) || 0
    const wo = useSupplierCredit ? 0 : parseFloat(writeOff) || 0
    if (amt <= 0) return alert('Nominal pembayaran harus lebih dari 0!')
    if (!useSupplierCredit && !accountId) return alert('Pilih Kas/Bank untuk pembayaran!')
    if (useSupplierCredit && amt > supplierCreditBal) {
      return alert(`Nominal melebihi saldo kredit pemasok (${formatIDR(supplierCreditBal)})!`)
    }
    if (wo !== 0 && !writeOffAccountId) return alert('Pilih akun write-off jika ada selisih!')

    isSubmittingRef.current = true
    setLoading(true)
    try {
      const res = await fetch(`/api/purchases/${purchase.id}/pay`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(businessId ? { 'x-business-id': businessId } : {}) },
        body: JSON.stringify({
          business_id: businessId || undefined,
          amount: amt,
          payment_method_account_id: useSupplierCredit ? null : accountId,
          date,
          write_off_amount: wo,
          write_off_account_id: writeOffAccountId || null,
          notes: notes.trim() || null,
          use_supplier_credit: useSupplierCredit,
          contact_id: creditContactId
        })
      })
      const data = await res.json().catch(() => null)
      if (!res.ok) {
        throw new Error(data?.error || 'Gagal mencatat pembayaran')
      }
      const payload: PaymentSuccessPayload = {
        purchaseId: purchase.id,
        paidCash: amt,
        writeOff: wo,
        amount_paid: Number(data?.amount_paid ?? purchase.amount_paid + amt + wo),
        payment_status:
          data?.payment_status ||
          (purchase.amount_paid + amt + wo + Number(purchase.returned_payable_amount || 0) >= purchase.grand_total - 0.01
            ? 'paid'
            : 'partial')
      }
      // Inject directly into parent UI & cache immediately (0ms, no reload)
      onPaid(payload)
      setSuccessInfo(payload)
    } catch (err: unknown) {
      alert(err instanceof Error ? err.message : 'Gagal mencatat pembayaran')
    } finally {
      isSubmittingRef.current = false
      setLoading(false)
    }
  }

  return createPortal(
    <div className="fixed inset-0 bg-slate-900/40 backdrop-blur-xs flex items-center justify-center p-4 z-[1100] animate-in fade-in duration-200">
      <div className="bg-white rounded-lg shadow-lg border border-slate-200 max-w-md w-full overflow-hidden">
        <div className="bg-[#f8fafc] border-b border-slate-200 px-6 py-4 flex justify-between items-center">
          <h2 className="text-sm font-semibold text-slate-800">{successInfo ? 'Pembayaran Tersimpan' : 'Catat Pembayaran'}</h2>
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
              <h3 className="text-sm font-semibold text-slate-900">Pembayaran Berhasil Dicatat</h3>
              <p className="text-xs text-slate-500 mt-1">
                {purchase.purchase_number} · {formatIDR(successInfo.paidCash)}
                {successInfo.payment_status === 'paid' ? ' (Lunas)' : ' (Dibayar Sebagian)'}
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
          <form onSubmit={handleSubmit} className="p-6 space-y-4">
            <div className="bg-[#f8fafc] p-3.5 rounded-md border border-slate-200 text-xs text-slate-600 space-y-1.5 tabular-nums">
              <div className="flex justify-between">
                <span>No. Pembelian</span>
                <span className="font-medium text-slate-900">{purchase.purchase_number}</span>
              </div>
              <div className="flex justify-between">
                <span>Total</span>
                <span className="font-medium text-slate-900">{formatIDR(purchase.grand_total)}</span>
              </div>
              <div className="flex justify-between">
                <span>Sudah Dibayar</span>
                <span className="font-medium text-emerald-700">{formatIDR(purchase.amount_paid)}</span>
              </div>
              <div className="flex justify-between border-t border-slate-200 pt-1.5 text-[13px] font-semibold text-red-600">
                <span>Sisa Tagihan</span>
                <span>{formatIDR(remaining)}</span>
              </div>
            </div>

            {supplierCreditBal > 0 && (
              <label className="flex items-start gap-2.5 p-3 rounded-md border border-emerald-200 bg-emerald-50/60 cursor-pointer">
                <input
                  type="checkbox"
                  checked={useSupplierCredit}
                  onChange={e => {
                    const checked = e.target.checked
                    setUseSupplierCredit(checked)
                    if (checked) {
                      setAmount(String(Math.min(remaining, supplierCreditBal)))
                      setWriteOff('0')
                    } else {
                      setAmount(String(remaining))
                    }
                  }}
                  className="mt-0.5 rounded border-emerald-400 text-emerald-600"
                />
                <div className="text-xs">
                  <div className="font-semibold text-emerald-800">
                    Potong dari Kredit Pemasok (Saldo: {formatIDR(supplierCreditBal)})
                  </div>
                  <div className="text-[11px] text-emerald-700 mt-0.5">
                    Pakai saldo kredit hasil retur sebelumnya tanpa mengeluarkan kas/bank.
                  </div>
                </div>
              </label>
            )}

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className={labelCls}>Tanggal *</label>
                <input type="date" required className={inputCls} value={date} onChange={e => setDate(e.target.value)} />
              </div>
              <div>
                <label className={labelCls}>Kas/Bank *</label>
                <select
                  required={!useSupplierCredit}
                  disabled={useSupplierCredit}
                  className={inputCls + ' disabled:bg-slate-100 disabled:text-slate-400'}
                  value={accountId}
                  onChange={e => setAccountId(e.target.value)}
                >
                  <option value="">{useSupplierCredit ? 'Kredit Pemasok (105200)' : '-- Pilih --'}</option>
                  {paymentAccounts.map(a => (
                    <option key={a.id} value={a.id}>
                      {a.name}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className={labelCls}>Jumlah (Rp) *</label>
                <input
                  type="number"
                  required
                  min="1"
                  max={useSupplierCredit ? Math.min(remaining, supplierCreditBal) : remaining}
                  className={inputCls + ' text-right tabular-nums'}
                  value={amount}
                  onFocus={e => e.currentTarget.select()}
                  onChange={e => setAmount(e.target.value)}
                />
              </div>
              <div>
                <label className={labelCls}>Selisih / Write-off (+/-)</label>
                <input
                  type="number"
                  disabled={useSupplierCredit}
                  className={inputCls + ' text-right tabular-nums disabled:bg-slate-100'}
                  value={writeOff}
                  onFocus={e => e.currentTarget.select()}
                  onChange={e => setWriteOff(e.target.value)}
                />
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

            <div className="pt-4 border-t border-slate-100 flex justify-end gap-2">
              <button type="button" onClick={onClose} className="px-4 py-2 border border-slate-200 text-slate-600 font-medium text-[13px] rounded-md hover:bg-slate-50 cursor-pointer">
                Batal
              </button>
              <button
                type="submit"
                disabled={loading}
                className="px-4 py-2 bg-[#2563eb] hover:bg-[#1d4ed8] text-white font-medium text-[13px] rounded-md shadow-xs disabled:opacity-50 cursor-pointer"
              >
                {loading ? 'Menyimpan...' : 'Simpan Pembayaran'}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>,
    document.body
  )
}
