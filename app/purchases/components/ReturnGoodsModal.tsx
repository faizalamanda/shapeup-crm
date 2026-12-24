"use client"
import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useModalBackHandler } from '@/hooks/useModalBackHandler'
import { resolvePurchaseItemNetUnitPrice } from '@/lib/taxEngine'
import { Account, formatIDR, getPurchaseBalance, Purchase, PurchaseItemRow } from '../lib/purchaseTypes'

export type ReturnSuccessPayload = {
  purchaseId: string
  return_number: string
  total: number
  payable_reduced_amount: number
  payment_status: 'unpaid' | 'partial' | 'paid'
}

type Props = {
  isOpen: boolean
  purchase: Purchase | null
  accounts: Account[]
  businessId: string | null
  today: string
  onClose: () => void
  onReturned: (result: ReturnSuccessPayload) => void
}

const inputCls =
  'w-full px-3 py-2 border border-slate-200 rounded-md text-[13px] text-slate-800 outline-none focus:ring-2 focus:ring-blue-500/15 focus:border-blue-500 bg-white'
const labelCls = 'block text-xs font-medium text-slate-600 mb-1.5'

export function ReturnGoodsModal({
  isOpen,
  purchase,
  accounts,
  businessId,
  today,
  onClose,
  onReturned
}: Props) {
  const [detailPurchase, setDetailPurchase] = useState<Purchase | null>(null)
  const [items, setItems] = useState<PurchaseItemRow[]>([])
  const [qtyMap, setQtyMap] = useState<Record<string, number>>({})
  const [returnDate, setReturnDate] = useState(today)
  const [settlement, setSettlement] = useState<'reduce_payable' | 'cash_refund' | 'supplier_credit'>('reduce_payable')
  const [refundAccountId, setRefundAccountId] = useState('')
  const [includeTax, setIncludeTax] = useState(true)
  const [taxReturnNumber, setTaxReturnNumber] = useState('')
  const [reason, setReason] = useState('')
  const [loadingItems, setLoadingItems] = useState(false)
  const [saving, setSaving] = useState(false)
  const [successInfo, setSuccessInfo] = useState<ReturnSuccessPayload | null>(null)
  const [mounted, setMounted] = useState(false)
  const prevIsOpenRef = useRef(false)
  const isSubmittingRef = useRef(false)

  useModalBackHandler(isOpen, onClose)
  useEffect(() => setMounted(true), [])

  useEffect(() => {
    if (isOpen && !prevIsOpenRef.current && purchase) {
      const remaining = getPurchaseBalance(purchase)
      setReturnDate(today)
      setSettlement(remaining > 0.01 ? 'reduce_payable' : 'cash_refund')
      setRefundAccountId('')
      setIncludeTax(Number(purchase.tax_total || 0) > 0 && purchase.tax_creditable !== false)
      setTaxReturnNumber('')
      setReason('')
      setSuccessInfo(null)
      setDetailPurchase(purchase)
      setLoadingItems(true)

      const bizParam = businessId ? `&business_id=${encodeURIComponent(businessId)}` : ''
      fetch(`/api/purchases?id=${encodeURIComponent(purchase.id)}${bizParam}`, {
        headers: businessId ? { 'x-business-id': businessId } : undefined
      })
        .then(r => (r.ok ? r.json() : null))
        .then(data => {
          if (data) setDetailPurchase(data)
          const rows: PurchaseItemRow[] = Array.isArray(data?.purchase_items) ? data.purchase_items : []
          setItems(rows)
          const initial: Record<string, number> = {}
          for (const row of rows) {
            initial[row.id] = 0
          }
          setQtyMap(initial)
        })
        .catch(() => setItems([]))
        .finally(() => setLoadingItems(false))
    }
    prevIsOpenRef.current = isOpen
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen])

  const activePurchase = detailPurchase || purchase
  const remainingPayable = activePurchase ? getPurchaseBalance(activePurchase) : 0
  const hasCreditableTax = Boolean(
    activePurchase &&
      Number(activePurchase.tax_total || 0) > 0 &&
      activePurchase.tax_creditable !== false
  )

  const preview = useMemo(() => {
    if (!activePurchase) return { subtotal: 0, tax: 0, total: 0 }
    const sub = Number(activePurchase.subtotal || 0)
    const disc = Number(activePurchase.discount_amount || 0)
    const netBase = Math.max(0, sub - disc)
    const discRatio = sub > 0 ? netBase / sub : 1
    const taxTotal = Number(activePurchase.tax_total || 0)
    const isTaxCreditable = activePurchase.tax_creditable !== false
    const taxMode = activePurchase.tax_mode || 'exclusive'
    let taxPerDpp = 0
    if (hasCreditableTax && includeTax && netBase > 0 && taxTotal > 0) {
      taxPerDpp =
        taxMode === 'inclusive'
          ? taxTotal / Math.max(1, netBase - taxTotal)
          : taxTotal / netBase
    }

    let estSub = 0
    let estTax = 0
    for (const it of items) {
      const q = Math.max(0, Number(qtyMap[it.id]) || 0)
      if (q <= 0) continue
      const netUnitPrice = resolvePurchaseItemNetUnitPrice(it, activePurchase.items_json)
      const gross = netUnitPrice * discRatio * q
      if (hasCreditableTax && includeTax && taxPerDpp > 0) {
        if (taxMode === 'inclusive') {
          const dpp = Math.round(gross / (1 + taxPerDpp))
          estSub += dpp
          estTax += Math.round(gross - dpp)
        } else {
          const dpp = Math.round(gross)
          estSub += dpp
          estTax += Math.round(gross * taxPerDpp)
        }
      } else if (!isTaxCreditable && taxTotal > 0 && taxMode === 'exclusive' && netBase > 0) {
        const nonCredRatio = taxTotal / netBase
        estSub += Math.round(gross * (1 + nonCredRatio))
      } else {
        estSub += Math.round(gross)
      }
    }
    return { subtotal: estSub, tax: estTax, total: estSub + estTax }
  }, [activePurchase, items, qtyMap, hasCreditableTax, includeTax])

  if (!isOpen || !purchase || !mounted) return null

  const paymentAccounts = accounts.filter(a => a.type === 'ASSET' && a.code.startsWith('101'))
  const excessOverPayable =
    settlement === 'reduce_payable' ? Math.max(0, preview.total - remainingPayable) : 0
  const needsCashAccount =
    settlement === 'cash_refund' || (settlement === 'reduce_payable' && excessOverPayable > 0)

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (isSubmittingRef.current) return
    const payloadItems = items
      .map(it => ({
        purchase_item_id: it.id,
        quantity: Math.max(0, Number(qtyMap[it.id]) || 0)
      }))
      .filter(it => it.quantity > 0)

    if (payloadItems.length === 0) {
      return alert('Pilih minimal 1 barang dengan jumlah retur > 0.')
    }
    if (settlement === 'cash_refund' && !refundAccountId) {
      return alert('Pilih rekening Kas / Bank penerima dana refund.')
    }

    isSubmittingRef.current = true
    setSaving(true)
    try {
      const res = await fetch(`/api/purchases/${purchase.id}/returns`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(businessId ? { 'x-business-id': businessId } : {})
        },
        body: JSON.stringify({
          business_id: businessId || undefined,
          return_date: returnDate,
          settlement_method: settlement,
          refund_account_id: refundAccountId || null,
          include_tax: hasCreditableTax ? includeTax : false,
          tax_return_number: taxReturnNumber.trim() || null,
          reason: reason.trim() || null,
          items: payloadItems
        })
      })
      const data = await res.json().catch(() => null)
      if (!res.ok) {
        throw new Error(data?.error || 'Gagal mencatat retur pembelian')
      }
      const result: ReturnSuccessPayload = {
        purchaseId: purchase.id,
        return_number: String(data?.return_number || ''),
        total: Number(data?.total || preview.total),
        payable_reduced_amount: Number(data?.payable_reduced_amount || 0),
        payment_status: data?.payment_status || purchase.payment_status
      }
      onReturned(result)
      setSuccessInfo(result)
    } catch (err: unknown) {
      alert(err instanceof Error ? err.message : 'Gagal mencatat retur pembelian')
    } finally {
      isSubmittingRef.current = false
      setSaving(false)
    }
  }

  return createPortal(
    <div className="fixed inset-0 bg-slate-900/40 backdrop-blur-xs flex items-center justify-center p-4 z-[1100] animate-in fade-in duration-200">
      <div className="bg-white rounded-lg shadow-lg border border-slate-200 max-w-2xl w-full overflow-hidden flex flex-col max-h-[90vh]">
        <div className="bg-[#f8fafc] border-b border-slate-200 px-6 py-4 flex justify-between items-center shrink-0">
          <div>
            <h2 className="text-sm font-semibold text-slate-800">
              {successInfo ? 'Retur Pembelian Tercatat' : 'Retur Barang ke Pemasok'}
            </h2>
            <p className="text-xs text-slate-500 mt-0.5">
              {purchase.purchase_number} • {purchase.suppliers?.name || 'Pemasok Umum'}
            </p>
          </div>
          <button
            onClick={onClose}
            className="text-slate-400 hover:text-slate-600 text-sm cursor-pointer"
            aria-label="Tutup"
          >
            ✕
          </button>
        </div>

        {successInfo ? (
          <div className="p-6 text-center space-y-4">
            <div className="w-12 h-12 mx-auto rounded-full bg-emerald-50 border border-emerald-200 flex items-center justify-center text-emerald-600 text-xl font-bold">
              ✓
            </div>
            <div>
              <p className="text-sm font-semibold text-slate-900">
                Retur {successInfo.return_number} berhasil diposting!
              </p>
              <p className="text-xs text-slate-500 mt-1">
                Total nilai retur: <span className="font-semibold text-slate-800">{formatIDR(successInfo.total)}</span>
                . Stok gudang &amp; jurnal akuntansi sudah diperbarui otomatis.
              </p>
            </div>
            <button
              type="button"
              onClick={onClose}
              className="w-full py-2.5 bg-blue-600 hover:bg-blue-700 text-white font-semibold rounded-md text-xs cursor-pointer"
            >
              Selesai
            </button>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="p-6 space-y-4 overflow-y-auto">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className={labelCls}>Tanggal Retur</label>
                <input
                  type="date"
                  required
                  value={returnDate}
                  onChange={e => setReturnDate(e.target.value)}
                  className={inputCls}
                />
              </div>
              <div>
                <label className={labelCls}>Alasan Retur</label>
                <input
                  type="text"
                  value={reason}
                  onChange={e => setReason(e.target.value)}
                  placeholder="Misal: Barang cacat / salah kirim"
                  className={inputCls}
                />
              </div>
            </div>

            <div className="border border-slate-200 rounded-md overflow-hidden">
              <div className="bg-slate-50 px-3 py-2 border-b border-slate-200 text-[11px] font-semibold text-slate-600 uppercase tracking-wider flex justify-between">
                <span>Item yang Diretur (Barang Diterima)</span>
                <button
                  type="button"
                  onClick={() => {
                    const all: Record<string, number> = {}
                    for (const it of items) {
                      all[it.id] = Math.max(0, Number(it.qty_received || 0) - Number(it.qty_returned || 0))
                    }
                    setQtyMap(all)
                  }}
                  className="text-blue-600 hover:underline normal-case font-medium cursor-pointer"
                >
                  Retur Semua Sisa
                </button>
              </div>
              {loadingItems ? (
                <div className="p-4 text-xs text-slate-400 text-center">Memuat daftar item...</div>
              ) : (
                <div className="divide-y divide-slate-100">
                  {items.map(it => {
                    const maxRet = Math.max(0, Number(it.qty_received || 0) - Number(it.qty_returned || 0))
                    return (
                      <div key={it.id} className="px-3 py-2.5 flex items-center justify-between gap-3">
                        <div className="min-w-0">
                          <div className="text-[13px] font-medium text-slate-800 truncate">{it.description}</div>
                          <div className="text-[11px] text-slate-500">
                            Diterima: {it.qty_received} • Sudah diretur: {it.qty_returned || 0} • Maks: {maxRet}
                          </div>
                        </div>
                        <input
                          type="number"
                          min={0}
                          max={maxRet}
                          step="any"
                          disabled={maxRet <= 0}
                          value={qtyMap[it.id] ?? 0}
                          onChange={e =>
                            setQtyMap(prev => ({
                              ...prev,
                              [it.id]: Math.min(maxRet, Math.max(0, Number(e.target.value) || 0))
                            }))
                          }
                          className="w-24 px-2.5 py-1.5 border border-slate-200 rounded-md text-right text-xs font-semibold text-slate-800 disabled:bg-slate-100"
                        />
                      </div>
                    )
                  })}
                </div>
              )}
            </div>

            {hasCreditableTax && (
              <div className="rounded-md border border-blue-100 bg-blue-50/50 p-3 space-y-2">
                <label className="flex items-center gap-2 text-xs font-medium text-slate-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={includeTax}
                    onChange={e => setIncludeTax(e.target.checked)}
                    className="rounded border-slate-300 text-blue-600"
                  />
                  <span>Sertakan Pengembalian PPN Masukan (Nota Retur Pajak)</span>
                </label>
                {includeTax && (
                  <input
                    type="text"
                    value={taxReturnNumber}
                    onChange={e => setTaxReturnNumber(e.target.value)}
                    placeholder="No. Nota Retur Pajak / Coretax (opsional)"
                    className={inputCls}
                  />
                )}
              </div>
            )}

            <div className="space-y-2">
              <label className={labelCls}>Penyelesaian Dana Retur</label>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                <button
                  type="button"
                  disabled={remainingPayable <= 0.01}
                  onClick={() => setSettlement('reduce_payable')}
                  className={`px-3 py-2 rounded-md border text-xs font-medium text-left cursor-pointer disabled:opacity-45 disabled:cursor-not-allowed ${
                    settlement === 'reduce_payable'
                      ? 'border-blue-600 bg-blue-50 text-blue-700'
                      : 'border-slate-200 text-slate-700 hover:bg-slate-50'
                  }`}
                >
                  <div>Potong Hutang</div>
                  <div className="text-[10px] text-slate-500 mt-0.5">
                    Sisa hutang: {formatIDR(remainingPayable)}
                  </div>
                </button>
                <button
                  type="button"
                  onClick={() => setSettlement('cash_refund')}
                  className={`px-3 py-2 rounded-md border text-xs font-medium text-left cursor-pointer ${
                    settlement === 'cash_refund'
                      ? 'border-blue-600 bg-blue-50 text-blue-700'
                      : 'border-slate-200 text-slate-700 hover:bg-slate-50'
                  }`}
                >
                  <div>Refund Kas / Bank</div>
                  <div className="text-[10px] text-slate-500 mt-0.5">Pemasok transfer balik</div>
                </button>
                <button
                  type="button"
                  onClick={() => setSettlement('supplier_credit')}
                  className={`px-3 py-2 rounded-md border text-xs font-medium text-left cursor-pointer ${
                    settlement === 'supplier_credit'
                      ? 'border-blue-600 bg-blue-50 text-blue-700'
                      : 'border-slate-200 text-slate-700 hover:bg-slate-50'
                  }`}
                >
                  <div>Kredit Pemasok</div>
                  <div className="text-[10px] text-slate-500 mt-0.5">Potong tagihan berikutnya</div>
                </button>
              </div>
            </div>

            {needsCashAccount && (
              <div>
                <label className={labelCls}>
                  Rekening Kas / Bank Penerima Refund
                  {settlement === 'reduce_payable' && excessOverPayable > 0
                    ? ` (Kelebihan: ${formatIDR(excessOverPayable)})`
                    : ''}
                </label>
                <select
                  required={settlement === 'cash_refund'}
                  value={refundAccountId}
                  onChange={e => setRefundAccountId(e.target.value)}
                  className={inputCls}
                >
                  <option value="">-- Pilih Kas / Bank --</option>
                  {paymentAccounts.map(a => (
                    <option key={a.id} value={a.id}>
                      {a.code} - {a.name}
                    </option>
                  ))}
                </select>
              </div>
            )}

            <div className="bg-slate-50 border border-slate-200 rounded-md p-3 text-xs space-y-1">
              <div className="flex justify-between text-slate-600">
                <span>Subtotal Barang (DPP)</span>
                <span className="tabular-nums">{formatIDR(preview.subtotal)}</span>
              </div>
              {preview.tax > 0 && (
                <div className="flex justify-between text-slate-600">
                  <span>PPN Masukan Dikembalikan</span>
                  <span className="tabular-nums">{formatIDR(preview.tax)}</span>
                </div>
              )}
              <div className="flex justify-between font-bold text-slate-900 pt-1 border-t border-slate-200">
                <span>Estimasi Total Retur</span>
                <span className="tabular-nums">{formatIDR(preview.total)}</span>
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-2 border-t border-slate-100">
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2 text-xs font-medium text-slate-600 hover:bg-slate-100 rounded-md cursor-pointer"
              >
                Batal
              </button>
              <button
                type="submit"
                disabled={saving || preview.total <= 0}
                className="px-4 py-2 bg-rose-600 hover:bg-rose-700 text-white text-xs font-semibold rounded-md disabled:opacity-50 cursor-pointer"
              >
                {saving ? 'Memproses...' : 'Posting Retur Pembelian'}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>,
    document.body
  )
}

