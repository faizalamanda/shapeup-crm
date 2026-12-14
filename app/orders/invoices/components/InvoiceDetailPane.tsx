"use client"

import { useCallback, useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { extractOrderTaxSummary } from '@/lib/taxEngine'
import { formatDisplayDate, getLocalDateString } from '@/lib/timeUtils'
import { CreateRmaModal } from '@/components/rma/CreateRmaModal'
import { DocumentLedgerHistoryModal } from '@/components/accounting/DocumentLedgerHistoryModal'
import { useModalBackHandler } from '@/hooks/useModalBackHandler'
import { COAAccount, formatIDR, InvoiceDocStatus, InvoiceRecord } from '../lib/invoiceTypes'
import { findCachedInvoiceById, setCachedInvoiceDetail, upsertInvoiceInCache } from '../lib/invoiceCache'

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

const btnCls =
  'px-2.5 py-1.5 text-xs font-medium rounded-md border transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed'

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
  const [paymentHistory, setPaymentHistory] = useState<PaymentRow[]>([])
  const [paymentAccounts, setPaymentAccounts] = useState<COAAccount[]>([])
  const [storeCreditBalance, setStoreCreditBalance] = useState<number>(0)
  const [storeCreditAccountId, setStoreCreditAccountId] = useState<string | null>(null)
  const [loadingPayments, setLoadingPayments] = useState(false)
  const [actionBusy, setActionBusy] = useState(false)
  const [actionFeedback, setActionFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null)

  // Quick Payment Modal
  const [showPayModal, setShowPayModal] = useState(false)
  const [payAccountId, setPayAccountId] = useState('')
  const [payAmount, setPayAmount] = useState<number>(0)
  const [payDate, setPayDate] = useState<string>(() => getLocalDateString(new Date(), timezone))
  const [payNotes, setPayNotes] = useState('')
  const [paySubmitting, setPaySubmitting] = useState(false)
  useModalBackHandler(showPayModal, () => setShowPayModal(false))

  // RMA Modal
  const [showRmaModal, setShowRmaModal] = useState(false)
  useModalBackHandler(showRmaModal, () => setShowRmaModal(false))

  // Reusable Zoho/Xero Jurnal & Riwayat Modal
  const [showHistoryModal, setShowHistoryModal] = useState(false)
  const [historyInitialTab, setHistoryInitialTab] = useState<'journal' | 'stock' | 'payments'>('journal')

  // Contextual Status Confirmation Modal (Terbitkan, Kirim, Selesai, Hapus Draft / Void)
  const [pendingStatusAction, setPendingStatusAction] = useState<InvoiceDocStatus | null>(null)
  const [cancelRestoreBucket, setCancelRestoreBucket] = useState<'quarantine' | 'main'>('quarantine')
  useModalBackHandler(Boolean(pendingStatusAction), () => setPendingStatusAction(null))

  // Zoho Toolbar Dropdowns (Status, PDF/Print, More)
  const [openMenu, setOpenMenu] = useState<'status' | 'print' | 'more' | null>(null)
  useEffect(() => {
    if (!openMenu) return
    const onDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null
      if (target?.closest('[data-zoho-menu="true"]')) return
      setOpenMenu(null)
    }
    document.addEventListener('mousedown', onDown, true)
    const printHtmlViaIframe = (html: string) => {
    if (typeof document === 'undefined') return
    const iframe = document.createElement('iframe')
    iframe.style.position = 'fixed'
    iframe.style.right = '0'
    iframe.style.bottom = '0'
    iframe.style.width = '0'
    iframe.style.height = '0'
    iframe.style.border = '0'
    document.body.appendChild(iframe)
    const doc = iframe.contentDocument || iframe.contentWindow?.document
    if (!doc) {
      document.body.removeChild(iframe)
      return
    }
    doc.open()
    doc.write(html)
    doc.close()
    setTimeout(() => {
      iframe.contentWindow?.focus()
      iframe.contentWindow?.print()
      setTimeout(() => {
        if (iframe.parentNode) iframe.parentNode.removeChild(iframe)
      }, 1000)
    }, 150)
  }

  const handlePrintInvoiceDirect = () => {
    const esc = (s: any) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    const showSku = raw.show_sku !== false
    const showDescription = raw.show_description !== false
    const showNotes = raw.show_notes !== false
    const showAddress = raw.show_address !== false
    const addrObj = inv.customers?.address_data
    const formattedAddr = addrObj
      ? [addrObj.address_line1, addrObj.address_line2, addrObj.subdistrict, addrObj.city, addrObj.state, addrObj.postcode, addrObj.country]
          .filter(Boolean)
          .join(', ')
      : ''

    const itemRows = (items.length > 0 ? items : [{ name: 'Item Faktur (Data Historis)', quantity: 1, price: Number(inv.subtotal || grandTotal), discount: 0 }])
      .map((it: any) => {
        const q = Number(it.quantity || 1)
        const p = Number(it.price || 0)
        const d = Number(it.discount || 0) * q
        const net = Math.max(0, Math.round(p * q) - Math.round(d))
        return `<tr>
          <td style="padding:10px 12px;border-bottom:1px solid #e2e8f0;vertical-align:top;">
            <div style="font-weight:700;color:#0f172a;font-size:12px;">${esc(it.name || 'Item')}</div>
            ${showDescription && it.description ? `<div style="font-size:11px;color:#64748b;margin-top:2px;">${esc(it.description)}</div>` : ''}
          </td>
          ${showSku ? `<td style="padding:10px 12px;border-bottom:1px solid #e2e8f0;font-family:monospace;font-size:11px;color:#475569;vertical-align:top;">${esc(it.sku || '-')}</td>` : ''}
          <td style="padding:10px 12px;border-bottom:1px solid #e2e8f0;text-align:center;font-weight:600;vertical-align:top;">${q}</td>
          <td style="padding:10px 12px;border-bottom:1px solid #e2e8f0;text-align:right;vertical-align:top;">${esc(formatIDR(p))}${d > 0 ? `<div style="font-size:10px;color:#e11d48;">Disc: -${esc(formatIDR(d))}</div>` : ''}</td>
          <td style="padding:10px 12px;border-bottom:1px solid #e2e8f0;text-align:right;font-weight:700;color:#0f172a;vertical-align:top;">${esc(formatIDR(net))}</td>
        </tr>`
      })
      .join('')

    const taxRowsHtml = taxSummary.taxLines
      .map(tl => {
        const isWht = tl.tax_type === 'withholding_tax'
        const val = isWht ? `-${formatIDR(tl.tax_amount)}` : tl.is_inclusive ? formatIDR(tl.tax_amount) : `+${formatIDR(tl.tax_amount)}`
        return `<tr><td style="padding:4px 0;color:#475569;">${esc(tl.name)} (${tl.rate}%)${!isWht && tl.is_inclusive ? ' · Inkl.' : ''}</td><td style="padding:4px 0;text-align:right;font-weight:700;">${esc(val)}</td></tr>`
      })
      .join('')

    const payStatusText = isCancelled ? 'BATAL' : normalizedPayStatus === 'paid' ? 'LUNAS' : normalizedPayStatus === 'partial' ? 'SEBAGIAN (DP)' : 'BELUM BAYAR'

    printHtmlViaIframe(`<!DOCTYPE html><html><head><title>Invoice - ${esc(inv.order_number)}</title>
      <style>@page{size:A4;margin:14mm;}*{box-sizing:border-box;-webkit-print-color-adjust:exact!important;print-color-adjust:exact!important;}body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;color:#1C1C1A;font-size:12px;margin:0;background:white;}</style>
      </head><body>
      <div style="display:flex;justify-content:space-between;align-items:flex-start;padding-bottom:18px;border-bottom:1px solid #e2e8f0;margin-bottom:20px;">
        <div>
          <div style="font-size:20px;font-weight:900;color:#0f172a;letter-spacing:-0.02em;">${esc(businessName)}</div>
          <div style="font-size:11px;color:#64748b;margin-top:2px;">Penerbit Faktur Resmi</div>
          ${inv.creator?.full_name ? `<div style="font-size:11px;color:#64748b;margin-top:2px;">Dibuat oleh: <strong>${esc(inv.creator.full_name)}</strong></div>` : ''}
        </div>
        <div style="text-align:right;">
          <div style="font-size:24px;font-weight:900;letter-spacing:0.04em;color:#0f172a;">${esc(raw.custom_title || 'INVOICE')}</div>
          ${raw.custom_subtitle ? `<div style="font-size:11px;color:#64748b;">${esc(raw.custom_subtitle)}</div>` : ''}
          <div style="font-family:monospace;font-size:12px;font-weight:700;color:#64748b;margin-top:2px;"># ${esc(inv.order_number)}</div>
        </div>
      </div>

      <div style="display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:22px;gap:16px;">
        <div>
          <div style="font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:0.05em;color:#64748b;margin-bottom:4px;">PENERIMA TAGIHAN (BILL TO)</div>
          <div style="font-size:14px;font-weight:800;color:#0f172a;">${esc(inv.customers?.name || 'Pelanggan Umum')}</div>
          ${inv.customers?.phone ? `<div style="font-size:11px;color:#475569;margin-top:2px;">${esc(inv.customers.phone)}</div>` : ''}
          ${inv.customers?.email ? `<div style="font-size:11px;color:#475569;">${esc(inv.customers.email)}</div>` : ''}
          ${showAddress && formattedAddr ? `<div style="font-size:11px;color:#64748b;margin-top:3px;max-width:280px;">${esc(formattedAddr)}</div>` : ''}
        </div>
        <div style="text-align:right;font-size:11.5px;line-height:1.7;">
          <div><span style="color:#64748b;">Tanggal Faktur:</span> <strong style="color:#0f172a;">${esc(formatDisplayDate(inv.order_date, 'medium', timezone))}</strong></div>
          ${raw.due_date ? `<div><span style="color:#64748b;">Tanggal Jatuh Tempo:</span> <strong style="color:#0f172a;">${esc(formatDisplayDate(raw.due_date, 'medium', timezone))}</strong></div>` : ''}
          <div><span style="color:#64748b;">Status Dokumen:</span> <strong style="color:#0f172a;">${esc(docStatusLabel.toUpperCase())}</strong></div>
          <div><span style="color:#64748b;">Status Bayar:</span> <strong style="color:${normalizedPayStatus === 'paid' ? '#059669' : '#dc2626'};">${esc(payStatusText)}</strong></div>
        </div>
      </div>

      <table style="width:100%;border-collapse:collapse;margin-bottom:22px;">
        <thead>
          <tr style="background:#1E293B;color:#ffffff;font-size:10px;text-transform:uppercase;letter-spacing:0.05em;">
            <th style="padding:10px 12px;text-align:left;">ITEM / DESKRIPSI</th>
            ${showSku ? `<th style="padding:10px 12px;text-align:left;width:100px;">SKU</th>` : ''}
            <th style="padding:10px 12px;text-align:center;width:80px;">KUANTITAS</th>
            <th style="padding:10px 12px;text-align:right;width:120px;">HARGA SATUAN</th>
            <th style="padding:10px 12px;text-align:right;width:120px;">TOTAL</th>
          </tr>
        </thead>
        <tbody>${itemRows}</tbody>
      </table>

      <div style="display:flex;justify-content:flex-end;">
        <table style="width:280px;border-collapse:collapse;font-size:12px;">
          <tr><td style="padding:5px 0;color:#475569;">Subtotal</td><td style="padding:5px 0;text-align:right;font-weight:700;">${esc(formatIDR(Number(inv.subtotal ?? grandTotal)))}</td></tr>
          ${Number(inv.discount_amount || 0) > 0 ? `<tr><td style="padding:5px 0;color:#e11d48;">Diskon</td><td style="padding:5px 0;text-align:right;color:#e11d48;font-weight:700;">-${esc(formatIDR(Number(inv.discount_amount || 0)))}</td></tr>` : ''}
          ${Number(inv.shipping_cost || 0) > 0 ? `<tr><td style="padding:5px 0;color:#475569;">Ongkos Kirim</td><td style="padding:5px 0;text-align:right;font-weight:700;">+${esc(formatIDR(Number(inv.shipping_cost || 0)))}</td></tr>` : ''}
          ${Number(inv.other_fees || 0) > 0 ? `<tr><td style="padding:5px 0;color:#475569;">Biaya Lainnya</td><td style="padding:5px 0;text-align:right;font-weight:700;">+${esc(formatIDR(Number(inv.other_fees || 0)))}</td></tr>` : ''}
          ${taxSummary.hasTax && showDppRow && primaryDpp > 0 ? `<tr><td style="padding:5px 0;color:#64748b;">DPP${esc(dppLabelSuffix)}</td><td style="padding:5px 0;text-align:right;font-weight:600;">${esc(formatIDR(primaryDpp))}</td></tr>` : ''}
          ${taxRowsHtml}
          <tr style="border-top:2px solid #0f172a;font-size:15px;font-weight:900;"><td style="padding:10px 0;">Total Tagihan</td><td style="padding:10px 0;text-align:right;">${esc(formatIDR(grandTotal))}</td></tr>
          ${normalizedAmountPaid > 0 ? `<tr><td style="padding:4px 0;color:#059669;font-weight:600;">Telah Dibayar</td><td style="padding:4px 0;text-align:right;color:#059669;font-weight:700;">-${esc(formatIDR(normalizedAmountPaid))}</td></tr>` : ''}
          <tr style="border-top:1px solid #cbd5e1;font-weight:800;color:${remainingBalance > 0 ? '#be123c' : '#059669'};"><td style="padding:8px 0;">Sisa Tagihan</td><td style="padding:8px 0;text-align:right;">${esc(formatIDR(remainingBalance))}</td></tr>
        </table>
      </div>

      ${showNotes && raw.notes ? `<div style="margin-top:24px;padding:12px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;font-size:11px;line-height:1.5;"><strong>Catatan:</strong><br/>${esc(raw.notes).replace(/\n/g, '<br/>')}</div>` : ''}
    </body></html>`)
  }

  const handlePrintLabelDirect = () => {
    const esc = (s: any) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    const showSku = raw.show_sku !== false
    const showDescription = raw.show_description !== false
    const showNotes = raw.show_notes !== false
    const customNotes = String(raw.notes || '')

    const labelShopName = (typeof window !== 'undefined' ? localStorage.getItem('shapeup_label_shop_name') : null) || businessName || 'TOKO KAMI'
    const labelSenderCity = (typeof window !== 'undefined' ? localStorage.getItem('shapeup_label_sender_city') : null) || 'Indonesia'
    const labelSenderPhone = (typeof window !== 'undefined' ? localStorage.getItem('shapeup_label_sender_phone') : null) || ''
    const labelFooterBody = (typeof window !== 'undefined' ? localStorage.getItem('shapeup_label_footer_body') : null) || 'Terima kasih telah berbelanja!'

    const metaArr = Array.isArray(raw.meta_data) ? raw.meta_data : []
    const kurir = metaArr.find((m: any) => m?.key === 'shapeup_kurir_awb')?.value || ''
    const resi = metaArr.find((m: any) => m?.key === 'shapeup_resi_awb')?.value || ''
    const courierResiInfo = [kurir ? `KURIR: ${kurir}` : '', resi ? `RESI: ${resi}` : ''].filter(Boolean).join(' • ')

    const addrObj = inv.customers?.address_data
    const formattedAddr = addrObj
      ? [addrObj.address_line1, addrObj.address_line2, addrObj.subdistrict, addrObj.city, addrObj.state, addrObj.postcode, addrObj.country]
          .filter(Boolean)
          .join(', ')
      : ''

    const recipientName = inv.customers?.name || 'Pelanggan Umum'
    const recipientAddressDetails = [inv.customers?.phone || '', formattedAddr].filter(Boolean).join('\n')

    const itemsHtml = (items.length > 0 ? items : [{ name: 'Item Faktur', quantity: 1, sku: '-' }])
      .map((item: any) => `
        <tr style="border-top: 0.2mm dashed rgba(0,0,0,0.3);">
          <td style="padding: 1mm 1mm 1mm 0; text-align: left; vertical-align: top;">
            <div style="font-weight: bold; font-size: 8pt; color: black; font-family: monospace;">${esc(item.name || '-')}</div>
            ${showDescription && item.description ? `<div style="font-size: 6.5pt; color: #4b5563; margin-top: 0.5mm; line-height: 1.2; font-family: monospace; text-transform: none;">${esc(item.description)}</div>` : ''}
          </td>
          ${showSku ? `<td style="padding: 1mm 0; font-family: monospace; font-size: 7pt; color: #374151; vertical-align: top;">${esc(item.sku || '-')}</td>` : ''}
          <td style="padding: 1mm 0; text-align: center; font-weight: bold; font-family: monospace; font-size: 8pt; vertical-align: top; width: 18mm;">${esc(item.quantity || 1)}</td>
        </tr>
      `).join('')

    const notesHtml = showNotes && customNotes ? `
      <div style="margin: 2mm 0; font-size: 6.5pt; font-family: monospace; color: black; line-height: 1.2; text-align: left;">
        <div style="font-weight: bold; text-transform: uppercase; margin-bottom: 0.5mm;">Catatan Pembayaran & Informasi Tambahan:</div>
        <div style="white-space: pre-wrap; padding: 1mm; border: 0.2mm dashed rgba(0,0,0,0.3); border-radius: 2px; text-transform: none;">${esc(customNotes)}</div>
      </div>
    ` : ''

    const courierHtml = courierResiInfo ? `
      <div style="font-size: 11pt; font-weight: 900; font-family: monospace; margin-top: 3mm; border-top: 0.3mm dashed rgba(0,0,0,0.4); padding-top: 2mm; text-transform: uppercase; text-align: left;">
        ${esc(courierResiInfo)}
      </div>
    ` : ''

    printHtmlViaIframe(`
      <html>
        <head>
          <title>Cetak Label Pengiriman - ${esc(inv.order_number)}</title>
          <style>
            @page { size: 100mm 150mm; margin: 0 !important; }
            html, body { background-color: white !important; color: black !important; margin: 0 !important; padding: 0 !important; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; width: 100mm; height: 150mm; box-sizing: border-box; }
            * { box-sizing: border-box; -webkit-print-color-adjust: exact !important; print-color-adjust: exact !important; }
            .wrapper { width: 100%; padding-top: 20pt; padding-left: 4mm; padding-right: 4mm; }
            .text-center { text-align: center; }
            .font-bold { font-weight: bold; }
            .font-mono { font-family: monospace; }
            .w-full { width: 100%; }
            .flex { display: flex; }
            .justify-between { justify-content: space-between; }
            .items-center { align-items: center; }
          </style>
        </head>
        <body>
          <div class="wrapper">
            <div class="text-center">
              <div style="font-size: 18pt; font-weight: 900; text-transform: uppercase; margin: 0; padding: 0; line-height: 1;">
                ${esc(labelShopName)}
              </div>
              <div style="border-top: 0.6mm solid black; width: 100%; margin-top: 1mm; margin-bottom: 1.5mm;"></div>
              <div style="font-size: 8.5pt; font-weight: bold; font-family: monospace; text-transform: uppercase; letter-spacing: -0.2px;">
                PENGIRIM: ${esc(labelShopName)}, ${esc(labelSenderCity)}${labelSenderPhone ? ` • ${esc(labelSenderPhone)}` : ''}
              </div>
              <div style="border-bottom: 0.4mm solid black; width: 100%; margin-top: 1.5mm; margin-bottom: 2mm;"></div>
            </div>

            <div class="flex justify-between items-center" style="font-size: 8pt; font-family: monospace; border-bottom: 0.2mm dashed rgba(0,0,0,0.4); padding-bottom: 1.5mm; margin-bottom: 2mm;">
              <div>${esc(formatDisplayDate(inv.order_date, 'medium', timezone))}</div>
              <div class="font-bold">#${esc(inv.order_number)}</div>
            </div>

            <div class="font-mono" style="line-height: 1.4; margin: 1.5mm 0; text-align: left;">
              <div style="font-weight: bold; font-size: 7.5pt; letter-spacing: 1px; color: #70706e; margin-bottom: 1mm; text-transform: uppercase;">KEPADA:</div>
              <div>
                <div style="font-weight: 900; font-size: 8pt; color: black;">${esc(recipientName)}</div>
                <div style="white-space: pre-wrap; font-weight: normal; font-size: 6.5pt; color: black; margin-top: 0.5mm;">${esc(recipientAddressDetails)}</div>
              </div>
              ${courierHtml}
            </div>

            <div style="margin: 2mm 0; font-size: 8pt; font-family: monospace;">
              <div style="border-top: 0.3mm solid black; margin-bottom: 1mm;"></div>
              <table class="w-full" style="text-align: left; border-collapse: collapse; text-transform: uppercase;">
                <thead>
                  <tr style="font-weight: bold; font-size: 7.5pt; border-bottom: 0.3mm solid black;">
                    <th style="padding-bottom: 1mm; padding-top: 0.5mm; text-align: left;">Item / Deskripsi</th>
                    ${showSku ? `<th style="padding-bottom: 1mm; padding-top: 0.5mm; width: 25mm; text-align: left;">SKU</th>` : ''}
                    <th style="padding-bottom: 1mm; padding-top: 0.5mm; width: 18mm; text-align: center;">Kuantitas</th>
                  </tr>
                </thead>
                <tbody>${itemsHtml}</tbody>
              </table>
              <div style="border-bottom: 0.3mm solid black; margin-top: 1mm;"></div>
            </div>

            ${notesHtml}

            <div style="margin-top: 8mm; font-size: 8pt; font-family: monospace; line-height: 1.4; white-space: pre-wrap; text-align: center;">${esc(labelFooterBody).replace(/\n/g, '<br>')}</div>
          </div>
        </body>
      </html>
    `)
  }

  return () => document.removeEventListener('mousedown', onDown, true)
  }, [openMenu])

  const refreshDetail = useCallback(async () => {
    if (!invoice?.id || !businessId) return
    setLoadingPayments(true)
    try {
      const r = await fetch(`/api/orders/invoices/${invoice.id}?business_id=${encodeURIComponent(businessId)}`)
      const json = await r.json().catch(() => null)
      if (json?.success && json.invoice) {
        setDetailData(json.invoice)
        setCachedInvoiceDetail(businessId, json.invoice)
        onInvoiceUpdated?.(json.invoice)
        setPayments(Array.isArray(json.invoice.payments) ? json.invoice.payments : [])
        setPaymentHistory(Array.isArray(json.invoice.payment_history) ? json.invoice.payment_history : [])
        setStoreCreditBalance(Math.max(0, Number(json.invoice.customer_store_credit_balance || 0)))
        setStoreCreditAccountId(json.invoice.store_credit_account_id || null)
        if (Array.isArray(json.payment_accounts)) {
          setPaymentAccounts(json.payment_accounts)
        }
      }
    } catch {
      /* graceful fallback to list row */
    } finally {
      setLoadingPayments(false)
    }
  }, [invoice?.id, businessId, onInvoiceUpdated])

  useEffect(() => {
    const cached = businessId && invoice?.id ? (findCachedInvoiceById(businessId, invoice.id) as any) : null
    if (cached && Array.isArray(cached.payments)) {
      setDetailData(cached)
      setPayments(cached.payments)
      setPaymentHistory(Array.isArray(cached.payment_history) ? cached.payment_history : [])
      setStoreCreditBalance(Math.max(0, Number(cached.customer_store_credit_balance || 0)))
      setStoreCreditAccountId(cached.store_credit_account_id || null)
    } else {
      setDetailData(null)
      setPayments([])
      setPaymentHistory([])
    }
    setActionFeedback(null)
    refreshDetail()
  }, [businessId, invoice?.id, refreshDetail])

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

  const isDraft = inv.status === 'pending'
  const isCancelled = inv.status === 'cancelled'
  const canPay = !isDraft && !isCancelled && normalizedPayStatus !== 'paid' && remainingBalance > 0
  const canRma = ['processing', 'shipped', 'completed'].includes(inv.status)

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

  const executeStatusTransition = async (nextStatus: InvoiceDocStatus) => {
    if (actionBusy) return
    setActionBusy(true)
    setActionFeedback(null)
    try {
      const payloadBody: Record<string, any> = { status: nextStatus }
      if (nextStatus === 'cancelled' && (inv.status === 'shipped' || inv.status === 'completed')) {
        payloadBody.restore_bucket = cancelRestoreBucket
      }
      const res = await fetch(`/api/orders/invoices/${inv.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payloadBody)
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json?.error || 'Gagal memperbarui status invoice')

      const updated: InvoiceRecord = { ...inv, ...(json.order || json.invoice || {}), status: nextStatus }
      setDetailData(updated)
      upsertInvoiceInCache(businessId, updated)
      onInvoiceUpdated?.(updated)
      setPendingStatusAction(null)
      setActionFeedback({
        type: 'ok',
        text:
          nextStatus === 'processing'
            ? 'Faktur diterbitkan & piutang dicatat.'
            : nextStatus === 'shipped'
              ? 'Status diperbarui menjadi Dikirim.'
              : nextStatus === 'completed'
                ? 'Faktur ditandai Selesai.'
                : 'Faktur berhasil dibatalkan.'
      })
      refreshDetail()
    } catch (err: any) {
      setPendingStatusAction(null)
      setActionFeedback({ type: 'err', text: err?.message || 'Gagal memproses aksi.' })
    } finally {
      setActionBusy(false)
    }
  }

  const openQuickPay = () => {
    const defaultAcc = paymentAccounts[0]
    setPayAccountId(defaultAcc?.id || (storeCreditBalance > 0 ? (storeCreditAccountId || 'store_credit') : ''))
    setPayAmount(remainingBalance)
    setPayDate(getLocalDateString(new Date(), timezone))
    setPayNotes('')
    setShowPayModal(true)
  }

  const handleQuickPaySubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (paySubmitting || payAmount <= 0) return
    setPaySubmitting(true)
    setActionFeedback(null)
    try {
      const scId = storeCreditAccountId || 'store_credit'
      const isSc = payAccountId === scId || payAccountId === 'store_credit'
      const matchedAcc = paymentAccounts.find(a => a.id === payAccountId)
      const res = await fetch(`/api/orders/invoices/${inv.id}/payment`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          amount: Math.min(remainingBalance, Math.round(payAmount)),
          payment_method: isSc ? 'Saldo Kredit Pelanggan' : (matchedAcc?.name || 'Bank Transfer'),
          payment_method_account_id: isSc ? storeCreditAccountId : (matchedAcc?.id || null),
          payment_date: payDate,
          notes: payNotes.trim() || null
        })
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(json?.error || 'Gagal mencatat pembayaran')
      setShowPayModal(false)
      setActionFeedback({ type: 'ok', text: 'Pembayaran berhasil dicatat ke Buku Besar.' })
      await refreshDetail()
    } catch (err: any) {
      setActionFeedback({ type: 'err', text: err?.message || 'Gagal mencatat pembayaran.' })
    } finally {
      setPaySubmitting(false)
    }
  }

  const docStatusLabel = (() => {
    switch (inv.status) {
      case 'pending': return 'Draft'
      case 'processing': return 'Diterbitkan'
      case 'shipped': return 'Dikirim'
      case 'completed': return 'Selesai'
      case 'cancelled': return 'Batal'
      default: return inv.status
    }
  })()

  const docBadge = () => {
    switch (inv.status) {
      case 'pending':
        return <span className="px-2 py-0.5 text-[11px] font-semibold rounded bg-slate-100 text-slate-700 border border-slate-200">Dokumen: Draft</span>
      case 'processing':
        return <span className="px-2 py-0.5 text-[11px] font-semibold rounded bg-blue-50 text-blue-700 border border-blue-200">Dokumen: Diterbitkan</span>
      case 'shipped':
        return <span className="px-2 py-0.5 text-[11px] font-semibold rounded bg-indigo-50 text-indigo-700 border border-indigo-200">Dokumen: Dikirim</span>
      case 'completed':
        return <span className="px-2 py-0.5 text-[11px] font-semibold rounded bg-slate-100 text-slate-800 border border-slate-300">Dokumen: Selesai</span>
      case 'cancelled':
        return <span className="px-2 py-0.5 text-[11px] font-semibold rounded bg-rose-50 text-rose-700 border border-rose-200">Dokumen: Batal</span>
      default:
        return <span className="px-2 py-0.5 text-[11px] font-semibold rounded bg-slate-50 text-slate-700 border border-slate-200">Dokumen: {inv.status}</span>
    }
  }

  const payBadge = () => {
    if (isCancelled) return null
    if (normalizedPayStatus === 'paid') {
      return <span className="px-2 py-0.5 text-[11px] font-semibold rounded bg-emerald-50 text-emerald-700 border border-emerald-200">Bayar: Lunas</span>
    }
    if (normalizedPayStatus === 'partial') {
      return <span className="px-2 py-0.5 text-[11px] font-semibold rounded bg-amber-50 text-amber-700 border border-amber-200">Bayar: Sebagian (DP)</span>
    }
    return <span className="px-2 py-0.5 text-[11px] font-semibold rounded bg-rose-50 text-rose-700 border border-rose-200">Bayar: Belum Bayar</span>
  }

  const ribbonInfo = (() => {
    if (isCancelled) return { label: 'BATAL', cls: 'bg-rose-600 text-white' }
    if (isDraft) return { label: 'DRAFT', cls: 'bg-slate-500 text-white' }
    if (normalizedPayStatus === 'paid') return { label: 'LUNAS', cls: 'bg-emerald-500 text-white' }
    if (normalizedPayStatus === 'partial') return { label: 'DP DITERIMA', cls: 'bg-blue-600 text-white' }
    return { label: 'BELUM BAYAR', cls: 'bg-amber-500 text-white' }
  })()

  const printHtmlViaIframe = (html: string) => {
    if (typeof document === 'undefined') return
    const iframe = document.createElement('iframe')
    iframe.style.position = 'fixed'
    iframe.style.right = '0'
    iframe.style.bottom = '0'
    iframe.style.width = '0'
    iframe.style.height = '0'
    iframe.style.border = '0'
    document.body.appendChild(iframe)
    const doc = iframe.contentDocument || iframe.contentWindow?.document
    if (!doc) {
      document.body.removeChild(iframe)
      return
    }
    doc.open()
    doc.write(html)
    doc.close()
    setTimeout(() => {
      iframe.contentWindow?.focus()
      iframe.contentWindow?.print()
      setTimeout(() => {
        if (iframe.parentNode) iframe.parentNode.removeChild(iframe)
      }, 1000)
    }, 150)
  }

  const handlePrintInvoiceDirect = () => {
    const esc = (s: any) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    const showSku = raw.show_sku !== false
    const showDescription = raw.show_description !== false
    const showNotes = raw.show_notes !== false
    const showAddress = raw.show_address !== false
    const addrObj = inv.customers?.address_data
    const formattedAddr = addrObj
      ? [addrObj.address_line1, addrObj.address_line2, addrObj.subdistrict, addrObj.city, addrObj.state, addrObj.postcode, addrObj.country]
          .filter(Boolean)
          .join(', ')
      : ''

    const itemRows = (items.length > 0 ? items : [{ name: 'Item Faktur (Data Historis)', quantity: 1, price: Number(inv.subtotal || grandTotal), discount: 0 }])
      .map((it: any) => {
        const q = Number(it.quantity || 1)
        const p = Number(it.price || 0)
        const d = Number(it.discount || 0) * q
        const net = Math.max(0, Math.round(p * q) - Math.round(d))
        return `<tr>
          <td style="padding:10px 12px;border-bottom:1px solid #e2e8f0;vertical-align:top;">
            <div style="font-weight:700;color:#0f172a;font-size:12px;">${esc(it.name || 'Item')}</div>
            ${showDescription && it.description ? `<div style="font-size:11px;color:#64748b;margin-top:2px;">${esc(it.description)}</div>` : ''}
          </td>
          ${showSku ? `<td style="padding:10px 12px;border-bottom:1px solid #e2e8f0;font-family:monospace;font-size:11px;color:#475569;vertical-align:top;">${esc(it.sku || '-')}</td>` : ''}
          <td style="padding:10px 12px;border-bottom:1px solid #e2e8f0;text-align:center;font-weight:600;vertical-align:top;">${q}</td>
          <td style="padding:10px 12px;border-bottom:1px solid #e2e8f0;text-align:right;vertical-align:top;">${esc(formatIDR(p))}${d > 0 ? `<div style="font-size:10px;color:#e11d48;">Disc: -${esc(formatIDR(d))}</div>` : ''}</td>
          <td style="padding:10px 12px;border-bottom:1px solid #e2e8f0;text-align:right;font-weight:700;color:#0f172a;vertical-align:top;">${esc(formatIDR(net))}</td>
        </tr>`
      })
      .join('')

    const taxRowsHtml = taxSummary.taxLines
      .map(tl => {
        const isWht = tl.tax_type === 'withholding_tax'
        const val = isWht ? `-${formatIDR(tl.tax_amount)}` : tl.is_inclusive ? formatIDR(tl.tax_amount) : `+${formatIDR(tl.tax_amount)}`
        return `<tr><td style="padding:4px 0;color:#475569;">${esc(tl.name)} (${tl.rate}%)${!isWht && tl.is_inclusive ? ' · Inkl.' : ''}</td><td style="padding:4px 0;text-align:right;font-weight:700;">${esc(val)}</td></tr>`
      })
      .join('')

    const payStatusText = isCancelled ? 'BATAL' : normalizedPayStatus === 'paid' ? 'LUNAS' : normalizedPayStatus === 'partial' ? 'SEBAGIAN (DP)' : 'BELUM BAYAR'

    printHtmlViaIframe(`<!DOCTYPE html><html><head><title>Invoice - ${esc(inv.order_number)}</title>
      <style>@page{size:A4;margin:14mm;}*{box-sizing:border-box;-webkit-print-color-adjust:exact!important;print-color-adjust:exact!important;}body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;color:#1C1C1A;font-size:12px;margin:0;background:white;}</style>
      </head><body>
      <div style="display:flex;justify-content:space-between;align-items:flex-start;padding-bottom:18px;border-bottom:1px solid #e2e8f0;margin-bottom:20px;">
        <div>
          <div style="font-size:20px;font-weight:900;color:#0f172a;letter-spacing:-0.02em;">${esc(businessName)}</div>
          <div style="font-size:11px;color:#64748b;margin-top:2px;">Penerbit Faktur Resmi</div>
          ${inv.creator?.full_name ? `<div style="font-size:11px;color:#64748b;margin-top:2px;">Dibuat oleh: <strong>${esc(inv.creator.full_name)}</strong></div>` : ''}
        </div>
        <div style="text-align:right;">
          <div style="font-size:24px;font-weight:900;letter-spacing:0.04em;color:#0f172a;">${esc(raw.custom_title || 'INVOICE')}</div>
          ${raw.custom_subtitle ? `<div style="font-size:11px;color:#64748b;">${esc(raw.custom_subtitle)}</div>` : ''}
          <div style="font-family:monospace;font-size:12px;font-weight:700;color:#64748b;margin-top:2px;"># ${esc(inv.order_number)}</div>
        </div>
      </div>

      <div style="display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:22px;gap:16px;">
        <div>
          <div style="font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:0.05em;color:#64748b;margin-bottom:4px;">PENERIMA TAGIHAN (BILL TO)</div>
          <div style="font-size:14px;font-weight:800;color:#0f172a;">${esc(inv.customers?.name || 'Pelanggan Umum')}</div>
          ${inv.customers?.phone ? `<div style="font-size:11px;color:#475569;margin-top:2px;">${esc(inv.customers.phone)}</div>` : ''}
          ${inv.customers?.email ? `<div style="font-size:11px;color:#475569;">${esc(inv.customers.email)}</div>` : ''}
          ${showAddress && formattedAddr ? `<div style="font-size:11px;color:#64748b;margin-top:3px;max-width:280px;">${esc(formattedAddr)}</div>` : ''}
        </div>
        <div style="text-align:right;font-size:11.5px;line-height:1.7;">
          <div><span style="color:#64748b;">Tanggal Faktur:</span> <strong style="color:#0f172a;">${esc(formatDisplayDate(inv.order_date, 'medium', timezone))}</strong></div>
          ${raw.due_date ? `<div><span style="color:#64748b;">Tanggal Jatuh Tempo:</span> <strong style="color:#0f172a;">${esc(formatDisplayDate(raw.due_date, 'medium', timezone))}</strong></div>` : ''}
          <div><span style="color:#64748b;">Status Dokumen:</span> <strong style="color:#0f172a;">${esc(docStatusLabel.toUpperCase())}</strong></div>
          <div><span style="color:#64748b;">Status Bayar:</span> <strong style="color:${normalizedPayStatus === 'paid' ? '#059669' : '#dc2626'};">${esc(payStatusText)}</strong></div>
        </div>
      </div>

      <table style="width:100%;border-collapse:collapse;margin-bottom:22px;">
        <thead>
          <tr style="background:#1E293B;color:#ffffff;font-size:10px;text-transform:uppercase;letter-spacing:0.05em;">
            <th style="padding:10px 12px;text-align:left;">ITEM / DESKRIPSI</th>
            ${showSku ? `<th style="padding:10px 12px;text-align:left;width:100px;">SKU</th>` : ''}
            <th style="padding:10px 12px;text-align:center;width:80px;">KUANTITAS</th>
            <th style="padding:10px 12px;text-align:right;width:120px;">HARGA SATUAN</th>
            <th style="padding:10px 12px;text-align:right;width:120px;">TOTAL</th>
          </tr>
        </thead>
        <tbody>${itemRows}</tbody>
      </table>

      <div style="display:flex;justify-content:flex-end;">
        <table style="width:280px;border-collapse:collapse;font-size:12px;">
          <tr><td style="padding:5px 0;color:#475569;">Subtotal</td><td style="padding:5px 0;text-align:right;font-weight:700;">${esc(formatIDR(Number(inv.subtotal ?? grandTotal)))}</td></tr>
          ${Number(inv.discount_amount || 0) > 0 ? `<tr><td style="padding:5px 0;color:#e11d48;">Diskon</td><td style="padding:5px 0;text-align:right;color:#e11d48;font-weight:700;">-${esc(formatIDR(Number(inv.discount_amount || 0)))}</td></tr>` : ''}
          ${Number(inv.shipping_cost || 0) > 0 ? `<tr><td style="padding:5px 0;color:#475569;">Ongkos Kirim</td><td style="padding:5px 0;text-align:right;font-weight:700;">+${esc(formatIDR(Number(inv.shipping_cost || 0)))}</td></tr>` : ''}
          ${Number(inv.other_fees || 0) > 0 ? `<tr><td style="padding:5px 0;color:#475569;">Biaya Lainnya</td><td style="padding:5px 0;text-align:right;font-weight:700;">+${esc(formatIDR(Number(inv.other_fees || 0)))}</td></tr>` : ''}
          ${taxSummary.hasTax && showDppRow && primaryDpp > 0 ? `<tr><td style="padding:5px 0;color:#64748b;">DPP${esc(dppLabelSuffix)}</td><td style="padding:5px 0;text-align:right;font-weight:600;">${esc(formatIDR(primaryDpp))}</td></tr>` : ''}
          ${taxRowsHtml}
          <tr style="border-top:2px solid #0f172a;font-size:15px;font-weight:900;"><td style="padding:10px 0;">Total Tagihan</td><td style="padding:10px 0;text-align:right;">${esc(formatIDR(grandTotal))}</td></tr>
          ${normalizedAmountPaid > 0 ? `<tr><td style="padding:4px 0;color:#059669;font-weight:600;">Telah Dibayar</td><td style="padding:4px 0;text-align:right;color:#059669;font-weight:700;">-${esc(formatIDR(normalizedAmountPaid))}</td></tr>` : ''}
          <tr style="border-top:1px solid #cbd5e1;font-weight:800;color:${remainingBalance > 0 ? '#be123c' : '#059669'};"><td style="padding:8px 0;">Sisa Tagihan</td><td style="padding:8px 0;text-align:right;">${esc(formatIDR(remainingBalance))}</td></tr>
        </table>
      </div>

      ${showNotes && raw.notes ? `<div style="margin-top:24px;padding:12px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;font-size:11px;line-height:1.5;"><strong>Catatan:</strong><br/>${esc(raw.notes).replace(/\n/g, '<br/>')}</div>` : ''}
    </body></html>`)
  }

  const handlePrintLabelDirect = () => {
    const esc = (s: any) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    const showSku = raw.show_sku !== false
    const showDescription = raw.show_description !== false
    const showNotes = raw.show_notes !== false
    const customNotes = String(raw.notes || '')

    const labelShopName = (typeof window !== 'undefined' ? localStorage.getItem('shapeup_label_shop_name') : null) || businessName || 'TOKO KAMI'
    const labelSenderCity = (typeof window !== 'undefined' ? localStorage.getItem('shapeup_label_sender_city') : null) || 'Indonesia'
    const labelSenderPhone = (typeof window !== 'undefined' ? localStorage.getItem('shapeup_label_sender_phone') : null) || ''
    const labelFooterBody = (typeof window !== 'undefined' ? localStorage.getItem('shapeup_label_footer_body') : null) || 'Terima kasih telah berbelanja!'

    const metaArr = Array.isArray(raw.meta_data) ? raw.meta_data : []
    const kurir = metaArr.find((m: any) => m?.key === 'shapeup_kurir_awb')?.value || ''
    const resi = metaArr.find((m: any) => m?.key === 'shapeup_resi_awb')?.value || ''
    const courierResiInfo = [kurir ? `KURIR: ${kurir}` : '', resi ? `RESI: ${resi}` : ''].filter(Boolean).join(' • ')

    const addrObj = inv.customers?.address_data
    const formattedAddr = addrObj
      ? [addrObj.address_line1, addrObj.address_line2, addrObj.subdistrict, addrObj.city, addrObj.state, addrObj.postcode, addrObj.country]
          .filter(Boolean)
          .join(', ')
      : ''

    const recipientName = inv.customers?.name || 'Pelanggan Umum'
    const recipientAddressDetails = [inv.customers?.phone || '', formattedAddr].filter(Boolean).join('\n')

    const itemsHtml = (items.length > 0 ? items : [{ name: 'Item Faktur', quantity: 1, sku: '-' }])
      .map((item: any) => `
        <tr style="border-top: 0.2mm dashed rgba(0,0,0,0.3);">
          <td style="padding: 1mm 1mm 1mm 0; text-align: left; vertical-align: top;">
            <div style="font-weight: bold; font-size: 8pt; color: black; font-family: monospace;">${esc(item.name || '-')}</div>
            ${showDescription && item.description ? `<div style="font-size: 6.5pt; color: #4b5563; margin-top: 0.5mm; line-height: 1.2; font-family: monospace; text-transform: none;">${esc(item.description)}</div>` : ''}
          </td>
          ${showSku ? `<td style="padding: 1mm 0; font-family: monospace; font-size: 7pt; color: #374151; vertical-align: top;">${esc(item.sku || '-')}</td>` : ''}
          <td style="padding: 1mm 0; text-align: center; font-weight: bold; font-family: monospace; font-size: 8pt; vertical-align: top; width: 18mm;">${esc(item.quantity || 1)}</td>
        </tr>
      `).join('')

    const notesHtml = showNotes && customNotes ? `
      <div style="margin: 2mm 0; font-size: 6.5pt; font-family: monospace; color: black; line-height: 1.2; text-align: left;">
        <div style="font-weight: bold; text-transform: uppercase; margin-bottom: 0.5mm;">Catatan Pembayaran & Informasi Tambahan:</div>
        <div style="white-space: pre-wrap; padding: 1mm; border: 0.2mm dashed rgba(0,0,0,0.3); border-radius: 2px; text-transform: none;">${esc(customNotes)}</div>
      </div>
    ` : ''

    const courierHtml = courierResiInfo ? `
      <div style="font-size: 11pt; font-weight: 900; font-family: monospace; margin-top: 3mm; border-top: 0.3mm dashed rgba(0,0,0,0.4); padding-top: 2mm; text-transform: uppercase; text-align: left;">
        ${esc(courierResiInfo)}
      </div>
    ` : ''

    printHtmlViaIframe(`
      <html>
        <head>
          <title>Cetak Label Pengiriman - ${esc(inv.order_number)}</title>
          <style>
            @page { size: 100mm 150mm; margin: 0 !important; }
            html, body { background-color: white !important; color: black !important; margin: 0 !important; padding: 0 !important; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; width: 100mm; height: 150mm; box-sizing: border-box; }
            * { box-sizing: border-box; -webkit-print-color-adjust: exact !important; print-color-adjust: exact !important; }
            .wrapper { width: 100%; padding-top: 20pt; padding-left: 4mm; padding-right: 4mm; }
            .text-center { text-align: center; }
            .font-bold { font-weight: bold; }
            .font-mono { font-family: monospace; }
            .w-full { width: 100%; }
            .flex { display: flex; }
            .justify-between { justify-content: space-between; }
            .items-center { align-items: center; }
          </style>
        </head>
        <body>
          <div class="wrapper">
            <div class="text-center">
              <div style="font-size: 18pt; font-weight: 900; text-transform: uppercase; margin: 0; padding: 0; line-height: 1;">
                ${esc(labelShopName)}
              </div>
              <div style="border-top: 0.6mm solid black; width: 100%; margin-top: 1mm; margin-bottom: 1.5mm;"></div>
              <div style="font-size: 8.5pt; font-weight: bold; font-family: monospace; text-transform: uppercase; letter-spacing: -0.2px;">
                PENGIRIM: ${esc(labelShopName)}, ${esc(labelSenderCity)}${labelSenderPhone ? ` • ${esc(labelSenderPhone)}` : ''}
              </div>
              <div style="border-bottom: 0.4mm solid black; width: 100%; margin-top: 1.5mm; margin-bottom: 2mm;"></div>
            </div>

            <div class="flex justify-between items-center" style="font-size: 8pt; font-family: monospace; border-bottom: 0.2mm dashed rgba(0,0,0,0.4); padding-bottom: 1.5mm; margin-bottom: 2mm;">
              <div>${esc(formatDisplayDate(inv.order_date, 'medium', timezone))}</div>
              <div class="font-bold">#${esc(inv.order_number)}</div>
            </div>

            <div class="font-mono" style="line-height: 1.4; margin: 1.5mm 0; text-align: left;">
              <div style="font-weight: bold; font-size: 7.5pt; letter-spacing: 1px; color: #70706e; margin-bottom: 1mm; text-transform: uppercase;">KEPADA:</div>
              <div>
                <div style="font-weight: 900; font-size: 8pt; color: black;">${esc(recipientName)}</div>
                <div style="white-space: pre-wrap; font-weight: normal; font-size: 6.5pt; color: black; margin-top: 0.5mm;">${esc(recipientAddressDetails)}</div>
              </div>
              ${courierHtml}
            </div>

            <div style="margin: 2mm 0; font-size: 8pt; font-family: monospace;">
              <div style="border-top: 0.3mm solid black; margin-bottom: 1mm;"></div>
              <table class="w-full" style="text-align: left; border-collapse: collapse; text-transform: uppercase;">
                <thead>
                  <tr style="font-weight: bold; font-size: 7.5pt; border-bottom: 0.3mm solid black;">
                    <th style="padding-bottom: 1mm; padding-top: 0.5mm; text-align: left;">Item / Deskripsi</th>
                    ${showSku ? `<th style="padding-bottom: 1mm; padding-top: 0.5mm; width: 25mm; text-align: left;">SKU</th>` : ''}
                    <th style="padding-bottom: 1mm; padding-top: 0.5mm; width: 18mm; text-align: center;">Kuantitas</th>
                  </tr>
                </thead>
                <tbody>${itemsHtml}</tbody>
              </table>
              <div style="border-bottom: 0.3mm solid black; margin-top: 1mm;"></div>
            </div>

            ${notesHtml}

            <div style="margin-top: 8mm; font-size: 8pt; font-family: monospace; line-height: 1.4; white-space: pre-wrap; text-align: center;">${esc(labelFooterBody).replace(/\n/g, '<br>')}</div>
          </div>
        </body>
      </html>
    `)
  }

  return (
    <section
      className={`bg-[#f3f4f6] ${
        inModal
          ? 'min-h-full'
          : 'border border-slate-200 rounded-lg overflow-hidden sticky top-[68px] z-20 min-w-0'
      }`}
    >
      {/* Zoho-style Top Title Row */}
      <div className={`bg-white ${inModal ? 'sticky top-0 z-20' : ''}`}>
        <div className="px-4 py-2.5 flex items-start justify-between gap-3">
          <div className="min-w-0">
            <div className="text-[11px] font-medium text-slate-400 truncate">
              Unit: {businessName}
            </div>
            <div className="flex flex-wrap items-center gap-2 mt-0.5">
              {!inModal && (
                <h2 className="text-base font-bold text-slate-900 truncate">{inv.order_number}</h2>
              )}
              {inModal && payBadge()}
            </div>
          </div>

          <div className="flex items-center gap-3 shrink-0 pt-0.5">
            <button
              type="button"
              onClick={() => {
                setHistoryInitialTab('journal')
                setShowHistoryModal(true)
              }}
              className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-600 hover:text-blue-600 transition-colors cursor-pointer"
            >
              <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
              </svg>
              <span>Jurnal &amp; Riwayat</span>
            </button>
            {!inModal && (
              <button
                type="button"
                onClick={onClose}
                className="p-1 text-slate-400 hover:text-slate-700 rounded hover:bg-slate-100 cursor-pointer"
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

        {/* Zoho-style Segmented Action Toolbar */}
        <div className="border-y border-slate-200 bg-slate-50/70 flex flex-wrap items-center divide-x divide-slate-200 text-xs">
          {!isCancelled && (
            <Link
              href={`/orders/invoices/${inv.id}/edit`}
              className="inline-flex items-center gap-1.5 px-3 py-2 font-medium text-slate-700 hover:bg-white hover:text-blue-600 transition-colors"
            >
              <svg className="w-3.5 h-3.5 text-slate-500" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="M12 20h9" /><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
              </svg>
              Edit
            </Link>
          )}

          {/* Zoho-style Unified Status Dropdown */}
          <div className="relative" data-zoho-menu="true">
            <button
              type="button"
              disabled={actionBusy}
              onClick={() => setOpenMenu(prev => (prev === 'status' ? null : 'status'))}
              className="inline-flex items-center gap-1.5 px-3 py-2 font-medium text-slate-700 hover:bg-white hover:text-blue-600 transition-colors cursor-pointer disabled:opacity-50"
            >
              <span className="text-slate-400 font-normal">Status:</span>
              <span className="font-semibold text-slate-900">{docStatusLabel}</span>
              <svg className="w-3 h-3 text-slate-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="m6 9 6 6 6-6" />
              </svg>
            </button>

            {openMenu === 'status' && (
              <div className="absolute left-0 top-full mt-1 w-64 bg-white border border-slate-200 rounded-lg shadow-lg py-1 z-30">
                {(
                  [
                    { id: 'pending', label: 'Draft', desc: 'Konsep, belum masuk buku besar' },
                    { id: 'processing', label: 'Diterbitkan', desc: 'Piutang & penjualan dicatat' },
                    { id: 'shipped', label: 'Dikirim', desc: 'Potong stok gudang & jurnal HPP' },
                    { id: 'completed', label: 'Selesai', desc: 'Pesanan tuntas' },
                    { id: 'cancelled', label: isDraft ? 'Hapus Draft' : 'Batalkan (Void)', desc: 'Jurnal pembalik & kembalikan stok', danger: true }
                  ] as const
                ).map(opt => {
                  const isCurrent = inv.status === opt.id
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      disabled={isCurrent}
                      onClick={() => {
                        setOpenMenu(null)
                        if (opt.id === 'cancelled') setCancelRestoreBucket('quarantine')
                        setPendingStatusAction(opt.id)
                      }}
                      className={`w-full text-left px-3 py-2 flex items-start justify-between gap-2 transition-colors ${
                        isCurrent
                          ? 'bg-slate-50 cursor-default'
                          : opt.id === 'cancelled'
                            ? 'hover:bg-rose-50 cursor-pointer'
                            : 'hover:bg-blue-50/70 cursor-pointer'
                      }`}
                    >
                      <div>
                        <div className={`text-xs font-semibold ${opt.id === 'cancelled' ? 'text-rose-600' : 'text-slate-800'}`}>
                          {opt.label}
                        </div>
                        <div className="text-[10.5px] text-slate-400">{opt.desc}</div>
                      </div>
                      {isCurrent && (
                        <span className="text-[10px] font-semibold text-blue-600 shrink-0 mt-0.5">Aktif</span>
                      )}
                    </button>
                  )
                })}
              </div>
            )}
          </div>

          {canPay && (
            <button
              type="button"
              disabled={actionBusy}
              onClick={openQuickPay}
              className="inline-flex items-center gap-1.5 px-3 py-2 font-semibold text-blue-600 hover:bg-white transition-colors cursor-pointer disabled:opacity-50"
            >
              <svg className="w-3.5 h-3.5" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <rect width="20" height="14" x="2" y="5" rx="2" /><line x1="2" x2="22" y1="10" y2="10" />
              </svg>
              Catat Pembayaran
            </button>
          )}

          {/* PDF / Print Dropdown */}
          <div className="relative" data-zoho-menu="true">
            <button
              type="button"
              onClick={() => setOpenMenu(prev => (prev === 'print' ? null : 'print'))}
              className="inline-flex items-center gap-1.5 px-3 py-2 font-medium text-slate-700 hover:bg-white hover:text-blue-600 transition-colors cursor-pointer"
            >
              <svg className="w-3.5 h-3.5 text-slate-500" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <polyline points="6 9 6 2 18 2 18 9" /><path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2" /><rect width="12" height="8" x="6" y="14" />
              </svg>
              <span>PDF / Print</span>
              <svg className="w-3 h-3 text-slate-400" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <path d="m6 9 6 6 6-6" />
              </svg>
            </button>

            {openMenu === 'print' && (
              <div className="absolute left-0 top-full mt-1 w-52 bg-white border border-slate-200 rounded-lg shadow-lg py-1 z-30">
                <button
                  type="button"
                  onClick={() => {
                    setOpenMenu(null)
                    handlePrintInvoiceDirect()
                  }}
                  className="w-full text-left px-3 py-2 text-xs text-slate-700 hover:bg-blue-50 hover:text-blue-700 font-medium cursor-pointer"
                >
                  Cetak Invoice / Simpan PDF
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setOpenMenu(null)
                    handlePrintLabelDirect()
                  }}
                  className="w-full text-left px-3 py-2 text-xs text-slate-700 hover:bg-blue-50 hover:text-blue-700 font-medium cursor-pointer"
                >
                  Cetak Label Pengiriman (A6)
                </button>
              </div>
            )}
          </div>

          {/* More Actions (⋮) */}
          <div className="relative" data-zoho-menu="true">
            <button
              type="button"
              onClick={() => setOpenMenu(prev => (prev === 'more' ? null : 'more'))}
              className="inline-flex items-center justify-center px-2.5 py-2 text-slate-600 hover:bg-white hover:text-slate-900 transition-colors cursor-pointer"
              title="Menu lainnya"
              aria-label="Menu lainnya"
            >
              <svg className="w-4 h-4" viewBox="0 0 24 24" fill="currentColor">
                <circle cx="12" cy="5" r="1.6" /><circle cx="12" cy="12" r="1.6" /><circle cx="12" cy="19" r="1.6" />
              </svg>
            </button>

            {openMenu === 'more' && (
              <div className="absolute right-0 top-full mt-1 w-48 bg-white border border-slate-200 rounded-lg shadow-lg py-1 z-30">
                {canRma && (
                  <button
                    type="button"
                    onClick={() => {
                      setOpenMenu(null)
                      setShowRmaModal(true)
                    }}
                    className="w-full text-left px-3 py-2 text-xs text-rose-700 hover:bg-rose-50 font-medium cursor-pointer"
                  >
                    Ajukan Retur / RMA
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    setOpenMenu(null)
                    setHistoryInitialTab('journal')
                    setShowHistoryModal(true)
                  }}
                  className="w-full text-left px-3 py-2 text-xs text-slate-700 hover:bg-slate-50 font-medium cursor-pointer"
                >
                  Lihat Jurnal &amp; Riwayat Stok
                </button>
                {!isCancelled && (
                  <button
                    type="button"
                    disabled={actionBusy}
                    onClick={() => {
                      setOpenMenu(null)
                      setCancelRestoreBucket('quarantine')
                      setPendingStatusAction('cancelled')
                    }}
                    className="w-full text-left px-3 py-2 text-xs text-red-600 hover:bg-red-50 font-medium border-t border-slate-100 cursor-pointer"
                  >
                    {isDraft ? 'Hapus Draft' : 'Batalkan (Void)'}
                  </button>
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Scrollable Document Body */}
      <div className={inModal ? 'p-4 space-y-4' : 'p-4 space-y-4 max-h-[calc(100vh-8.5rem)] overflow-y-auto'}>
        {actionFeedback && (
          <div
            className={`px-3.5 py-2.5 rounded-md text-xs font-medium border flex items-center justify-between gap-2 ${
              actionFeedback.type === 'ok'
                ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                : 'bg-rose-50 border-rose-200 text-rose-700'
            }`}
          >
            <span>{actionFeedback.text}</span>
            <button type="button" onClick={() => setActionFeedback(null)} className="text-[11px] opacity-70 hover:opacity-100 cursor-pointer">
              ✕
            </button>
          </div>
        )}

        {/* Paper Document Card with Zoho Corner Ribbon */}
        <div className="relative bg-white border border-slate-200 rounded-lg shadow-xs p-5 sm:p-6 space-y-5 overflow-hidden">
          <div className="pointer-events-none absolute top-0 left-0 w-28 h-28 overflow-hidden z-10">
            <div
              className={`absolute top-5 -left-8 w-32 text-center py-0.5 text-[10px] font-bold uppercase tracking-wider shadow-xs -rotate-45 ${ribbonInfo.cls}`}
            >
              {ribbonInfo.label}
            </div>
          </div>

          {/* Header */}
          <div className="flex flex-wrap justify-between items-start gap-4 pb-4 border-b border-slate-100 pl-8">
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
                Status Dokumen: <span className="font-semibold text-slate-800">{docStatusLabel}</span>
              </div>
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

                    const printHtmlViaIframe = (html: string) => {
    if (typeof document === 'undefined') return
    const iframe = document.createElement('iframe')
    iframe.style.position = 'fixed'
    iframe.style.right = '0'
    iframe.style.bottom = '0'
    iframe.style.width = '0'
    iframe.style.height = '0'
    iframe.style.border = '0'
    document.body.appendChild(iframe)
    const doc = iframe.contentDocument || iframe.contentWindow?.document
    if (!doc) {
      document.body.removeChild(iframe)
      return
    }
    doc.open()
    doc.write(html)
    doc.close()
    setTimeout(() => {
      iframe.contentWindow?.focus()
      iframe.contentWindow?.print()
      setTimeout(() => {
        if (iframe.parentNode) iframe.parentNode.removeChild(iframe)
      }, 1000)
    }, 150)
  }

  const handlePrintInvoiceDirect = () => {
    const esc = (s: any) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    const showSku = raw.show_sku !== false
    const showDescription = raw.show_description !== false
    const showNotes = raw.show_notes !== false
    const showAddress = raw.show_address !== false
    const addrObj = inv.customers?.address_data
    const formattedAddr = addrObj
      ? [addrObj.address_line1, addrObj.address_line2, addrObj.subdistrict, addrObj.city, addrObj.state, addrObj.postcode, addrObj.country]
          .filter(Boolean)
          .join(', ')
      : ''

    const itemRows = (items.length > 0 ? items : [{ name: 'Item Faktur (Data Historis)', quantity: 1, price: Number(inv.subtotal || grandTotal), discount: 0 }])
      .map((it: any) => {
        const q = Number(it.quantity || 1)
        const p = Number(it.price || 0)
        const d = Number(it.discount || 0) * q
        const net = Math.max(0, Math.round(p * q) - Math.round(d))
        return `<tr>
          <td style="padding:10px 12px;border-bottom:1px solid #e2e8f0;vertical-align:top;">
            <div style="font-weight:700;color:#0f172a;font-size:12px;">${esc(it.name || 'Item')}</div>
            ${showDescription && it.description ? `<div style="font-size:11px;color:#64748b;margin-top:2px;">${esc(it.description)}</div>` : ''}
          </td>
          ${showSku ? `<td style="padding:10px 12px;border-bottom:1px solid #e2e8f0;font-family:monospace;font-size:11px;color:#475569;vertical-align:top;">${esc(it.sku || '-')}</td>` : ''}
          <td style="padding:10px 12px;border-bottom:1px solid #e2e8f0;text-align:center;font-weight:600;vertical-align:top;">${q}</td>
          <td style="padding:10px 12px;border-bottom:1px solid #e2e8f0;text-align:right;vertical-align:top;">${esc(formatIDR(p))}${d > 0 ? `<div style="font-size:10px;color:#e11d48;">Disc: -${esc(formatIDR(d))}</div>` : ''}</td>
          <td style="padding:10px 12px;border-bottom:1px solid #e2e8f0;text-align:right;font-weight:700;color:#0f172a;vertical-align:top;">${esc(formatIDR(net))}</td>
        </tr>`
      })
      .join('')

    const taxRowsHtml = taxSummary.taxLines
      .map(tl => {
        const isWht = tl.tax_type === 'withholding_tax'
        const val = isWht ? `-${formatIDR(tl.tax_amount)}` : tl.is_inclusive ? formatIDR(tl.tax_amount) : `+${formatIDR(tl.tax_amount)}`
        return `<tr><td style="padding:4px 0;color:#475569;">${esc(tl.name)} (${tl.rate}%)${!isWht && tl.is_inclusive ? ' · Inkl.' : ''}</td><td style="padding:4px 0;text-align:right;font-weight:700;">${esc(val)}</td></tr>`
      })
      .join('')

    const payStatusText = isCancelled ? 'BATAL' : normalizedPayStatus === 'paid' ? 'LUNAS' : normalizedPayStatus === 'partial' ? 'SEBAGIAN (DP)' : 'BELUM BAYAR'

    printHtmlViaIframe(`<!DOCTYPE html><html><head><title>Invoice - ${esc(inv.order_number)}</title>
      <style>@page{size:A4;margin:14mm;}*{box-sizing:border-box;-webkit-print-color-adjust:exact!important;print-color-adjust:exact!important;}body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;color:#1C1C1A;font-size:12px;margin:0;background:white;}</style>
      </head><body>
      <div style="display:flex;justify-content:space-between;align-items:flex-start;padding-bottom:18px;border-bottom:1px solid #e2e8f0;margin-bottom:20px;">
        <div>
          <div style="font-size:20px;font-weight:900;color:#0f172a;letter-spacing:-0.02em;">${esc(businessName)}</div>
          <div style="font-size:11px;color:#64748b;margin-top:2px;">Penerbit Faktur Resmi</div>
          ${inv.creator?.full_name ? `<div style="font-size:11px;color:#64748b;margin-top:2px;">Dibuat oleh: <strong>${esc(inv.creator.full_name)}</strong></div>` : ''}
        </div>
        <div style="text-align:right;">
          <div style="font-size:24px;font-weight:900;letter-spacing:0.04em;color:#0f172a;">${esc(raw.custom_title || 'INVOICE')}</div>
          ${raw.custom_subtitle ? `<div style="font-size:11px;color:#64748b;">${esc(raw.custom_subtitle)}</div>` : ''}
          <div style="font-family:monospace;font-size:12px;font-weight:700;color:#64748b;margin-top:2px;"># ${esc(inv.order_number)}</div>
        </div>
      </div>

      <div style="display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:22px;gap:16px;">
        <div>
          <div style="font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:0.05em;color:#64748b;margin-bottom:4px;">PENERIMA TAGIHAN (BILL TO)</div>
          <div style="font-size:14px;font-weight:800;color:#0f172a;">${esc(inv.customers?.name || 'Pelanggan Umum')}</div>
          ${inv.customers?.phone ? `<div style="font-size:11px;color:#475569;margin-top:2px;">${esc(inv.customers.phone)}</div>` : ''}
          ${inv.customers?.email ? `<div style="font-size:11px;color:#475569;">${esc(inv.customers.email)}</div>` : ''}
          ${showAddress && formattedAddr ? `<div style="font-size:11px;color:#64748b;margin-top:3px;max-width:280px;">${esc(formattedAddr)}</div>` : ''}
        </div>
        <div style="text-align:right;font-size:11.5px;line-height:1.7;">
          <div><span style="color:#64748b;">Tanggal Faktur:</span> <strong style="color:#0f172a;">${esc(formatDisplayDate(inv.order_date, 'medium', timezone))}</strong></div>
          ${raw.due_date ? `<div><span style="color:#64748b;">Tanggal Jatuh Tempo:</span> <strong style="color:#0f172a;">${esc(formatDisplayDate(raw.due_date, 'medium', timezone))}</strong></div>` : ''}
          <div><span style="color:#64748b;">Status Dokumen:</span> <strong style="color:#0f172a;">${esc(docStatusLabel.toUpperCase())}</strong></div>
          <div><span style="color:#64748b;">Status Bayar:</span> <strong style="color:${normalizedPayStatus === 'paid' ? '#059669' : '#dc2626'};">${esc(payStatusText)}</strong></div>
        </div>
      </div>

      <table style="width:100%;border-collapse:collapse;margin-bottom:22px;">
        <thead>
          <tr style="background:#1E293B;color:#ffffff;font-size:10px;text-transform:uppercase;letter-spacing:0.05em;">
            <th style="padding:10px 12px;text-align:left;">ITEM / DESKRIPSI</th>
            ${showSku ? `<th style="padding:10px 12px;text-align:left;width:100px;">SKU</th>` : ''}
            <th style="padding:10px 12px;text-align:center;width:80px;">KUANTITAS</th>
            <th style="padding:10px 12px;text-align:right;width:120px;">HARGA SATUAN</th>
            <th style="padding:10px 12px;text-align:right;width:120px;">TOTAL</th>
          </tr>
        </thead>
        <tbody>${itemRows}</tbody>
      </table>

      <div style="display:flex;justify-content:flex-end;">
        <table style="width:280px;border-collapse:collapse;font-size:12px;">
          <tr><td style="padding:5px 0;color:#475569;">Subtotal</td><td style="padding:5px 0;text-align:right;font-weight:700;">${esc(formatIDR(Number(inv.subtotal ?? grandTotal)))}</td></tr>
          ${Number(inv.discount_amount || 0) > 0 ? `<tr><td style="padding:5px 0;color:#e11d48;">Diskon</td><td style="padding:5px 0;text-align:right;color:#e11d48;font-weight:700;">-${esc(formatIDR(Number(inv.discount_amount || 0)))}</td></tr>` : ''}
          ${Number(inv.shipping_cost || 0) > 0 ? `<tr><td style="padding:5px 0;color:#475569;">Ongkos Kirim</td><td style="padding:5px 0;text-align:right;font-weight:700;">+${esc(formatIDR(Number(inv.shipping_cost || 0)))}</td></tr>` : ''}
          ${Number(inv.other_fees || 0) > 0 ? `<tr><td style="padding:5px 0;color:#475569;">Biaya Lainnya</td><td style="padding:5px 0;text-align:right;font-weight:700;">+${esc(formatIDR(Number(inv.other_fees || 0)))}</td></tr>` : ''}
          ${taxSummary.hasTax && showDppRow && primaryDpp > 0 ? `<tr><td style="padding:5px 0;color:#64748b;">DPP${esc(dppLabelSuffix)}</td><td style="padding:5px 0;text-align:right;font-weight:600;">${esc(formatIDR(primaryDpp))}</td></tr>` : ''}
          ${taxRowsHtml}
          <tr style="border-top:2px solid #0f172a;font-size:15px;font-weight:900;"><td style="padding:10px 0;">Total Tagihan</td><td style="padding:10px 0;text-align:right;">${esc(formatIDR(grandTotal))}</td></tr>
          ${normalizedAmountPaid > 0 ? `<tr><td style="padding:4px 0;color:#059669;font-weight:600;">Telah Dibayar</td><td style="padding:4px 0;text-align:right;color:#059669;font-weight:700;">-${esc(formatIDR(normalizedAmountPaid))}</td></tr>` : ''}
          <tr style="border-top:1px solid #cbd5e1;font-weight:800;color:${remainingBalance > 0 ? '#be123c' : '#059669'};"><td style="padding:8px 0;">Sisa Tagihan</td><td style="padding:8px 0;text-align:right;">${esc(formatIDR(remainingBalance))}</td></tr>
        </table>
      </div>

      ${showNotes && raw.notes ? `<div style="margin-top:24px;padding:12px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;font-size:11px;line-height:1.5;"><strong>Catatan:</strong><br/>${esc(raw.notes).replace(/\n/g, '<br/>')}</div>` : ''}
    </body></html>`)
  }

  const handlePrintLabelDirect = () => {
    const esc = (s: any) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    const showSku = raw.show_sku !== false
    const showDescription = raw.show_description !== false
    const showNotes = raw.show_notes !== false
    const customNotes = String(raw.notes || '')

    const labelShopName = (typeof window !== 'undefined' ? localStorage.getItem('shapeup_label_shop_name') : null) || businessName || 'TOKO KAMI'
    const labelSenderCity = (typeof window !== 'undefined' ? localStorage.getItem('shapeup_label_sender_city') : null) || 'Indonesia'
    const labelSenderPhone = (typeof window !== 'undefined' ? localStorage.getItem('shapeup_label_sender_phone') : null) || ''
    const labelFooterBody = (typeof window !== 'undefined' ? localStorage.getItem('shapeup_label_footer_body') : null) || 'Terima kasih telah berbelanja!'

    const metaArr = Array.isArray(raw.meta_data) ? raw.meta_data : []
    const kurir = metaArr.find((m: any) => m?.key === 'shapeup_kurir_awb')?.value || ''
    const resi = metaArr.find((m: any) => m?.key === 'shapeup_resi_awb')?.value || ''
    const courierResiInfo = [kurir ? `KURIR: ${kurir}` : '', resi ? `RESI: ${resi}` : ''].filter(Boolean).join(' • ')

    const addrObj = inv.customers?.address_data
    const formattedAddr = addrObj
      ? [addrObj.address_line1, addrObj.address_line2, addrObj.subdistrict, addrObj.city, addrObj.state, addrObj.postcode, addrObj.country]
          .filter(Boolean)
          .join(', ')
      : ''

    const recipientName = inv.customers?.name || 'Pelanggan Umum'
    const recipientAddressDetails = [inv.customers?.phone || '', formattedAddr].filter(Boolean).join('\n')

    const itemsHtml = (items.length > 0 ? items : [{ name: 'Item Faktur', quantity: 1, sku: '-' }])
      .map((item: any) => `
        <tr style="border-top: 0.2mm dashed rgba(0,0,0,0.3);">
          <td style="padding: 1mm 1mm 1mm 0; text-align: left; vertical-align: top;">
            <div style="font-weight: bold; font-size: 8pt; color: black; font-family: monospace;">${esc(item.name || '-')}</div>
            ${showDescription && item.description ? `<div style="font-size: 6.5pt; color: #4b5563; margin-top: 0.5mm; line-height: 1.2; font-family: monospace; text-transform: none;">${esc(item.description)}</div>` : ''}
          </td>
          ${showSku ? `<td style="padding: 1mm 0; font-family: monospace; font-size: 7pt; color: #374151; vertical-align: top;">${esc(item.sku || '-')}</td>` : ''}
          <td style="padding: 1mm 0; text-align: center; font-weight: bold; font-family: monospace; font-size: 8pt; vertical-align: top; width: 18mm;">${esc(item.quantity || 1)}</td>
        </tr>
      `).join('')

    const notesHtml = showNotes && customNotes ? `
      <div style="margin: 2mm 0; font-size: 6.5pt; font-family: monospace; color: black; line-height: 1.2; text-align: left;">
        <div style="font-weight: bold; text-transform: uppercase; margin-bottom: 0.5mm;">Catatan Pembayaran & Informasi Tambahan:</div>
        <div style="white-space: pre-wrap; padding: 1mm; border: 0.2mm dashed rgba(0,0,0,0.3); border-radius: 2px; text-transform: none;">${esc(customNotes)}</div>
      </div>
    ` : ''

    const courierHtml = courierResiInfo ? `
      <div style="font-size: 11pt; font-weight: 900; font-family: monospace; margin-top: 3mm; border-top: 0.3mm dashed rgba(0,0,0,0.4); padding-top: 2mm; text-transform: uppercase; text-align: left;">
        ${esc(courierResiInfo)}
      </div>
    ` : ''

    printHtmlViaIframe(`
      <html>
        <head>
          <title>Cetak Label Pengiriman - ${esc(inv.order_number)}</title>
          <style>
            @page { size: 100mm 150mm; margin: 0 !important; }
            html, body { background-color: white !important; color: black !important; margin: 0 !important; padding: 0 !important; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; width: 100mm; height: 150mm; box-sizing: border-box; }
            * { box-sizing: border-box; -webkit-print-color-adjust: exact !important; print-color-adjust: exact !important; }
            .wrapper { width: 100%; padding-top: 20pt; padding-left: 4mm; padding-right: 4mm; }
            .text-center { text-align: center; }
            .font-bold { font-weight: bold; }
            .font-mono { font-family: monospace; }
            .w-full { width: 100%; }
            .flex { display: flex; }
            .justify-between { justify-content: space-between; }
            .items-center { align-items: center; }
          </style>
        </head>
        <body>
          <div class="wrapper">
            <div class="text-center">
              <div style="font-size: 18pt; font-weight: 900; text-transform: uppercase; margin: 0; padding: 0; line-height: 1;">
                ${esc(labelShopName)}
              </div>
              <div style="border-top: 0.6mm solid black; width: 100%; margin-top: 1mm; margin-bottom: 1.5mm;"></div>
              <div style="font-size: 8.5pt; font-weight: bold; font-family: monospace; text-transform: uppercase; letter-spacing: -0.2px;">
                PENGIRIM: ${esc(labelShopName)}, ${esc(labelSenderCity)}${labelSenderPhone ? ` • ${esc(labelSenderPhone)}` : ''}
              </div>
              <div style="border-bottom: 0.4mm solid black; width: 100%; margin-top: 1.5mm; margin-bottom: 2mm;"></div>
            </div>

            <div class="flex justify-between items-center" style="font-size: 8pt; font-family: monospace; border-bottom: 0.2mm dashed rgba(0,0,0,0.4); padding-bottom: 1.5mm; margin-bottom: 2mm;">
              <div>${esc(formatDisplayDate(inv.order_date, 'medium', timezone))}</div>
              <div class="font-bold">#${esc(inv.order_number)}</div>
            </div>

            <div class="font-mono" style="line-height: 1.4; margin: 1.5mm 0; text-align: left;">
              <div style="font-weight: bold; font-size: 7.5pt; letter-spacing: 1px; color: #70706e; margin-bottom: 1mm; text-transform: uppercase;">KEPADA:</div>
              <div>
                <div style="font-weight: 900; font-size: 8pt; color: black;">${esc(recipientName)}</div>
                <div style="white-space: pre-wrap; font-weight: normal; font-size: 6.5pt; color: black; margin-top: 0.5mm;">${esc(recipientAddressDetails)}</div>
              </div>
              ${courierHtml}
            </div>

            <div style="margin: 2mm 0; font-size: 8pt; font-family: monospace;">
              <div style="border-top: 0.3mm solid black; margin-bottom: 1mm;"></div>
              <table class="w-full" style="text-align: left; border-collapse: collapse; text-transform: uppercase;">
                <thead>
                  <tr style="font-weight: bold; font-size: 7.5pt; border-bottom: 0.3mm solid black;">
                    <th style="padding-bottom: 1mm; padding-top: 0.5mm; text-align: left;">Item / Deskripsi</th>
                    ${showSku ? `<th style="padding-bottom: 1mm; padding-top: 0.5mm; width: 25mm; text-align: left;">SKU</th>` : ''}
                    <th style="padding-bottom: 1mm; padding-top: 0.5mm; width: 18mm; text-align: center;">Kuantitas</th>
                  </tr>
                </thead>
                <tbody>${itemsHtml}</tbody>
              </table>
              <div style="border-bottom: 0.3mm solid black; margin-top: 1mm;"></div>
            </div>

            ${notesHtml}

            <div style="margin-top: 8mm; font-size: 8pt; font-family: monospace; line-height: 1.4; white-space: pre-wrap; text-align: center;">${esc(labelFooterBody).replace(/\n/g, '<br>')}</div>
          </div>
        </body>
      </html>
    `)
  }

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
                  const printHtmlViaIframe = (html: string) => {
    if (typeof document === 'undefined') return
    const iframe = document.createElement('iframe')
    iframe.style.position = 'fixed'
    iframe.style.right = '0'
    iframe.style.bottom = '0'
    iframe.style.width = '0'
    iframe.style.height = '0'
    iframe.style.border = '0'
    document.body.appendChild(iframe)
    const doc = iframe.contentDocument || iframe.contentWindow?.document
    if (!doc) {
      document.body.removeChild(iframe)
      return
    }
    doc.open()
    doc.write(html)
    doc.close()
    setTimeout(() => {
      iframe.contentWindow?.focus()
      iframe.contentWindow?.print()
      setTimeout(() => {
        if (iframe.parentNode) iframe.parentNode.removeChild(iframe)
      }, 1000)
    }, 150)
  }

  const handlePrintInvoiceDirect = () => {
    const esc = (s: any) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    const showSku = raw.show_sku !== false
    const showDescription = raw.show_description !== false
    const showNotes = raw.show_notes !== false
    const showAddress = raw.show_address !== false
    const addrObj = inv.customers?.address_data
    const formattedAddr = addrObj
      ? [addrObj.address_line1, addrObj.address_line2, addrObj.subdistrict, addrObj.city, addrObj.state, addrObj.postcode, addrObj.country]
          .filter(Boolean)
          .join(', ')
      : ''

    const itemRows = (items.length > 0 ? items : [{ name: 'Item Faktur (Data Historis)', quantity: 1, price: Number(inv.subtotal || grandTotal), discount: 0 }])
      .map((it: any) => {
        const q = Number(it.quantity || 1)
        const p = Number(it.price || 0)
        const d = Number(it.discount || 0) * q
        const net = Math.max(0, Math.round(p * q) - Math.round(d))
        return `<tr>
          <td style="padding:10px 12px;border-bottom:1px solid #e2e8f0;vertical-align:top;">
            <div style="font-weight:700;color:#0f172a;font-size:12px;">${esc(it.name || 'Item')}</div>
            ${showDescription && it.description ? `<div style="font-size:11px;color:#64748b;margin-top:2px;">${esc(it.description)}</div>` : ''}
          </td>
          ${showSku ? `<td style="padding:10px 12px;border-bottom:1px solid #e2e8f0;font-family:monospace;font-size:11px;color:#475569;vertical-align:top;">${esc(it.sku || '-')}</td>` : ''}
          <td style="padding:10px 12px;border-bottom:1px solid #e2e8f0;text-align:center;font-weight:600;vertical-align:top;">${q}</td>
          <td style="padding:10px 12px;border-bottom:1px solid #e2e8f0;text-align:right;vertical-align:top;">${esc(formatIDR(p))}${d > 0 ? `<div style="font-size:10px;color:#e11d48;">Disc: -${esc(formatIDR(d))}</div>` : ''}</td>
          <td style="padding:10px 12px;border-bottom:1px solid #e2e8f0;text-align:right;font-weight:700;color:#0f172a;vertical-align:top;">${esc(formatIDR(net))}</td>
        </tr>`
      })
      .join('')

    const taxRowsHtml = taxSummary.taxLines
      .map(tl => {
        const isWht = tl.tax_type === 'withholding_tax'
        const val = isWht ? `-${formatIDR(tl.tax_amount)}` : tl.is_inclusive ? formatIDR(tl.tax_amount) : `+${formatIDR(tl.tax_amount)}`
        return `<tr><td style="padding:4px 0;color:#475569;">${esc(tl.name)} (${tl.rate}%)${!isWht && tl.is_inclusive ? ' · Inkl.' : ''}</td><td style="padding:4px 0;text-align:right;font-weight:700;">${esc(val)}</td></tr>`
      })
      .join('')

    const payStatusText = isCancelled ? 'BATAL' : normalizedPayStatus === 'paid' ? 'LUNAS' : normalizedPayStatus === 'partial' ? 'SEBAGIAN (DP)' : 'BELUM BAYAR'

    printHtmlViaIframe(`<!DOCTYPE html><html><head><title>Invoice - ${esc(inv.order_number)}</title>
      <style>@page{size:A4;margin:14mm;}*{box-sizing:border-box;-webkit-print-color-adjust:exact!important;print-color-adjust:exact!important;}body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;color:#1C1C1A;font-size:12px;margin:0;background:white;}</style>
      </head><body>
      <div style="display:flex;justify-content:space-between;align-items:flex-start;padding-bottom:18px;border-bottom:1px solid #e2e8f0;margin-bottom:20px;">
        <div>
          <div style="font-size:20px;font-weight:900;color:#0f172a;letter-spacing:-0.02em;">${esc(businessName)}</div>
          <div style="font-size:11px;color:#64748b;margin-top:2px;">Penerbit Faktur Resmi</div>
          ${inv.creator?.full_name ? `<div style="font-size:11px;color:#64748b;margin-top:2px;">Dibuat oleh: <strong>${esc(inv.creator.full_name)}</strong></div>` : ''}
        </div>
        <div style="text-align:right;">
          <div style="font-size:24px;font-weight:900;letter-spacing:0.04em;color:#0f172a;">${esc(raw.custom_title || 'INVOICE')}</div>
          ${raw.custom_subtitle ? `<div style="font-size:11px;color:#64748b;">${esc(raw.custom_subtitle)}</div>` : ''}
          <div style="font-family:monospace;font-size:12px;font-weight:700;color:#64748b;margin-top:2px;"># ${esc(inv.order_number)}</div>
        </div>
      </div>

      <div style="display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:22px;gap:16px;">
        <div>
          <div style="font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:0.05em;color:#64748b;margin-bottom:4px;">PENERIMA TAGIHAN (BILL TO)</div>
          <div style="font-size:14px;font-weight:800;color:#0f172a;">${esc(inv.customers?.name || 'Pelanggan Umum')}</div>
          ${inv.customers?.phone ? `<div style="font-size:11px;color:#475569;margin-top:2px;">${esc(inv.customers.phone)}</div>` : ''}
          ${inv.customers?.email ? `<div style="font-size:11px;color:#475569;">${esc(inv.customers.email)}</div>` : ''}
          ${showAddress && formattedAddr ? `<div style="font-size:11px;color:#64748b;margin-top:3px;max-width:280px;">${esc(formattedAddr)}</div>` : ''}
        </div>
        <div style="text-align:right;font-size:11.5px;line-height:1.7;">
          <div><span style="color:#64748b;">Tanggal Faktur:</span> <strong style="color:#0f172a;">${esc(formatDisplayDate(inv.order_date, 'medium', timezone))}</strong></div>
          ${raw.due_date ? `<div><span style="color:#64748b;">Tanggal Jatuh Tempo:</span> <strong style="color:#0f172a;">${esc(formatDisplayDate(raw.due_date, 'medium', timezone))}</strong></div>` : ''}
          <div><span style="color:#64748b;">Status Dokumen:</span> <strong style="color:#0f172a;">${esc(docStatusLabel.toUpperCase())}</strong></div>
          <div><span style="color:#64748b;">Status Bayar:</span> <strong style="color:${normalizedPayStatus === 'paid' ? '#059669' : '#dc2626'};">${esc(payStatusText)}</strong></div>
        </div>
      </div>

      <table style="width:100%;border-collapse:collapse;margin-bottom:22px;">
        <thead>
          <tr style="background:#1E293B;color:#ffffff;font-size:10px;text-transform:uppercase;letter-spacing:0.05em;">
            <th style="padding:10px 12px;text-align:left;">ITEM / DESKRIPSI</th>
            ${showSku ? `<th style="padding:10px 12px;text-align:left;width:100px;">SKU</th>` : ''}
            <th style="padding:10px 12px;text-align:center;width:80px;">KUANTITAS</th>
            <th style="padding:10px 12px;text-align:right;width:120px;">HARGA SATUAN</th>
            <th style="padding:10px 12px;text-align:right;width:120px;">TOTAL</th>
          </tr>
        </thead>
        <tbody>${itemRows}</tbody>
      </table>

      <div style="display:flex;justify-content:flex-end;">
        <table style="width:280px;border-collapse:collapse;font-size:12px;">
          <tr><td style="padding:5px 0;color:#475569;">Subtotal</td><td style="padding:5px 0;text-align:right;font-weight:700;">${esc(formatIDR(Number(inv.subtotal ?? grandTotal)))}</td></tr>
          ${Number(inv.discount_amount || 0) > 0 ? `<tr><td style="padding:5px 0;color:#e11d48;">Diskon</td><td style="padding:5px 0;text-align:right;color:#e11d48;font-weight:700;">-${esc(formatIDR(Number(inv.discount_amount || 0)))}</td></tr>` : ''}
          ${Number(inv.shipping_cost || 0) > 0 ? `<tr><td style="padding:5px 0;color:#475569;">Ongkos Kirim</td><td style="padding:5px 0;text-align:right;font-weight:700;">+${esc(formatIDR(Number(inv.shipping_cost || 0)))}</td></tr>` : ''}
          ${Number(inv.other_fees || 0) > 0 ? `<tr><td style="padding:5px 0;color:#475569;">Biaya Lainnya</td><td style="padding:5px 0;text-align:right;font-weight:700;">+${esc(formatIDR(Number(inv.other_fees || 0)))}</td></tr>` : ''}
          ${taxSummary.hasTax && showDppRow && primaryDpp > 0 ? `<tr><td style="padding:5px 0;color:#64748b;">DPP${esc(dppLabelSuffix)}</td><td style="padding:5px 0;text-align:right;font-weight:600;">${esc(formatIDR(primaryDpp))}</td></tr>` : ''}
          ${taxRowsHtml}
          <tr style="border-top:2px solid #0f172a;font-size:15px;font-weight:900;"><td style="padding:10px 0;">Total Tagihan</td><td style="padding:10px 0;text-align:right;">${esc(formatIDR(grandTotal))}</td></tr>
          ${normalizedAmountPaid > 0 ? `<tr><td style="padding:4px 0;color:#059669;font-weight:600;">Telah Dibayar</td><td style="padding:4px 0;text-align:right;color:#059669;font-weight:700;">-${esc(formatIDR(normalizedAmountPaid))}</td></tr>` : ''}
          <tr style="border-top:1px solid #cbd5e1;font-weight:800;color:${remainingBalance > 0 ? '#be123c' : '#059669'};"><td style="padding:8px 0;">Sisa Tagihan</td><td style="padding:8px 0;text-align:right;">${esc(formatIDR(remainingBalance))}</td></tr>
        </table>
      </div>

      ${showNotes && raw.notes ? `<div style="margin-top:24px;padding:12px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;font-size:11px;line-height:1.5;"><strong>Catatan:</strong><br/>${esc(raw.notes).replace(/\n/g, '<br/>')}</div>` : ''}
    </body></html>`)
  }

  const handlePrintLabelDirect = () => {
    const esc = (s: any) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    const showSku = raw.show_sku !== false
    const showDescription = raw.show_description !== false
    const showNotes = raw.show_notes !== false
    const customNotes = String(raw.notes || '')

    const labelShopName = (typeof window !== 'undefined' ? localStorage.getItem('shapeup_label_shop_name') : null) || businessName || 'TOKO KAMI'
    const labelSenderCity = (typeof window !== 'undefined' ? localStorage.getItem('shapeup_label_sender_city') : null) || 'Indonesia'
    const labelSenderPhone = (typeof window !== 'undefined' ? localStorage.getItem('shapeup_label_sender_phone') : null) || ''
    const labelFooterBody = (typeof window !== 'undefined' ? localStorage.getItem('shapeup_label_footer_body') : null) || 'Terima kasih telah berbelanja!'

    const metaArr = Array.isArray(raw.meta_data) ? raw.meta_data : []
    const kurir = metaArr.find((m: any) => m?.key === 'shapeup_kurir_awb')?.value || ''
    const resi = metaArr.find((m: any) => m?.key === 'shapeup_resi_awb')?.value || ''
    const courierResiInfo = [kurir ? `KURIR: ${kurir}` : '', resi ? `RESI: ${resi}` : ''].filter(Boolean).join(' • ')

    const addrObj = inv.customers?.address_data
    const formattedAddr = addrObj
      ? [addrObj.address_line1, addrObj.address_line2, addrObj.subdistrict, addrObj.city, addrObj.state, addrObj.postcode, addrObj.country]
          .filter(Boolean)
          .join(', ')
      : ''

    const recipientName = inv.customers?.name || 'Pelanggan Umum'
    const recipientAddressDetails = [inv.customers?.phone || '', formattedAddr].filter(Boolean).join('\n')

    const itemsHtml = (items.length > 0 ? items : [{ name: 'Item Faktur', quantity: 1, sku: '-' }])
      .map((item: any) => `
        <tr style="border-top: 0.2mm dashed rgba(0,0,0,0.3);">
          <td style="padding: 1mm 1mm 1mm 0; text-align: left; vertical-align: top;">
            <div style="font-weight: bold; font-size: 8pt; color: black; font-family: monospace;">${esc(item.name || '-')}</div>
            ${showDescription && item.description ? `<div style="font-size: 6.5pt; color: #4b5563; margin-top: 0.5mm; line-height: 1.2; font-family: monospace; text-transform: none;">${esc(item.description)}</div>` : ''}
          </td>
          ${showSku ? `<td style="padding: 1mm 0; font-family: monospace; font-size: 7pt; color: #374151; vertical-align: top;">${esc(item.sku || '-')}</td>` : ''}
          <td style="padding: 1mm 0; text-align: center; font-weight: bold; font-family: monospace; font-size: 8pt; vertical-align: top; width: 18mm;">${esc(item.quantity || 1)}</td>
        </tr>
      `).join('')

    const notesHtml = showNotes && customNotes ? `
      <div style="margin: 2mm 0; font-size: 6.5pt; font-family: monospace; color: black; line-height: 1.2; text-align: left;">
        <div style="font-weight: bold; text-transform: uppercase; margin-bottom: 0.5mm;">Catatan Pembayaran & Informasi Tambahan:</div>
        <div style="white-space: pre-wrap; padding: 1mm; border: 0.2mm dashed rgba(0,0,0,0.3); border-radius: 2px; text-transform: none;">${esc(customNotes)}</div>
      </div>
    ` : ''

    const courierHtml = courierResiInfo ? `
      <div style="font-size: 11pt; font-weight: 900; font-family: monospace; margin-top: 3mm; border-top: 0.3mm dashed rgba(0,0,0,0.4); padding-top: 2mm; text-transform: uppercase; text-align: left;">
        ${esc(courierResiInfo)}
      </div>
    ` : ''

    printHtmlViaIframe(`
      <html>
        <head>
          <title>Cetak Label Pengiriman - ${esc(inv.order_number)}</title>
          <style>
            @page { size: 100mm 150mm; margin: 0 !important; }
            html, body { background-color: white !important; color: black !important; margin: 0 !important; padding: 0 !important; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; width: 100mm; height: 150mm; box-sizing: border-box; }
            * { box-sizing: border-box; -webkit-print-color-adjust: exact !important; print-color-adjust: exact !important; }
            .wrapper { width: 100%; padding-top: 20pt; padding-left: 4mm; padding-right: 4mm; }
            .text-center { text-align: center; }
            .font-bold { font-weight: bold; }
            .font-mono { font-family: monospace; }
            .w-full { width: 100%; }
            .flex { display: flex; }
            .justify-between { justify-content: space-between; }
            .items-center { align-items: center; }
          </style>
        </head>
        <body>
          <div class="wrapper">
            <div class="text-center">
              <div style="font-size: 18pt; font-weight: 900; text-transform: uppercase; margin: 0; padding: 0; line-height: 1;">
                ${esc(labelShopName)}
              </div>
              <div style="border-top: 0.6mm solid black; width: 100%; margin-top: 1mm; margin-bottom: 1.5mm;"></div>
              <div style="font-size: 8.5pt; font-weight: bold; font-family: monospace; text-transform: uppercase; letter-spacing: -0.2px;">
                PENGIRIM: ${esc(labelShopName)}, ${esc(labelSenderCity)}${labelSenderPhone ? ` • ${esc(labelSenderPhone)}` : ''}
              </div>
              <div style="border-bottom: 0.4mm solid black; width: 100%; margin-top: 1.5mm; margin-bottom: 2mm;"></div>
            </div>

            <div class="flex justify-between items-center" style="font-size: 8pt; font-family: monospace; border-bottom: 0.2mm dashed rgba(0,0,0,0.4); padding-bottom: 1.5mm; margin-bottom: 2mm;">
              <div>${esc(formatDisplayDate(inv.order_date, 'medium', timezone))}</div>
              <div class="font-bold">#${esc(inv.order_number)}</div>
            </div>

            <div class="font-mono" style="line-height: 1.4; margin: 1.5mm 0; text-align: left;">
              <div style="font-weight: bold; font-size: 7.5pt; letter-spacing: 1px; color: #70706e; margin-bottom: 1mm; text-transform: uppercase;">KEPADA:</div>
              <div>
                <div style="font-weight: 900; font-size: 8pt; color: black;">${esc(recipientName)}</div>
                <div style="white-space: pre-wrap; font-weight: normal; font-size: 6.5pt; color: black; margin-top: 0.5mm;">${esc(recipientAddressDetails)}</div>
              </div>
              ${courierHtml}
            </div>

            <div style="margin: 2mm 0; font-size: 8pt; font-family: monospace;">
              <div style="border-top: 0.3mm solid black; margin-bottom: 1mm;"></div>
              <table class="w-full" style="text-align: left; border-collapse: collapse; text-transform: uppercase;">
                <thead>
                  <tr style="font-weight: bold; font-size: 7.5pt; border-bottom: 0.3mm solid black;">
                    <th style="padding-bottom: 1mm; padding-top: 0.5mm; text-align: left;">Item / Deskripsi</th>
                    ${showSku ? `<th style="padding-bottom: 1mm; padding-top: 0.5mm; width: 25mm; text-align: left;">SKU</th>` : ''}
                    <th style="padding-bottom: 1mm; padding-top: 0.5mm; width: 18mm; text-align: center;">Kuantitas</th>
                  </tr>
                </thead>
                <tbody>${itemsHtml}</tbody>
              </table>
              <div style="border-bottom: 0.3mm solid black; margin-top: 1mm;"></div>
            </div>

            ${notesHtml}

            <div style="margin-top: 8mm; font-size: 8pt; font-family: monospace; line-height: 1.4; white-space: pre-wrap; text-align: center;">${esc(labelFooterBody).replace(/\n/g, '<br>')}</div>
          </div>
        </body>
      </html>
    `)
  }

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

              {payments.map(p => {
                const pDate = p.date || p.created_at || inv.order_date
                const accLabel = p.payment_account?.code
                  ? `(${p.payment_account.code}) ${p.payment_account.name}`
                  : p.payment_method || 'Pembayaran'
                const printHtmlViaIframe = (html: string) => {
    if (typeof document === 'undefined') return
    const iframe = document.createElement('iframe')
    iframe.style.position = 'fixed'
    iframe.style.right = '0'
    iframe.style.bottom = '0'
    iframe.style.width = '0'
    iframe.style.height = '0'
    iframe.style.border = '0'
    document.body.appendChild(iframe)
    const doc = iframe.contentDocument || iframe.contentWindow?.document
    if (!doc) {
      document.body.removeChild(iframe)
      return
    }
    doc.open()
    doc.write(html)
    doc.close()
    setTimeout(() => {
      iframe.contentWindow?.focus()
      iframe.contentWindow?.print()
      setTimeout(() => {
        if (iframe.parentNode) iframe.parentNode.removeChild(iframe)
      }, 1000)
    }, 150)
  }

  const handlePrintInvoiceDirect = () => {
    const esc = (s: any) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    const showSku = raw.show_sku !== false
    const showDescription = raw.show_description !== false
    const showNotes = raw.show_notes !== false
    const showAddress = raw.show_address !== false
    const addrObj = inv.customers?.address_data
    const formattedAddr = addrObj
      ? [addrObj.address_line1, addrObj.address_line2, addrObj.subdistrict, addrObj.city, addrObj.state, addrObj.postcode, addrObj.country]
          .filter(Boolean)
          .join(', ')
      : ''

    const itemRows = (items.length > 0 ? items : [{ name: 'Item Faktur (Data Historis)', quantity: 1, price: Number(inv.subtotal || grandTotal), discount: 0 }])
      .map((it: any) => {
        const q = Number(it.quantity || 1)
        const p = Number(it.price || 0)
        const d = Number(it.discount || 0) * q
        const net = Math.max(0, Math.round(p * q) - Math.round(d))
        return `<tr>
          <td style="padding:10px 12px;border-bottom:1px solid #e2e8f0;vertical-align:top;">
            <div style="font-weight:700;color:#0f172a;font-size:12px;">${esc(it.name || 'Item')}</div>
            ${showDescription && it.description ? `<div style="font-size:11px;color:#64748b;margin-top:2px;">${esc(it.description)}</div>` : ''}
          </td>
          ${showSku ? `<td style="padding:10px 12px;border-bottom:1px solid #e2e8f0;font-family:monospace;font-size:11px;color:#475569;vertical-align:top;">${esc(it.sku || '-')}</td>` : ''}
          <td style="padding:10px 12px;border-bottom:1px solid #e2e8f0;text-align:center;font-weight:600;vertical-align:top;">${q}</td>
          <td style="padding:10px 12px;border-bottom:1px solid #e2e8f0;text-align:right;vertical-align:top;">${esc(formatIDR(p))}${d > 0 ? `<div style="font-size:10px;color:#e11d48;">Disc: -${esc(formatIDR(d))}</div>` : ''}</td>
          <td style="padding:10px 12px;border-bottom:1px solid #e2e8f0;text-align:right;font-weight:700;color:#0f172a;vertical-align:top;">${esc(formatIDR(net))}</td>
        </tr>`
      })
      .join('')

    const taxRowsHtml = taxSummary.taxLines
      .map(tl => {
        const isWht = tl.tax_type === 'withholding_tax'
        const val = isWht ? `-${formatIDR(tl.tax_amount)}` : tl.is_inclusive ? formatIDR(tl.tax_amount) : `+${formatIDR(tl.tax_amount)}`
        return `<tr><td style="padding:4px 0;color:#475569;">${esc(tl.name)} (${tl.rate}%)${!isWht && tl.is_inclusive ? ' · Inkl.' : ''}</td><td style="padding:4px 0;text-align:right;font-weight:700;">${esc(val)}</td></tr>`
      })
      .join('')

    const payStatusText = isCancelled ? 'BATAL' : normalizedPayStatus === 'paid' ? 'LUNAS' : normalizedPayStatus === 'partial' ? 'SEBAGIAN (DP)' : 'BELUM BAYAR'

    printHtmlViaIframe(`<!DOCTYPE html><html><head><title>Invoice - ${esc(inv.order_number)}</title>
      <style>@page{size:A4;margin:14mm;}*{box-sizing:border-box;-webkit-print-color-adjust:exact!important;print-color-adjust:exact!important;}body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;color:#1C1C1A;font-size:12px;margin:0;background:white;}</style>
      </head><body>
      <div style="display:flex;justify-content:space-between;align-items:flex-start;padding-bottom:18px;border-bottom:1px solid #e2e8f0;margin-bottom:20px;">
        <div>
          <div style="font-size:20px;font-weight:900;color:#0f172a;letter-spacing:-0.02em;">${esc(businessName)}</div>
          <div style="font-size:11px;color:#64748b;margin-top:2px;">Penerbit Faktur Resmi</div>
          ${inv.creator?.full_name ? `<div style="font-size:11px;color:#64748b;margin-top:2px;">Dibuat oleh: <strong>${esc(inv.creator.full_name)}</strong></div>` : ''}
        </div>
        <div style="text-align:right;">
          <div style="font-size:24px;font-weight:900;letter-spacing:0.04em;color:#0f172a;">${esc(raw.custom_title || 'INVOICE')}</div>
          ${raw.custom_subtitle ? `<div style="font-size:11px;color:#64748b;">${esc(raw.custom_subtitle)}</div>` : ''}
          <div style="font-family:monospace;font-size:12px;font-weight:700;color:#64748b;margin-top:2px;"># ${esc(inv.order_number)}</div>
        </div>
      </div>

      <div style="display:flex;justify-content:space-between;align-items:flex-start;margin-bottom:22px;gap:16px;">
        <div>
          <div style="font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:0.05em;color:#64748b;margin-bottom:4px;">PENERIMA TAGIHAN (BILL TO)</div>
          <div style="font-size:14px;font-weight:800;color:#0f172a;">${esc(inv.customers?.name || 'Pelanggan Umum')}</div>
          ${inv.customers?.phone ? `<div style="font-size:11px;color:#475569;margin-top:2px;">${esc(inv.customers.phone)}</div>` : ''}
          ${inv.customers?.email ? `<div style="font-size:11px;color:#475569;">${esc(inv.customers.email)}</div>` : ''}
          ${showAddress && formattedAddr ? `<div style="font-size:11px;color:#64748b;margin-top:3px;max-width:280px;">${esc(formattedAddr)}</div>` : ''}
        </div>
        <div style="text-align:right;font-size:11.5px;line-height:1.7;">
          <div><span style="color:#64748b;">Tanggal Faktur:</span> <strong style="color:#0f172a;">${esc(formatDisplayDate(inv.order_date, 'medium', timezone))}</strong></div>
          ${raw.due_date ? `<div><span style="color:#64748b;">Tanggal Jatuh Tempo:</span> <strong style="color:#0f172a;">${esc(formatDisplayDate(raw.due_date, 'medium', timezone))}</strong></div>` : ''}
          <div><span style="color:#64748b;">Status Dokumen:</span> <strong style="color:#0f172a;">${esc(docStatusLabel.toUpperCase())}</strong></div>
          <div><span style="color:#64748b;">Status Bayar:</span> <strong style="color:${normalizedPayStatus === 'paid' ? '#059669' : '#dc2626'};">${esc(payStatusText)}</strong></div>
        </div>
      </div>

      <table style="width:100%;border-collapse:collapse;margin-bottom:22px;">
        <thead>
          <tr style="background:#1E293B;color:#ffffff;font-size:10px;text-transform:uppercase;letter-spacing:0.05em;">
            <th style="padding:10px 12px;text-align:left;">ITEM / DESKRIPSI</th>
            ${showSku ? `<th style="padding:10px 12px;text-align:left;width:100px;">SKU</th>` : ''}
            <th style="padding:10px 12px;text-align:center;width:80px;">KUANTITAS</th>
            <th style="padding:10px 12px;text-align:right;width:120px;">HARGA SATUAN</th>
            <th style="padding:10px 12px;text-align:right;width:120px;">TOTAL</th>
          </tr>
        </thead>
        <tbody>${itemRows}</tbody>
      </table>

      <div style="display:flex;justify-content:flex-end;">
        <table style="width:280px;border-collapse:collapse;font-size:12px;">
          <tr><td style="padding:5px 0;color:#475569;">Subtotal</td><td style="padding:5px 0;text-align:right;font-weight:700;">${esc(formatIDR(Number(inv.subtotal ?? grandTotal)))}</td></tr>
          ${Number(inv.discount_amount || 0) > 0 ? `<tr><td style="padding:5px 0;color:#e11d48;">Diskon</td><td style="padding:5px 0;text-align:right;color:#e11d48;font-weight:700;">-${esc(formatIDR(Number(inv.discount_amount || 0)))}</td></tr>` : ''}
          ${Number(inv.shipping_cost || 0) > 0 ? `<tr><td style="padding:5px 0;color:#475569;">Ongkos Kirim</td><td style="padding:5px 0;text-align:right;font-weight:700;">+${esc(formatIDR(Number(inv.shipping_cost || 0)))}</td></tr>` : ''}
          ${Number(inv.other_fees || 0) > 0 ? `<tr><td style="padding:5px 0;color:#475569;">Biaya Lainnya</td><td style="padding:5px 0;text-align:right;font-weight:700;">+${esc(formatIDR(Number(inv.other_fees || 0)))}</td></tr>` : ''}
          ${taxSummary.hasTax && showDppRow && primaryDpp > 0 ? `<tr><td style="padding:5px 0;color:#64748b;">DPP${esc(dppLabelSuffix)}</td><td style="padding:5px 0;text-align:right;font-weight:600;">${esc(formatIDR(primaryDpp))}</td></tr>` : ''}
          ${taxRowsHtml}
          <tr style="border-top:2px solid #0f172a;font-size:15px;font-weight:900;"><td style="padding:10px 0;">Total Tagihan</td><td style="padding:10px 0;text-align:right;">${esc(formatIDR(grandTotal))}</td></tr>
          ${normalizedAmountPaid > 0 ? `<tr><td style="padding:4px 0;color:#059669;font-weight:600;">Telah Dibayar</td><td style="padding:4px 0;text-align:right;color:#059669;font-weight:700;">-${esc(formatIDR(normalizedAmountPaid))}</td></tr>` : ''}
          <tr style="border-top:1px solid #cbd5e1;font-weight:800;color:${remainingBalance > 0 ? '#be123c' : '#059669'};"><td style="padding:8px 0;">Sisa Tagihan</td><td style="padding:8px 0;text-align:right;">${esc(formatIDR(remainingBalance))}</td></tr>
        </table>
      </div>

      ${showNotes && raw.notes ? `<div style="margin-top:24px;padding:12px;background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;font-size:11px;line-height:1.5;"><strong>Catatan:</strong><br/>${esc(raw.notes).replace(/\n/g, '<br/>')}</div>` : ''}
    </body></html>`)
  }

  const handlePrintLabelDirect = () => {
    const esc = (s: any) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    const showSku = raw.show_sku !== false
    const showDescription = raw.show_description !== false
    const showNotes = raw.show_notes !== false
    const customNotes = String(raw.notes || '')

    const labelShopName = (typeof window !== 'undefined' ? localStorage.getItem('shapeup_label_shop_name') : null) || businessName || 'TOKO KAMI'
    const labelSenderCity = (typeof window !== 'undefined' ? localStorage.getItem('shapeup_label_sender_city') : null) || 'Indonesia'
    const labelSenderPhone = (typeof window !== 'undefined' ? localStorage.getItem('shapeup_label_sender_phone') : null) || ''
    const labelFooterBody = (typeof window !== 'undefined' ? localStorage.getItem('shapeup_label_footer_body') : null) || 'Terima kasih telah berbelanja!'

    const metaArr = Array.isArray(raw.meta_data) ? raw.meta_data : []
    const kurir = metaArr.find((m: any) => m?.key === 'shapeup_kurir_awb')?.value || ''
    const resi = metaArr.find((m: any) => m?.key === 'shapeup_resi_awb')?.value || ''
    const courierResiInfo = [kurir ? `KURIR: ${kurir}` : '', resi ? `RESI: ${resi}` : ''].filter(Boolean).join(' • ')

    const addrObj = inv.customers?.address_data
    const formattedAddr = addrObj
      ? [addrObj.address_line1, addrObj.address_line2, addrObj.subdistrict, addrObj.city, addrObj.state, addrObj.postcode, addrObj.country]
          .filter(Boolean)
          .join(', ')
      : ''

    const recipientName = inv.customers?.name || 'Pelanggan Umum'
    const recipientAddressDetails = [inv.customers?.phone || '', formattedAddr].filter(Boolean).join('\n')

    const itemsHtml = (items.length > 0 ? items : [{ name: 'Item Faktur', quantity: 1, sku: '-' }])
      .map((item: any) => `
        <tr style="border-top: 0.2mm dashed rgba(0,0,0,0.3);">
          <td style="padding: 1mm 1mm 1mm 0; text-align: left; vertical-align: top;">
            <div style="font-weight: bold; font-size: 8pt; color: black; font-family: monospace;">${esc(item.name || '-')}</div>
            ${showDescription && item.description ? `<div style="font-size: 6.5pt; color: #4b5563; margin-top: 0.5mm; line-height: 1.2; font-family: monospace; text-transform: none;">${esc(item.description)}</div>` : ''}
          </td>
          ${showSku ? `<td style="padding: 1mm 0; font-family: monospace; font-size: 7pt; color: #374151; vertical-align: top;">${esc(item.sku || '-')}</td>` : ''}
          <td style="padding: 1mm 0; text-align: center; font-weight: bold; font-family: monospace; font-size: 8pt; vertical-align: top; width: 18mm;">${esc(item.quantity || 1)}</td>
        </tr>
      `).join('')

    const notesHtml = showNotes && customNotes ? `
      <div style="margin: 2mm 0; font-size: 6.5pt; font-family: monospace; color: black; line-height: 1.2; text-align: left;">
        <div style="font-weight: bold; text-transform: uppercase; margin-bottom: 0.5mm;">Catatan Pembayaran & Informasi Tambahan:</div>
        <div style="white-space: pre-wrap; padding: 1mm; border: 0.2mm dashed rgba(0,0,0,0.3); border-radius: 2px; text-transform: none;">${esc(customNotes)}</div>
      </div>
    ` : ''

    const courierHtml = courierResiInfo ? `
      <div style="font-size: 11pt; font-weight: 900; font-family: monospace; margin-top: 3mm; border-top: 0.3mm dashed rgba(0,0,0,0.4); padding-top: 2mm; text-transform: uppercase; text-align: left;">
        ${esc(courierResiInfo)}
      </div>
    ` : ''

    printHtmlViaIframe(`
      <html>
        <head>
          <title>Cetak Label Pengiriman - ${esc(inv.order_number)}</title>
          <style>
            @page { size: 100mm 150mm; margin: 0 !important; }
            html, body { background-color: white !important; color: black !important; margin: 0 !important; padding: 0 !important; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; width: 100mm; height: 150mm; box-sizing: border-box; }
            * { box-sizing: border-box; -webkit-print-color-adjust: exact !important; print-color-adjust: exact !important; }
            .wrapper { width: 100%; padding-top: 20pt; padding-left: 4mm; padding-right: 4mm; }
            .text-center { text-align: center; }
            .font-bold { font-weight: bold; }
            .font-mono { font-family: monospace; }
            .w-full { width: 100%; }
            .flex { display: flex; }
            .justify-between { justify-content: space-between; }
            .items-center { align-items: center; }
          </style>
        </head>
        <body>
          <div class="wrapper">
            <div class="text-center">
              <div style="font-size: 18pt; font-weight: 900; text-transform: uppercase; margin: 0; padding: 0; line-height: 1;">
                ${esc(labelShopName)}
              </div>
              <div style="border-top: 0.6mm solid black; width: 100%; margin-top: 1mm; margin-bottom: 1.5mm;"></div>
              <div style="font-size: 8.5pt; font-weight: bold; font-family: monospace; text-transform: uppercase; letter-spacing: -0.2px;">
                PENGIRIM: ${esc(labelShopName)}, ${esc(labelSenderCity)}${labelSenderPhone ? ` • ${esc(labelSenderPhone)}` : ''}
              </div>
              <div style="border-bottom: 0.4mm solid black; width: 100%; margin-top: 1.5mm; margin-bottom: 2mm;"></div>
            </div>

            <div class="flex justify-between items-center" style="font-size: 8pt; font-family: monospace; border-bottom: 0.2mm dashed rgba(0,0,0,0.4); padding-bottom: 1.5mm; margin-bottom: 2mm;">
              <div>${esc(formatDisplayDate(inv.order_date, 'medium', timezone))}</div>
              <div class="font-bold">#${esc(inv.order_number)}</div>
            </div>

            <div class="font-mono" style="line-height: 1.4; margin: 1.5mm 0; text-align: left;">
              <div style="font-weight: bold; font-size: 7.5pt; letter-spacing: 1px; color: #70706e; margin-bottom: 1mm; text-transform: uppercase;">KEPADA:</div>
              <div>
                <div style="font-weight: 900; font-size: 8pt; color: black;">${esc(recipientName)}</div>
                <div style="white-space: pre-wrap; font-weight: normal; font-size: 6.5pt; color: black; margin-top: 0.5mm;">${esc(recipientAddressDetails)}</div>
              </div>
              ${courierHtml}
            </div>

            <div style="margin: 2mm 0; font-size: 8pt; font-family: monospace;">
              <div style="border-top: 0.3mm solid black; margin-bottom: 1mm;"></div>
              <table class="w-full" style="text-align: left; border-collapse: collapse; text-transform: uppercase;">
                <thead>
                  <tr style="font-weight: bold; font-size: 7.5pt; border-bottom: 0.3mm solid black;">
                    <th style="padding-bottom: 1mm; padding-top: 0.5mm; text-align: left;">Item / Deskripsi</th>
                    ${showSku ? `<th style="padding-bottom: 1mm; padding-top: 0.5mm; width: 25mm; text-align: left;">SKU</th>` : ''}
                    <th style="padding-bottom: 1mm; padding-top: 0.5mm; width: 18mm; text-align: center;">Kuantitas</th>
                  </tr>
                </thead>
                <tbody>${itemsHtml}</tbody>
              </table>
              <div style="border-bottom: 0.3mm solid black; margin-top: 1mm;"></div>
            </div>

            ${notesHtml}

            <div style="margin-top: 8mm; font-size: 8pt; font-family: monospace; line-height: 1.4; white-space: pre-wrap; text-align: center;">${esc(labelFooterBody).replace(/\n/g, '<br>')}</div>
          </div>
        </body>
      </html>
    `)
  }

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
            <h3 className="text-xs font-semibold text-slate-700">Daftar Pembayaran</h3>
            {canPay && (
              <button
                type="button"
                onClick={openQuickPay}
                className="text-[11px] font-semibold text-blue-600 hover:underline cursor-pointer"
              >
                + Catat Pembayaran
              </button>
            )}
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

      {/* Quick Payment Modal (z-[1100] above FullScreenModal) */}
      {showPayModal && (
        <div className="fixed inset-0 z-[1100] bg-black/50 flex items-center justify-center p-4">
          <form onSubmit={handleQuickPaySubmit} className="bg-white rounded-xl max-w-md w-full p-5 space-y-4 shadow-xl">
            <div className="flex items-center justify-between border-b border-slate-100 pb-3">
              <div>
                <h4 className="text-sm font-bold text-slate-900">Catat Pembayaran {inv.order_number}</h4>
                <p className="text-xs text-slate-500">Sisa tagihan: {formatIDR(remainingBalance)}</p>
              </div>
              <button type="button" onClick={() => setShowPayModal(false)} className="text-slate-400 hover:text-slate-700 cursor-pointer">
                ✕
              </button>
            </div>

            <div className="space-y-3 text-xs">
              <div>
                <label className="block font-medium text-slate-600 mb-1">Akun Kas / Bank</label>
                <select
                  value={payAccountId}
                  onChange={e => setPayAccountId(e.target.value)}
                  className="w-full px-3 py-2 border border-slate-200 rounded-md bg-white text-slate-800"
                >
                  {paymentAccounts.map(acc => (
                    <option key={acc.id} value={acc.id}>({acc.code}) {acc.name}</option>
                  ))}
                  {storeCreditBalance > 0 && (
                    <option value={storeCreditAccountId || 'store_credit'}>
                      [202000] Saldo Kredit Pelanggan (Tersedia: {formatIDR(storeCreditBalance)})
                    </option>
                  )}
                </select>
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block font-medium text-slate-600 mb-1">Nominal (Rp)</label>
                  <input
                    type="number"
                    min={1}
                    max={remainingBalance}
                    value={payAmount || ''}
                    onChange={e => setPayAmount(Math.max(0, Number(e.target.value)))}
                    className="w-full px-3 py-2 border border-slate-200 rounded-md text-right tabular-nums"
                  />
                </div>
                <div>
                  <label className="block font-medium text-slate-600 mb-1">Tanggal Bayar</label>
                  <input
                    type="date"
                    value={payDate}
                    onChange={e => setPayDate(e.target.value)}
                    className="w-full px-3 py-2 border border-slate-200 rounded-md"
                  />
                </div>
              </div>

              <div>
                <label className="block font-medium text-slate-600 mb-1">Catatan (Opsional)</label>
                <input
                  type="text"
                  placeholder="Referensi transfer / keterangan..."
                  value={payNotes}
                  onChange={e => setPayNotes(e.target.value)}
                  className="w-full px-3 py-2 border border-slate-200 rounded-md"
                />
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-2 border-t border-slate-100">
              <button
                type="button"
                onClick={() => setShowPayModal(false)}
                className="px-3 py-2 text-xs font-medium text-slate-600 border border-slate-200 rounded-md hover:bg-slate-50 cursor-pointer"
              >
                Batal
              </button>
              <button
                type="submit"
                disabled={paySubmitting || payAmount <= 0}
                className="px-4 py-2 text-xs font-semibold text-white bg-blue-600 hover:bg-blue-700 rounded-md disabled:opacity-50 cursor-pointer"
              >
                {paySubmitting ? 'Menyimpan...' : 'Simpan Pembayaran'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* RMA & Credit Memo Modal */}
      <CreateRmaModal
        isOpen={showRmaModal}
        onClose={() => setShowRmaModal(false)}
        order={inv}
        defaultExpressMode={true}
        onSuccess={async (res) => {
          setActionFeedback({
            type: 'ok',
            text: res?.message || 'Retur / Nota Kredit berhasil diproses dan saldo faktur diperbarui.'
          })
          await refreshDetail()
        }}
      />

      {/* Reusable Zoho/Xero Jurnal & Riwayat Modal */}
      <DocumentLedgerHistoryModal
        isOpen={showHistoryModal}
        onClose={() => setShowHistoryModal(false)}
        documentId={inv.id}
        documentNumber={inv.order_number}
        businessId={businessId}
        timezone={timezone}
        paymentHistory={paymentHistory}
        initialTab={historyInitialTab}
      />

      {/* Contextual SaaS Confirmation Modal (Terbitkan, Kirim, Selesai, Hapus/Void) */}
      {pendingStatusAction && (() => {
        const cfg = (() => {
          switch (pendingStatusAction) {
            case 'processing':
              return {
                title: `Terbitkan Faktur ${inv.order_number}?`,
                desc: 'Faktur akan resmi diterbitkan ke pelanggan. Sistem otomatis mencatat Piutang Usaha (103000), Pendapatan Penjualan, dan Hutang Pajak (jika ada) ke Buku Besar.',
                btnLabel: 'Ya, Terbitkan Faktur',
                btnCls: 'bg-blue-600 hover:bg-blue-700 text-white'
              }
            case 'shipped':
              return {
                title: `Tandai Dikirim — ${inv.order_number}?`,
                desc: 'Status dokumen akan berubah menjadi Dikirim. Sistem akan memotong stok fisik gudang (stock moves) dan mencatat jurnal HPP (501000 / 102000) sesuai pengaturan bisnis.',
                btnLabel: 'Ya, Tandai Dikirim',
                btnCls: 'bg-indigo-600 hover:bg-indigo-700 text-white'
              }
            case 'completed':
              return {
                title: `Selesaikan Faktur ${inv.order_number}?`,
                desc: 'Status dokumen akan ditandai Selesai. Pastikan barang/jasa telah diterima dengan baik oleh pelanggan.',
                btnLabel: 'Ya, Tandai Selesai',
                btnCls: 'bg-emerald-600 hover:bg-emerald-700 text-white'
              }
            case 'cancelled':
            default:
              return {
                title: isDraft ? `Hapus Draft ${inv.order_number}?` : `Batalkan (Void) Faktur ${inv.order_number}?`,
                desc: isDraft
                  ? `Draft faktur senilai ${formatIDR(grandTotal)} akan dibatalkan/dihapus dari daftar aktif.`
                  : `Faktur senilai ${formatIDR(grandTotal)} akan dibatalkan secara permanen. Sistem otomatis membuat jurnal pembalikan di Buku Besar dan mengembalikan stok fisik gudang.`,
                btnLabel: isDraft ? 'Ya, Hapus Draft' : 'Ya, Batalkan Faktur',
                btnCls: 'bg-rose-600 hover:bg-rose-700 text-white'
              }
          }
        })()

        return (
          <div className="fixed inset-0 z-[1100] bg-black/50 flex items-center justify-center p-4">
            <div className="bg-white rounded-xl max-w-md w-full p-5 space-y-4 shadow-xl border border-slate-200">
              <div className="space-y-1.5">
                <h4 className="text-sm font-bold text-slate-900">{cfg.title}</h4>
                <p className="text-xs text-slate-600 leading-relaxed">{cfg.desc}</p>
              </div>
              <div className="px-3 py-2 rounded-md bg-slate-50 border border-slate-200 flex justify-between text-xs">
                <span className="text-slate-500">Pelanggan: <strong className="text-slate-800">{inv.customers?.name || 'Pelanggan Umum'}</strong></span>
                <span className="font-bold text-slate-900 tabular-nums">{formatIDR(grandTotal)}</span>
              </div>
              {pendingStatusAction === 'cancelled' && (inv.status === 'shipped' || inv.status === 'completed') && (
                <div className="space-y-2 pt-1">
                  <div className="text-xs font-semibold text-slate-700">Tujuan Pengembalian Stok Produk:</div>
                  <div className="grid grid-cols-1 gap-2 text-xs">
                    <label
                      className={`flex items-start gap-2.5 p-2.5 rounded-lg border cursor-pointer transition-colors ${
                        cancelRestoreBucket === 'quarantine'
                          ? 'border-blue-500 bg-blue-50/50'
                          : 'border-slate-200 hover:bg-slate-50'
                      }`}
                    >
                      <input
                        type="radio"
                        name="cancelRestoreBucket"
                        checked={cancelRestoreBucket === 'quarantine'}
                        onChange={() => setCancelRestoreBucket('quarantine')}
                        className="mt-0.5 text-blue-600"
                      />
                      <div>
                        <div className="font-semibold text-slate-800">Karantina Retur (Default)</div>
                        <div className="text-[11px] text-slate-500">Barang ditahan untuk cek fisik/QC sebelum masuk stok siap jual.</div>
                      </div>
                    </label>
                    <label
                      className={`flex items-start gap-2.5 p-2.5 rounded-lg border cursor-pointer transition-colors ${
                        cancelRestoreBucket === 'main'
                          ? 'border-blue-500 bg-blue-50/50'
                          : 'border-slate-200 hover:bg-slate-50'
                      }`}
                    >
                      <input
                        type="radio"
                        name="cancelRestoreBucket"
                        checked={cancelRestoreBucket === 'main'}
                        onChange={() => setCancelRestoreBucket('main')}
                        className="mt-0.5 text-blue-600"
                      />
                      <div>
                        <div className="font-semibold text-slate-800">Gudang Utama (Langsung Siap Jual)</div>
                        <div className="text-[11px] text-slate-500">Barang langsung menambah stok aktif tanpa melalui karantina.</div>
                      </div>
                    </label>
                  </div>
                </div>
              )}
              <div className="flex justify-end gap-2 pt-2 border-t border-slate-100">
                <button
                  type="button"
                  disabled={actionBusy}
                  onClick={() => setPendingStatusAction(null)}
                  className="px-3 py-2 text-xs font-medium text-slate-600 border border-slate-200 rounded-md hover:bg-slate-50 cursor-pointer disabled:opacity-50"
                >
                  Batal
                </button>
                <button
                  type="button"
                  disabled={actionBusy}
                  onClick={() => executeStatusTransition(pendingStatusAction)}
                  className={`px-4 py-2 text-xs font-semibold rounded-md cursor-pointer disabled:opacity-50 ${cfg.btnCls}`}
                >
                  {actionBusy ? 'Memproses...' : cfg.btnLabel}
                </button>
              </div>
            </div>
          </div>
        )
      })()}
    </section>
  )
}
