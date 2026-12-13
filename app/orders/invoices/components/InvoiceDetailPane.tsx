"use client"

import { useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { extractOrderTaxSummary } from '@/lib/taxEngine'
import { formatDisplayDate } from '@/lib/timeUtils'
import { formatIDR, InvoiceRecord } from '../lib/invoiceTypes'
import { setCachedInvoiceDetail } from '../lib/invoiceCache'

interface InvoiceDetailPaneProps {
  invoice: InvoiceRecord
  businessId: string
  businessName?: string
  timezone?: string
  inModal?: boolean
  onClose: () => void
  onInvoiceUpdated?: (updated: InvoiceRecord) => void
}

type PaymentRow = {
  id: string
  date?: string
  created_at?: string
  amount: number
  payment_method?: string
  payment_account?: { id?: string; code?: string; name?: string } | null
  notes?: string | null
  is_voided?: boolean
}

export function InvoiceDetailPane({
  invoice,
  businessId,
  businessName = 'Bisnis Saya',
  timezone = 'Asia/Jakarta',
  inModal = false,
  onClose,
  onInvoiceUpdated
}: InvoiceDetailPaneProps) {
  const [detailData, setDetailData] = useState<InvoiceRecord | null>(null)
  const [payments, setPayments] = useState<PaymentRow[]>([])
  const [loadingPayments, setLoadingPayments] = useState(false)

  useEffect(() => {
    setDetailData(null)
    setPayments([])
    if (!invoice?.id || !businessId) return

    let cancelled = false
    setLoadingPayments(true)
    fetch(`/api/orders/invoices/${invoice.id}?business_id=${encodeURIComponent(businessId)}`)
      .then(r => r.json())
      .then(json => {
        if (cancelled) return
        if (json?.success && json.invoice) {
          setDetailData(json.invoice)
          setCachedInvoiceDetail(businessId, json.invoice)
          onInvoiceUpdated?.(json.invoice)
          const activePays = Array.isArray(json.invoice.payments) ? json.invoice.payments : []
          setPayments(activePays)
        }
      })
      .catch(() => {
        /* graceful fallback to list row */
      })
      .finally(() => {
        if (!cancelled) setLoadingPayments(false)
      })

    return () => {
      cancelled = true
    }
  }, [invoice?.id, businessId, onInvoiceUpdated])

  const inv = detailData || invoice
  const raw = (inv.raw_source_data || {}) as Record<string, any>
  const items = Array.isArray(inv.items_json) ? inv.items_json : []

  // Legacy-safe payment normalization
  const grandTotal = Number(inv.grand_total || 0)
  const normalizedPayStatus =
    inv.payment_status ||
    (inv.status === 'completed'
      ? 'paid'
      : Number(inv.amount_paid || 0) >= grandTotal - 0.01 && grandTotal > 0
        ? 'paid'
        : Number(inv.amount_paid || 0) > 0
          ? 'partial'
          : 'unpaid')
  const normalizedAmountPaid =
    normalizedPayStatus === 'paid' && !Number(inv.amount_paid) && payments.length === 0
      ? grandTotal
      : Number(inv.amount_paid || 0)
  const remainingBalance = Math.max(0, grandTotal - normalizedAmountPaid)

  const taxSummary = useMemo(() => extractOrderTaxSummary(inv), [inv])
  const customRatioLine = useMemo(
    () => taxSummary.taxLines.find(l => typeof l.dpp_ratio === 'number' && l.dpp_ratio > 0 && l.dpp_ratio < 0.9999),
    [taxSummary.taxLines]
  )
  const showDppRow = (taxSummary.isInclusive && taxSummary.salesTaxTotal > 0) || Boolean(customRatioLine)
  const primaryDpp = customRatioLine
    ? customRatioLine.taxable_amount
    : Number(
        raw?.net_revenue_subtotal ??
          Math.max(
            0,
            Number(inv.subtotal || 0) - Number(inv.discount_amount || 0) - taxSummary.salesTaxTotal
          )
      )
  const dppLabelSuffix = customRatioLine
    ? Math.abs((customRatioLine.dpp_ratio ?? 1) - 11 / 12) < 0.001
      ? ' (11/12)'
      : ` (${Math.round((customRatioLine.dpp_ratio ?? 1) * 1000) / 10}%)`
    : ''

  const channel = raw?.source_order?.channel || inv.source_platform || 'Invoice'
  const refNo = raw?.source_order?.reference_no

  const payBadge = () => {
    if (inv.status === 'cancelled') {
      return <span className="px-2 py-0.5 text-[11px] font-semibold rounded bg-rose-50 text-rose-700 border border-rose-200">Batal</span>
    }
    if (inv.status === 'pending') {
      return <span className="px-2 py-0.5 text-[11px] font-semibold rounded bg-amber-50 text-amber-700 border border-amber-200">Draft</span>
    }
    if (normalizedPayStatus === 'paid') {
      return <span className="px-2 py-0.5 text-[11px] font-semibold rounded bg-emerald-50 text-emerald-700 border border-emerald-200">Lunas</span>
    }
    if (normalizedPayStatus === 'partial') {
      return <span className="px-2 py-0.5 text-[11px] font-semibold rounded bg-amber-50 text-amber-700 border border-amber-200">Sebagian (DP)</span>
    }
    return <span className="px-2 py-0.5 text-[11px] font-semibold rounded bg-rose-50 text-rose-700 border border-rose-200">Belum Bayar</span>
  }

  return (
    <section
      className={`bg-[#f3f4f6] ${
        inModal
          ? 'min-h-full'
          : 'border border-slate-200 rounded-lg overflow-hidden sticky top-[68px] z-20 min-w-0'
      }`}
    >
      {/* Zoho-style Sticky Action Toolbar */}
      <div
        className={`px-4 py-2.5 border-b border-slate-200 bg-white flex flex-wrap items-center justify-between gap-2 ${
          inModal ? 'sticky top-0 z-10' : ''
        }`}
      >
        <div className="flex items-center gap-2 min-w-0">
          {!inModal && (
            <h2 className="text-sm font-semibold text-slate-900 truncate">{inv.order_number}</h2>
          )}
          {payBadge()}
        </div>

        <div className="flex items-center gap-1.5 flex-wrap">
          <Link
            href={`/orders/invoices/${inv.id}`}
            className="px-2.5 py-1.5 text-xs font-semibold rounded-md bg-blue-600 hover:bg-blue-700 text-white transition-colors"
          >
            Detail, Bayar & Cetak
          </Link>
          {inv.status !== 'cancelled' && (
            <Link
              href={`/orders/invoices/${inv.id}/edit`}
              className="px-2.5 py-1.5 text-xs font-medium rounded-md border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 transition-colors"
            >
              Edit
            </Link>
          )}
          {!inModal && (
            <button
              type="button"
              onClick={onClose}
              className="p-1.5 text-slate-400 hover:text-slate-700 rounded-md hover:bg-slate-100 cursor-pointer"
              title="Tutup panel"
              aria-label="Tutup panel"
            >
              <svg className="w-4 h-4" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="M18 6 6 18" /><path d="m6 6 12 12" />
              </svg>
            </button>
          )}
        </div>
      </div>

      {/* Scrollable Document Body */}
      <div className={inModal ? 'p-4 space-y-4' : 'p-4 space-y-4 max-h-[calc(100vh-7.5rem)] overflow-y-auto'}>
        {/* Paper Document Card */}
        <div className="bg-white border border-slate-200 rounded-lg shadow-xs p-5 space-y-5">
          {/* Header */}
          <div className="flex flex-wrap justify-between items-start gap-4 pb-4 border-b border-slate-100">
            <div>
              <div className="text-[11px] font-medium text-slate-400 uppercase tracking-wider">
                {raw.custom_title || 'INVOICE'}
              </div>
              <div className="text-base font-bold text-slate-900 mt-0.5">{inv.order_number}</div>
              <div className="text-xs text-slate-500 mt-0.5">{businessName}</div>
            </div>
            <div className="text-right space-y-1 text-xs">
              <div className="text-slate-500">
                Tanggal: <span className="font-medium text-slate-800">{formatDisplayDate(inv.order_date, 'medium', timezone)}</span>
              </div>
              {raw.due_date && (
                <div className="text-slate-500">
                  Jatuh Tempo: <span className="font-medium text-slate-800">{formatDisplayDate(raw.due_date, 'medium', timezone)}</span>
                </div>
              )}
              <div className="text-slate-500">
                Kanal: <span className="font-medium text-slate-800">{channel}</span>
                {refNo ? <span className="ml-1.5 text-slate-400">({refNo})</span> : null}
              </div>
            </div>
          </div>

          {/* Bill To */}
          <div>
            <div className="text-[11px] font-medium text-slate-400">Tagihan Kepada</div>
            <div className="text-sm font-semibold text-slate-900 mt-0.5">
              {inv.customers?.name || 'Pelanggan Umum'}
            </div>
            {(inv.customers?.phone || inv.customers?.email) && (
              <div className="text-xs text-slate-500 mt-0.5 tabular-nums">
                {[inv.customers?.phone, inv.customers?.email].filter(Boolean).join(' · ')}
              </div>
            )}
          </div>

          {/* Items Table (with legacy fallback) */}
          <div className="overflow-x-auto border border-slate-200 rounded-md">
            <table className="w-full text-left border-collapse min-w-[460px]">
              <thead>
                <tr className="bg-slate-50 border-b border-slate-200 text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                  <th className="py-2 px-3">Item</th>
                  <th className="py-2 px-2 text-right">Qty</th>
                  <th className="py-2 px-2 text-right">Harga</th>
                  <th className="py-2 px-2 text-right">Diskon</th>
                  <th className="py-2 px-3 text-right">Jumlah</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-xs">
                {items.length > 0 ? (
                  items.map((it: any, idx: number) => {
                    const qty = Number(it.quantity || 1)
                    const price = Number(it.price || 0)
                    const disc = Number(it.discount || 0) * qty
                    const net = Math.max(0, Math.round(price * qty) - Math.round(disc))
                    const itemTaxIds: string[] = Array.isArray(it.tax_ids) ? it.tax_ids : []
                    const matchedTaxes = itemTaxIds
                      .map(tid => taxSummary.taxLines.find(tl => tl.tax_id === tid))
                      .filter(Boolean)

                    return (
                      <tr key={idx}>
                        <td className="py-2.5 px-3">
                          <div className="font-medium text-slate-800">{it.name || 'Item'}</div>
                          {it.sku && <div className="text-[11px] text-slate-400 font-mono">{it.sku}</div>}
                          {matchedTaxes.length > 0 && (
                            <div className="flex flex-wrap gap-1 mt-1">
                              {matchedTaxes.map((t: any, ti: number) => (
                                <span
                                  key={ti}
                                  className="px-1.5 py-0.5 text-[10px] font-medium rounded bg-blue-50 text-blue-700 border border-blue-100"
                                >
                                  {t.short_code || t.name}
                                </span>
                              ))}
                            </div>
                          )}
                        </td>
                        <td className="py-2.5 px-2 text-right tabular-nums text-slate-700">{qty}</td>
                        <td className="py-2.5 px-2 text-right tabular-nums text-slate-700">{formatIDR(price)}</td>
                        <td className="py-2.5 px-2 text-right tabular-nums text-rose-600">
                          {disc > 0 ? `-${formatIDR(disc)}` : '—'}
                        </td>
                        <td className="py-2.5 px-3 text-right font-semibold tabular-nums text-slate-800">{formatIDR(net)}</td>
                      </tr>
                    )
                  })
                ) : (
                  <tr>
                    <td className="py-3 px-3 text-slate-600" colSpan={4}>
                      Item Faktur (Data Historis)
                    </td>
                    <td className="py-3 px-3 text-right font-semibold tabular-nums text-slate-800">
                      {formatIDR(Number(inv.subtotal || grandTotal))}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          {/* Summary & Odoo-style Inline Payment Breakdown */}
          <div className="flex justify-end">
            <div className="w-full sm:w-80 space-y-1.5 text-xs">
              <div className="flex justify-between text-slate-600">
                <span>Subtotal</span>
                <span className="font-medium text-slate-800 tabular-nums">
                  {formatIDR(Number(inv.subtotal ?? grandTotal))}
                </span>
              </div>
              {Number(inv.discount_amount || 0) > 0 && (
                <div className="flex justify-between text-rose-600">
                  <span>Diskon</span>
                  <span className="tabular-nums">-{formatIDR(Number(inv.discount_amount || 0))}</span>
                </div>
              )}
              {Number(inv.shipping_cost || 0) > 0 && (
                <div className="flex justify-between text-slate-600">
                  <span>Ongkos Kirim</span>
                  <span className="tabular-nums">+{formatIDR(Number(inv.shipping_cost || 0))}</span>
                </div>
              )}
              {Number(inv.other_fees || 0) > 0 && (
                <div className="flex justify-between text-slate-600">
                  <span>Biaya Lainnya</span>
                  <span className="tabular-nums">+{formatIDR(Number(inv.other_fees || 0))}</span>
                </div>
              )}

              {taxSummary.hasTax && showDppRow && primaryDpp > 0 && (
                <div className="flex justify-between text-slate-500 pt-1.5 border-t border-slate-100">
                  <span>DPP (Dasar Pengenaan Pajak){dppLabelSuffix}</span>
                  <span className="font-medium text-slate-700 tabular-nums">{formatIDR(primaryDpp)}</span>
                </div>
              )}

              {taxSummary.taxLines.length > 0 ? (
                taxSummary.taxLines.map((tl, i) => {
                  const isWht = tl.tax_type === 'withholding_tax'
                  return (
                    <div
                      key={`${tl.tax_id || tl.name}-${i}`}
                      className={`flex justify-between ${isWht ? 'text-amber-700' : 'text-blue-700'}`}
                    >
                      <span>
                        {tl.name} ({tl.rate}%)
                        {!isWht && tl.is_inclusive ? ' · Inkl.' : ''}
                      </span>
                      <span className="font-medium tabular-nums">
                        {isWht ? `-${formatIDR(tl.tax_amount)}` : tl.is_inclusive ? formatIDR(tl.tax_amount) : `+${formatIDR(tl.tax_amount)}`}
                      </span>
                    </div>
                  )
                })
              ) : (
                taxSummary.salesTaxTotal > 0 && (
                  <div className="flex justify-between text-blue-700">
                    <span>Pajak</span>
                    <span className="font-medium tabular-nums">+{formatIDR(taxSummary.salesTaxTotal)}</span>
                  </div>
                )
              )}

              <div className="flex justify-between text-sm font-bold text-slate-900 pt-2 border-t border-slate-300">
                <span>Total</span>
                <span className="tabular-nums">{formatIDR(grandTotal)}</span>
              </div>

              {/* Odoo-style inline payment lines */}
              {payments.map(p => {
                const pDate = p.date || p.created_at || inv.order_date
                const accLabel = p.payment_account?.code
                  ? `(${p.payment_account.code}) ${p.payment_account.name}`
                  : p.payment_method || 'Pembayaran'
                return (
                  <div key={p.id} className="flex justify-between text-emerald-700 text-[11.5px]">
                    <span className="truncate pr-2">
                      ✓ Dibayar {formatDisplayDate(pDate, 'short', timezone)} · {accLabel}
                    </span>
                    <span className="font-medium tabular-nums shrink-0">-{formatIDR(p.amount)}</span>
                  </div>
                )
              })}

              {payments.length === 0 && normalizedAmountPaid > 0 && (
                <div className="flex justify-between text-emerald-700 text-[11.5px]">
                  <span>✓ Terbayar ({inv.payment_method || 'Historis'})</span>
                  <span className="font-medium tabular-nums">-{formatIDR(normalizedAmountPaid)}</span>
                </div>
              )}

              <div className="flex justify-between text-sm font-bold text-slate-900 pt-1.5 border-t border-slate-200">
                <span>Sisa Tagihan</span>
                <span className={`tabular-nums ${remainingBalance > 0 ? 'text-rose-700' : 'text-emerald-700'}`}>
                  {formatIDR(remainingBalance)}
                </span>
              </div>
            </div>
          </div>
        </div>

        {/* Zoho-style Payment History Card */}
        <div className="bg-white border border-slate-200 rounded-lg shadow-xs overflow-hidden">
          <div className="px-4 py-2.5 border-b border-slate-200 bg-slate-50 flex items-center justify-between">
            <h3 className="text-xs font-semibold text-slate-700">Riwayat Pembayaran</h3>
            <Link
              href={`/orders/invoices/${inv.id}`}
              className="text-[11px] font-semibold text-blue-600 hover:underline"
            >
              + Catat / Kelola Pembayaran
            </Link>
          </div>
          {loadingPayments && payments.length === 0 ? (
            <div className="p-4 text-xs text-slate-400 text-center">Memuat riwayat pembayaran...</div>
          ) : payments.length === 0 ? (
            <div className="p-4 text-xs text-slate-400 text-center">
              {normalizedAmountPaid > 0
                ? `Pembayaran historis tercatat sebesar ${formatIDR(normalizedAmountPaid)}.`
                : 'Belum ada pembayaran tercatat.'}
            </div>
          ) : (
            <div className="divide-y divide-slate-100 text-xs">
              {payments.map(p => (
                <div key={p.id} className="px-4 py-2.5 flex items-center justify-between gap-3">
                  <div>
                    <div className="font-medium text-slate-800">
                      {p.payment_account?.code ? `(${p.payment_account.code}) ${p.payment_account.name}` : p.payment_method || 'Pembayaran'}
                    </div>
                    <div className="text-[11px] text-slate-400">
                      {formatDisplayDate(p.date || p.created_at || inv.order_date, 'medium', timezone)}
                      {p.notes ? ` · ${p.notes}` : ''}
                    </div>
                  </div>
                  <span className="font-semibold text-emerald-700 tabular-nums">{formatIDR(p.amount)}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </section>
  )
}

