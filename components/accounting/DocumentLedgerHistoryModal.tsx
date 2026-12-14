"use client"

import { useEffect, useState } from 'react'
import { supabase } from '@/lib/supabase'
import { FullScreenModal } from '@/components/ui/FullScreenModal'
import { formatDisplayDate } from '@/lib/timeUtils'

export interface DocumentLedgerHistoryModalProps {
  isOpen: boolean
  onClose: () => void
  documentId: string
  documentNumber: string
  businessId: string
  timezone?: string
  paymentHistory?: Array<{
    id: string
    date?: string
    created_at?: string
    amount: number
    payment_kind?: string
    payment_method?: string
    payment_account?: { id?: string; code?: string; name?: string } | null
    notes?: string | null
    void_reason?: string | null
    is_voided?: boolean
  }>
  initialTab?: 'journal' | 'stock' | 'payments'
}

const historyMemCache = new Map<string, { transactions: any[]; stockMoves: any[]; ts: number }>()

const formatIDR = (val: number) =>
  new Intl.NumberFormat('id-ID', {
    style: 'currency',
    currency: 'IDR',
    maximumFractionDigits: 0
  }).format(Number(val) || 0)

export function DocumentLedgerHistoryModal({
  isOpen,
  onClose,
  documentId,
  documentNumber,
  businessId,
  timezone = 'Asia/Jakarta',
  paymentHistory = [],
  initialTab = 'journal'
}: DocumentLedgerHistoryModalProps) {
  const [activeTab, setActiveTab] = useState<'journal' | 'stock' | 'payments'>(initialTab)
  const [transactions, setTransactions] = useState<any[]>([])
  const [stockMoves, setStockMoves] = useState<any[]>([])
  const [loadingJournal, setLoadingJournal] = useState(false)
  const [loadingStock, setLoadingStock] = useState(false)

  useEffect(() => {
    if (!isOpen) return
    setActiveTab(initialTab)
  }, [isOpen, initialTab])

  useEffect(() => {
    if (!isOpen || !documentId || !businessId) return
    let cancelled = false
    const cacheKey = `${businessId}:${documentId}`
    const cached = historyMemCache.get(cacheKey)
    if (cached && Date.now() - cached.ts < 60000) {
      setTransactions(cached.transactions)
      setStockMoves(cached.stockMoves)
      setLoadingJournal(false)
      setLoadingStock(false)
    } else {
      setLoadingJournal(true)
      setLoadingStock(true)
    }

    const loadAll = async () => {

      const selectStockCols = `
        id,
        created_at,
        type,
        qty,
        bucket,
        system_stock,
        reference,
        variant_id,
        origin_location_id,
        products (
          name,
          sku,
          product_variants (
            id,
            name,
            sku
          )
        )
      `

      const [txRes, stockRes, rmaRes] = await Promise.all([
        supabase
          .from('transactions')
          .select('id, date, description, journal_lines(id, debit, credit, accounts(code, name))')
          .eq('order_id', documentId)
          .order('date', { ascending: true }),
        supabase
          .from('v_stock_moves_ledger')
          .select(selectStockCols)
          .eq('source_id', documentId)
          .order('created_at', { ascending: false }),
        Promise.resolve(
          supabase
            .from('rma_requests')
            .select('rma_number')
            .eq('order_id', documentId)
            .eq('business_id', businessId)
        ).catch(() => ({ data: null }))
      ])

      if (cancelled) return
      const nextTxs = Array.isArray(txRes.data) ? txRes.data : []
      setTransactions(nextTxs)

      let combinedMoves: any[] = Array.isArray(stockRes.data) ? stockRes.data : []
      const rmaNumbers = ((rmaRes as any)?.data || [])
        .map((r: any) => String(r.rma_number || '').trim())
        .filter(Boolean)

      if (rmaNumbers.length > 0) {
        const orClauses = rmaNumbers.map((num: string) => `reference.ilike.${num}%`).join(',')
        const { data: rmaMoves } = await supabase
          .from('v_stock_moves_ledger')
          .select(selectStockCols)
          .eq('business_id', businessId)
          .or(orClauses)
          .order('created_at', { ascending: false })
        if (!cancelled && Array.isArray(rmaMoves) && rmaMoves.length > 0) {
          const seen = new Set(combinedMoves.map(m => m.id))
          for (const rm of rmaMoves) {
            if (!seen.has(rm.id)) combinedMoves.push(rm)
          }
          combinedMoves.sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())
        }
      }

      if (cancelled) return
      setStockMoves(combinedMoves)
      historyMemCache.set(cacheKey, { transactions: nextTxs, stockMoves: combinedMoves, ts: Date.now() })
      setLoadingJournal(false)
      setLoadingStock(false)
    }

    loadAll()
    return () => {
      cancelled = true
    }
  }, [isOpen, documentId, businessId])

  return (
    <FullScreenModal
      isOpen={isOpen}
      onClose={onClose}
      title={`Jurnal & Riwayat — ${documentNumber}`}
      description="Audit jejak akuntansi double-entry, mutasi kartu stok, dan riwayat pembayaran"
      desktopSize="lg"
    >
      <div className="p-4 sm:p-5 space-y-4">
        {/* Zoho/Xero Segmented Tabs */}
        <div className="inline-flex rounded-md border border-slate-200 bg-slate-100/70 p-0.5 text-xs font-medium">
          <button
            type="button"
            onClick={() => setActiveTab('journal')}
            className={`px-3 py-1.5 rounded transition cursor-pointer ${
              activeTab === 'journal' ? 'bg-white text-slate-900 shadow-xs font-semibold' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Jurnal Akuntansi ({transactions.length})
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('stock')}
            className={`px-3 py-1.5 rounded transition cursor-pointer ${
              activeTab === 'stock' ? 'bg-white text-slate-900 shadow-xs font-semibold' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Riwayat Stok ({stockMoves.length})
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('payments')}
            className={`px-3 py-1.5 rounded transition cursor-pointer ${
              activeTab === 'payments' ? 'bg-white text-slate-900 shadow-xs font-semibold' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Riwayat Pembayaran ({paymentHistory.length})
          </button>
        </div>

        {/* Tab 1: General Ledger */}
        {activeTab === 'journal' && (
          <div className="space-y-3">
            {loadingJournal ? (
              <div className="p-8 text-center text-xs text-slate-400">Memuat jurnal akuntansi...</div>
            ) : transactions.length === 0 ? (
              <div className="p-8 text-center text-xs text-slate-400 bg-slate-50 rounded-lg border border-slate-200">
                Belum ada jurnal akuntansi tercatat untuk dokumen ini.
              </div>
            ) : (
              transactions.map(tx => {
                const lines = Array.isArray(tx.journal_lines) ? tx.journal_lines : []
                const totalDebit = lines.reduce((s: number, l: any) => s + Number(l.debit || 0), 0)
                const totalCredit = lines.reduce((s: number, l: any) => s + Number(l.credit || 0), 0)
                return (
                  <div key={tx.id} className="bg-white border border-slate-200 rounded-lg overflow-hidden">
                    <div className="px-4 py-2.5 bg-slate-50 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2 text-xs">
                      <span className="font-semibold text-slate-800">{tx.description || 'Jurnal Transaksi'}</span>
                      <span className="text-slate-500 tabular-nums">{formatDisplayDate(tx.date, 'medium', timezone)}</span>
                    </div>
                    <div className="overflow-x-auto">
                      <table className="w-full text-left border-collapse text-xs">
                        <thead>
                          <tr className="border-b border-slate-100 text-[11px] font-semibold uppercase text-slate-400">
                            <th className="py-2 px-4">Akun COA</th>
                            <th className="py-2 px-3 text-right">Debit</th>
                            <th className="py-2 px-4 text-right">Kredit</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {lines.map((l: any) => (
                            <tr key={l.id}>
                              <td className="py-2 px-4 text-slate-700">
                                <span className="font-mono text-[11px] text-slate-400 mr-1.5">{l.accounts?.code || '-'}</span>
                                <span className="font-medium">{l.accounts?.name || 'Akun'}</span>
                              </td>
                              <td className="py-2 px-3 text-right tabular-nums text-slate-800">
                                {Number(l.debit || 0) > 0 ? formatIDR(l.debit) : '—'}
                              </td>
                              <td className="py-2 px-4 text-right tabular-nums text-slate-800">
                                {Number(l.credit || 0) > 0 ? formatIDR(l.credit) : '—'}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                        <tfoot>
                          <tr className="bg-slate-50/70 border-t border-slate-200 font-semibold text-slate-800">
                            <td className="py-2 px-4">Total</td>
                            <td className="py-2 px-3 text-right tabular-nums">{formatIDR(totalDebit)}</td>
                            <td className="py-2 px-4 text-right tabular-nums">{formatIDR(totalCredit)}</td>
                          </tr>
                        </tfoot>
                      </table>
                    </div>
                  </div>
                )
              })
            )}
          </div>
        )}

        {/* Tab 2: Stock Movements */}
        {activeTab === 'stock' && (
          <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
            {loadingStock ? (
              <div className="p-8 text-center text-xs text-slate-400">Memuat riwayat stok...</div>
            ) : stockMoves.length === 0 ? (
              <div className="p-8 text-center text-xs text-slate-400">
                Belum ada mutasi kartu stok untuk dokumen ini.
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                    <thead>
                      <tr className="bg-slate-50 border-b border-slate-200 text-[11px] font-semibold uppercase text-slate-500">
                        <th className="py-2.5 px-4">Waktu</th>
                        <th className="py-2.5 px-3">Produk / Varian</th>
                        <th className="py-2.5 px-3">Tipe</th>
                        <th className="py-2.5 px-3">Lokasi</th>
                        <th className="py-2.5 px-3 text-right">Qty</th>
                        <th className="py-2.5 px-4 text-right">Saldo</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {stockMoves.map(m => {
                        const prodName = m.products?.name || 'Produk'
                        const matchedVar = m.variant_id && Array.isArray(m.products?.product_variants)
                          ? m.products.product_variants.find((v: any) => v.id === m.variant_id)
                          : null
                        const varName = matchedVar?.name ? ` - ${matchedVar.name}` : ''
                        const rawQty = Math.abs(Number(m.qty || 0))
                        const isPositive = m.type === 'receipt' || m.type === 'refund' || (m.type === 'adjustment' && !m.origin_location_id)
                        const signedQty = isPositive ? rawQty : -rawQty
                        return (
                          <tr key={m.id}>
                            <td className="py-2.5 px-4 text-slate-500 tabular-nums whitespace-nowrap">
                              {formatDisplayDate(m.created_at, 'medium', timezone)}
                            </td>
                            <td className="py-2.5 px-3">
                              <div className="font-medium text-slate-800">{prodName}{varName}</div>
                              {m.reference && <div className="text-[10.5px] text-slate-400 font-mono">{m.reference}</div>}
                            </td>
                            <td className="py-2.5 px-3 text-slate-600 capitalize">{m.type || '-'}</td>
                            <td className="py-2.5 px-3 text-slate-500">{m.bucket || 'main'}</td>
                            <td className={`py-2.5 px-3 text-right font-semibold tabular-nums ${signedQty < 0 ? 'text-rose-600' : 'text-emerald-700'}`}>
                              {signedQty > 0 ? `+${signedQty}` : signedQty}
                            </td>
                            <td className="py-2.5 px-4 text-right text-slate-600 tabular-nums">
                              {m.system_stock !== undefined && m.system_stock !== null ? m.system_stock : '—'}
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                </table>
              </div>
            )}
          </div>
        )}

        {/* Tab 3: Payment Audit History */}
        {activeTab === 'payments' && (
          <div className="bg-white border border-slate-200 rounded-lg overflow-hidden">
            {paymentHistory.length === 0 ? (
              <div className="p-8 text-center text-xs text-slate-400">
                Belum ada log riwayat pembayaran pada tabel pembayaran.
              </div>
            ) : (
              <div className="divide-y divide-slate-100 text-xs">
                {paymentHistory.map(p => {
                  const isVoid = p.payment_kind === 'void' || p.is_voided
                  return (
                    <div key={p.id} className="px-4 py-3 flex items-center justify-between gap-3">
                      <div className="min-w-0">
                        <div className={`font-medium ${isVoid ? 'line-through text-slate-400' : 'text-slate-800'}`}>
                          {p.payment_account?.code ? `(${p.payment_account.code}) ${p.payment_account.name}` : p.payment_method || 'Pembayaran'}
                          {p.payment_kind === 'void' && <span className="ml-2 text-[10px] px-1.5 py-0.5 rounded bg-rose-50 text-rose-700 no-underline">Void</span>}
                          {p.payment_kind === 'refund' && <span className="ml-2 text-[10px] px-1.5 py-0.5 rounded bg-amber-50 text-amber-700">Refund</span>}
                        </div>
                        <div className="text-[11px] text-slate-400 mt-0.5">
                          {formatDisplayDate(p.date || p.created_at || '', 'medium', timezone)}
                          {p.void_reason ? ` · Alasan: ${p.void_reason}` : p.notes ? ` · ${p.notes}` : ''}
                        </div>
                      </div>
                      <span className={`font-semibold tabular-nums shrink-0 ${isVoid ? 'line-through text-slate-400' : 'text-emerald-700'}`}>
                        {formatIDR(p.amount)}
                      </span>
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        )}
      </div>
    </FullScreenModal>
  )
}

