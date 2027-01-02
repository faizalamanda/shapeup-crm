// ShapeUp CRM — Credit Note / Bukti Retur Print Module (A4 Formal + Thermal 58/80mm)
// Reuses existing POS PrinterAdapter (Android SPP / Web Bluetooth BLE / USB Iframe) without modifying printerAdapter.ts.

import {
  getPrinterAdapter,
  type PrintResult,
  type ReceiptData,
  type ReceiptItem
} from '@/lib/pos/printerAdapter'
import { getStoredReceiptSettings } from '@/lib/pos/receiptSettings'
import { formatDisplayDate, DEFAULT_TIMEZONE } from '@/lib/timeUtils'
import { RMA_REASON_MAP, type RmaRequestRecord } from './types'

export interface CreditNoteBusinessInfo {
  name: string
  address?: string | null
  phone?: string | null
  logo_url?: string | null
}

interface ParsedTaxLine {
  name: string
  rate: number
  taxable_amount: number
  tax_amount: number
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function formatIDR(val: number): string {
  return new Intl.NumberFormat('id-ID', {
    style: 'currency',
    currency: 'IDR',
    maximumFractionDigits: 0
  }).format(Math.round(Number(val) || 0))
}

function getDispositionLabel(disposition: string | null | undefined): string {
  switch (disposition) {
    case 'restock':
      return 'Layak Jual (Rak)'
    case 'quarantine':
      return 'Karantina QC'
    case 'writeoff':
      return 'Rusak / Buang'
    case 'no_return':
      return 'Tidak Kembali'
    case 'rtv_vendor':
      return 'Retur ke Supplier'
    case 'lost_in_transit':
      return 'Hilang di Kurir'
    default:
      return 'Menunggu QC'
  }
}

function getSettlementMethodLabel(method: string | null | undefined): string {
  switch (method) {
    case 'store_credit':
      return 'Saldo Belanja Pelanggan (Store Credit)'
    case 'apply_other_invoice':
      return 'Potong Tagihan / Piutang Nota Lain'
    case 'credit_memo':
      return 'Credit Memo (Potong Piutang Nota)'
    case 'refund':
      return 'Pengembalian Dana (Kas / Bank)'
    case 'exchange':
      return 'Tukar Barang (Exchange)'
    default:
      return 'Belum Diselesaikan'
  }
}

function resolveCreditNoteCustomerName(rma: RmaRequestRecord): string {
  if (rma.customer?.name) return rma.customer.name
  if (rma.orders?.customers?.name) return rma.orders.customers.name
  const sj = rma.settlement_json
  if (sj && typeof sj.customer_name === 'string' && sj.customer_name.trim()) {
    return sj.customer_name.trim()
  }
  return 'Pelanggan Umum'
}

function resolveCreditNoteTaxInfo(rma: RmaRequestRecord): {
  dppAmount: number
  taxTotal: number
  taxLines: ParsedTaxLine[]
} {
  const sj = rma.settlement_json
  const rawTaxTotal =
    typeof rma.tax_total === 'number'
      ? rma.tax_total
      : sj && typeof sj.tax_total === 'number'
      ? sj.tax_total
      : 0

  const rawLines = Array.isArray(rma.tax_lines)
    ? rma.tax_lines
    : sj && Array.isArray(sj.tax_lines)
    ? sj.tax_lines
    : []

  const taxLines: ParsedTaxLine[] = rawLines
    .filter((tl): tl is Record<string, unknown> => Boolean(tl && typeof tl === 'object'))
    .map((tl) => ({
      name: String(tl.name || 'PPN'),
      rate: Number(tl.rate || 0),
      taxable_amount: Number(tl.taxable_amount || 0),
      tax_amount: Number(tl.tax_amount || 0)
    }))
    .filter((tl) => tl.tax_amount > 0)

  const taxTotal = Math.max(0, Math.round(Number(rawTaxTotal) || 0))
  const gross = Math.max(0, Math.round(Number(rma.gross_return_amount) || 0))
  const rawDpp =
    sj && typeof sj.dpp_amount === 'number' && sj.dpp_amount > 0
      ? Math.round(sj.dpp_amount)
      : Math.max(0, gross - taxTotal)

  return {
    dppAmount: rawDpp,
    taxTotal,
    taxLines
  }
}

/**
 * Maps an RmaRequestRecord (Standalone CN or Order-linked RMA) into POS ReceiptData
 * so Android SPP, Web Bluetooth BLE 4KB, and Desktop USB Thermal printers all work out of the box.
 */
export function buildCreditNoteReceiptData(
  rma: RmaRequestRecord,
  business: CreditNoteBusinessInfo,
  timezone: string = DEFAULT_TIMEZONE
): ReceiptData {
  const isStandalone = Boolean(rma.is_standalone || !rma.order_id)
  const customerName = resolveCreditNoteCustomerName(rma)
  const { dppAmount, taxTotal } = resolveCreditNoteTaxInfo(rma)
  const settings = getStoredReceiptSettings(business.name)

  const items: ReceiptItem[] = (rma.rma_items || []).map((it) => {
    const qty = Number(it.qty || 0)
    const unitPrice = Number(it.unit_net_price || 0)
    const lineSub = Number(it.line_refund || Math.round(qty * unitPrice))
    return {
      name: it.variant_name ? `${it.name} (${it.variant_name})` : it.name,
      quantity: qty,
      price: unitPrice,
      subtotal: Math.round(lineSub)
    }
  })

  const reasonLabel = RMA_REASON_MAP[rma.reason_code]?.label || rma.reason_code
  const refNote = isStandalone
    ? rma.external_reference_no
      ? `Ref Nota Lama: ${rma.external_reference_no}`
      : 'Retur Mandiri (Tanpa Order)'
    : rma.orders?.order_number
    ? `Order Asal: #${rma.orders.order_number}`
    : ''

  const noteParts = [
    refNote,
    `Alasan: ${reasonLabel}`,
    rma.reason_note ? `Catatan: ${rma.reason_note}` : '',
    rma.fulfillment_stage === 'cancelled' ? 'STATUS: DIBATALKAN (VOID)' : ''
  ].filter(Boolean)

  return {
    businessName: business.name || settings.storeName || 'ShapeUp CRM',
    businessAddress: business.address || settings.address || undefined,
    businessPhone: business.phone || settings.phone || undefined,
    receiptTitle:
      rma.fulfillment_stage === 'cancelled'
        ? 'NOTA KREDIT (VOID / BATAL)'
        : 'NOTA KREDIT / BUKTI RETUR',
    orderNumber: rma.rma_number,
    orderNumberLabel: 'No. Retur',
    originalOrderNumber: rma.orders?.order_number || rma.external_reference_no || undefined,
    returnNumber: rma.rma_number,
    returnReason: reasonLabel,
    date: formatDisplayDate(rma.created_at, 'datetime', timezone),
    cashierName: rma.created_by_name || 'Admin',
    customerName,
    items,
    subtotal: taxTotal > 0 ? dppAmount : Math.round(Number(rma.gross_return_amount) || 0),
    discountTotal: Math.round(Number(rma.restocking_fee) || 0),
    taxTotal,
    grandTotal: Math.round(Number(rma.net_credit_amount) || 0),
    paymentMethod: getSettlementMethodLabel(rma.settlement_method),
    orderNote: noteParts.join(' | '),
    note: settings.footerNote || 'Simpan nota kredit ini sebagai bukti retur yang sah.',
    paperSize: settings.paperSize || '58mm',
    paperAlignment: settings.paperAlignment,
    paperOffsetMm: settings.paperOffsetMm,
    paperTopOffsetMm: settings.paperTopOffsetMm,
    showLogo: settings.showLogo,
    logoUrl: business.logo_url || settings.logoUrl || undefined,
    logoBase64: settings.logoBase64 || undefined
  }
}

export async function printCreditNoteThermal(
  rma: RmaRequestRecord,
  business: CreditNoteBusinessInfo,
  timezone: string = DEFAULT_TIMEZONE
): Promise<PrintResult> {
  const settings = getStoredReceiptSettings(business.name)
  const receiptData = buildCreditNoteReceiptData(rma, business, timezone)
  const adapter = getPrinterAdapter(settings.connectionType || 'system')
  return adapter.print(receiptData, settings.paperSize || '58mm')
}

export function buildCreditNoteA4Html(
  rma: RmaRequestRecord,
  business: CreditNoteBusinessInfo,
  timezone: string = DEFAULT_TIMEZONE
): string {
  const isStandalone = Boolean(rma.is_standalone || !rma.order_id)
  const isVoided = rma.fulfillment_stage === 'cancelled'
  const customerName = resolveCreditNoteCustomerName(rma)
  const customerPhone = rma.customer?.phone || rma.orders?.customers?.phone || ''
  const { dppAmount, taxTotal, taxLines } = resolveCreditNoteTaxInfo(rma)
  const reasonLabel = RMA_REASON_MAP[rma.reason_code]?.label || rma.reason_code
  const settlementLabel = getSettlementMethodLabel(rma.settlement_method)
  const refDisplay = isStandalone
    ? rma.external_reference_no || 'Tanpa Referensi Nota (Mandiri)'
    : rma.orders?.order_number
    ? `#${rma.orders.order_number}`
    : '-'

  const rowsHtml = (rma.rma_items || [])
    .map((it, index) => {
      const qty = Number(it.qty || 0)
      const unitPrice = Number(it.unit_net_price || 0)
      const lineSub = Math.round(Number(it.line_refund || qty * unitPrice))
      const prodTitle = it.variant_name
        ? `${escapeHtml(it.name)} <span style="color:#64748b">(${escapeHtml(it.variant_name)})</span>`
        : escapeHtml(it.name)
      const skuPart = it.sku ? `<div style="font-size:10px;color:#64748b">SKU: ${escapeHtml(it.sku)}</div>` : ''
      return `
        <tr>
          <td style="text-align:center">${index + 1}</td>
          <td>
            <div style="font-weight:700;color:#0f172a">${prodTitle}</div>
            ${skuPart}
          </td>
          <td>${escapeHtml(getDispositionLabel(it.disposition))}</td>
          <td style="text-align:right;font-variant-numeric:tabular-nums">${qty}</td>
          <td style="text-align:right;font-variant-numeric:tabular-nums">${escapeHtml(formatIDR(unitPrice))}</td>
          <td style="text-align:right;font-weight:700;font-variant-numeric:tabular-nums">${escapeHtml(formatIDR(lineSub))}</td>
        </tr>
      `
    })
    .join('')

  const taxRowsHtml =
    taxTotal > 0
      ? taxLines.length > 0
        ? taxLines
            .map(
              (tl) => `
                <tr>
                  <td style="color:#475569">${escapeHtml(tl.name)} (${tl.rate}%)</td>
                  <td style="text-align:right;font-variant-numeric:tabular-nums">${escapeHtml(formatIDR(tl.tax_amount))}</td>
                </tr>
              `
            )
            .join('')
        : `
            <tr>
              <td style="color:#475569">PPN Retur</td>
              <td style="text-align:right;font-variant-numeric:tabular-nums">${escapeHtml(formatIDR(taxTotal))}</td>
            </tr>
          `
      : ''

  const restockingFee = Math.round(Number(rma.restocking_fee) || 0)
  const netCredit = Math.round(Number(rma.net_credit_amount) || 0)
  const grossReturn = Math.round(Number(rma.gross_return_amount) || 0)

  return `<!DOCTYPE html>
<html lang="id">
<head>
  <meta charset="utf-8" />
  <title>Nota Kredit ${escapeHtml(rma.rma_number)}</title>
  <style>
    @page { size: A4 portrait; margin: 14mm; }
    * { box-sizing: border-box; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      color: #0f172a;
      margin: 0;
      padding: 0;
      font-size: 12px;
      line-height: 1.45;
      background: #ffffff;
    }
    .page {
      position: relative;
      max-width: 190mm;
      margin: 0 auto;
    }
    .void-stamp {
      position: fixed;
      top: 38%;
      left: 50%;
      transform: translate(-50%, -50%) rotate(-24deg);
      font-size: 64px;
      font-weight: 900;
      color: rgba(225, 29, 72, 0.14);
      border: 6px solid rgba(225, 29, 72, 0.22);
      padding: 8px 28px;
      border-radius: 12px;
      letter-spacing: 6px;
      pointer-events: none;
    }
    .header {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      border-bottom: 2px solid #0f172a;
      padding-bottom: 14px;
      margin-bottom: 16px;
    }
    .biz-name { font-size: 18px; font-weight: 900; color: #0f172a; }
    .biz-meta { font-size: 11px; color: #475569; margin-top: 2px; max-width: 320px; }
    .doc-title { text-align: right; }
    .doc-title h1 { margin: 0; font-size: 18px; font-weight: 900; letter-spacing: 0.5px; color: #0f172a; }
    .doc-badge {
      display: inline-block;
      margin-top: 4px;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 10px;
      font-weight: 800;
      text-transform: uppercase;
      background: ${isVoided ? '#ffe4e6' : isStandalone ? '#ede9fe' : '#e0f2fe'};
      color: ${isVoided ? '#be123c' : isStandalone ? '#6d28d9' : '#0369a1'};
    }
    .meta-grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 14px;
      margin-bottom: 16px;
    }
    .meta-box {
      border: 1px solid #e2e8f0;
      border-radius: 8px;
      padding: 10px 12px;
      background: #f8fafc;
    }
    .meta-label { font-size: 10px; font-weight: 800; text-transform: uppercase; color: #64748b; margin-bottom: 4px; }
    .meta-row { display: flex; justify-content: space-between; gap: 8px; margin-top: 2px; font-size: 11px; }
    table.items {
      width: 100%;
      border-collapse: collapse;
      margin-bottom: 16px;
    }
    table.items th {
      background: #0f172a;
      color: #ffffff;
      font-size: 10px;
      text-transform: uppercase;
      letter-spacing: 0.4px;
      padding: 8px 8px;
      text-align: left;
    }
    table.items td {
      padding: 8px 8px;
      border-bottom: 1px solid #e2e8f0;
      vertical-align: top;
      font-size: 11px;
    }
    .summary-wrap {
      display: flex;
      justify-content: space-between;
      gap: 18px;
      align-items: flex-start;
    }
    .notes-box {
      flex: 1;
      border: 1px solid #e2e8f0;
      border-radius: 8px;
      padding: 10px 12px;
      font-size: 11px;
      color: #334155;
    }
    table.totals {
      width: 270px;
      border-collapse: collapse;
      font-size: 11.5px;
    }
    table.totals td {
      padding: 5px 4px;
    }
    table.totals tr.grand td {
      border-top: 2px solid #0f172a;
      padding-top: 8px;
      font-size: 14px;
      font-weight: 900;
      color: #0f172a;
    }
    .signatures {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 40px;
      margin-top: 38px;
      text-align: center;
      font-size: 11px;
      color: #475569;
    }
    .sig-line {
      margin-top: 52px;
      border-top: 1px solid #94a3b8;
      padding-top: 5px;
      font-weight: 700;
      color: #0f172a;
    }
    .footer-note {
      margin-top: 26px;
      padding-top: 10px;
      border-top: 1px dashed #cbd5e1;
      text-align: center;
      font-size: 10px;
      color: #64748b;
    }
  </style>
</head>
<body>
  <div class="page">
    ${isVoided ? '<div class="void-stamp">VOID / BATAL</div>' : ''}

    <div class="header">
      <div>
        <div class="biz-name">${escapeHtml(business.name || 'ShapeUp CRM')}</div>
        ${business.address ? `<div class="biz-meta">${escapeHtml(business.address)}</div>` : ''}
        ${business.phone ? `<div class="biz-meta">Telp / WA: ${escapeHtml(business.phone)}</div>` : ''}
      </div>
      <div class="doc-title">
        <h1>NOTA KREDIT / BUKTI RETUR</h1>
        <div class="doc-badge">${
          isVoided ? 'Dibatalkan (Void)' : isStandalone ? 'Retur Penjualan Mandiri' : 'Retur Pesanan (RMA)'
        }</div>
      </div>
    </div>

    <div class="meta-grid">
      <div class="meta-box">
        <div class="meta-label">Informasi Pelanggan</div>
        <div style="font-size:13px;font-weight:800;color:#0f172a">${escapeHtml(customerName)}</div>
        ${customerPhone ? `<div style="font-size:11px;color:#475569;margin-top:2px">HP / WA: ${escapeHtml(customerPhone)}</div>` : ''}
        <div style="font-size:11px;color:#475569;margin-top:4px">
          Penyelesaian: <strong style="color:#0f172a">${escapeHtml(settlementLabel)}</strong>
        </div>
      </div>
      <div class="meta-box">
        <div class="meta-label">Detail Dokumen</div>
        <div class="meta-row"><span>No. Nota Kredit</span><strong>${escapeHtml(rma.rma_number)}</strong></div>
        <div class="meta-row"><span>Tanggal</span><strong>${escapeHtml(formatDisplayDate(rma.created_at, 'datetime', timezone))}</strong></div>
        <div class="meta-row"><span>Referensi</span><strong>${escapeHtml(refDisplay)}</strong></div>
        <div class="meta-row"><span>Alasan Retur</span><strong>${escapeHtml(reasonLabel)}</strong></div>
      </div>
    </div>

    <table class="items">
      <thead>
        <tr>
          <th style="width:36px;text-align:center">No</th>
          <th>Produk / Item</th>
          <th style="width:125px">Kondisi Fisik</th>
          <th style="width:55px;text-align:right">Qty</th>
          <th style="width:110px;text-align:right">Harga Satuan</th>
          <th style="width:120px;text-align:right">Subtotal</th>
        </tr>
      </thead>
      <tbody>
        ${rowsHtml}
      </tbody>
    </table>

    <div class="summary-wrap">
      <div class="notes-box">
        <div class="meta-label">Catatan Audit Retur</div>
        <div>${escapeHtml(rma.reason_note || '-')}</div>
        ${
          isVoided && rma.void_reason
            ? `<div style="margin-top:8px;color:#be123c;font-weight:700">Alasan Void: ${escapeHtml(rma.void_reason)}</div>`
            : ''
        }
      </div>
      <table class="totals">
        <tbody>
          ${
            taxTotal > 0
              ? `
                <tr>
                  <td style="color:#475569">DPP Retur</td>
                  <td style="text-align:right;font-variant-numeric:tabular-nums">${escapeHtml(formatIDR(dppAmount))}</td>
                </tr>
                ${taxRowsHtml}
              `
              : `
                <tr>
                  <td style="color:#475569">Subtotal Bruto</td>
                  <td style="text-align:right;font-variant-numeric:tabular-nums">${escapeHtml(formatIDR(grossReturn))}</td>
                </tr>
              `
          }
          ${
            restockingFee > 0
              ? `
                <tr>
                  <td style="color:#b45309">Biaya Restocking</td>
                  <td style="text-align:right;color:#b45309;font-variant-numeric:tabular-nums">− ${escapeHtml(formatIDR(restockingFee))}</td>
                </tr>
              `
              : ''
          }
          <tr class="grand">
            <td>Total Nilai Kredit</td>
            <td style="text-align:right;font-variant-numeric:tabular-nums">${escapeHtml(formatIDR(netCredit))}</td>
          </tr>
        </tbody>
      </table>
    </div>

    <div class="signatures">
      <div>
        <div>Dibuat / Disetujui Oleh,</div>
        <div class="sig-line">${escapeHtml(rma.created_by_name || 'Admin / Kasir')}</div>
      </div>
      <div>
        <div>Diterima Oleh Pelanggan,</div>
        <div class="sig-line">${escapeHtml(customerName)}</div>
      </div>
    </div>

    <div class="footer-note">
      Dokumen ini diterbitkan secara elektronik oleh ${escapeHtml(business.name || 'ShapeUp CRM')} sebagai bukti resmi Nota Kredit / Retur Penjualan.
    </div>
  </div>
</body>
</html>`
}

/**
 * Prints the formal A4 Credit Note via a hidden iframe with parent focus restoration
 * (prevents Desktop Chrome/Electron keyboard focus lock after print dialog closes).
 */
export function printCreditNoteA4(
  rma: RmaRequestRecord,
  business: CreditNoteBusinessInfo,
  timezone: string = DEFAULT_TIMEZONE
): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return

  const html = buildCreditNoteA4Html(rma, business, timezone)
  const iframe = document.createElement('iframe')
  iframe.style.position = 'fixed'
  iframe.style.right = '0'
  iframe.style.bottom = '0'
  iframe.style.width = '0'
  iframe.style.height = '0'
  iframe.style.border = '0'
  iframe.setAttribute('aria-hidden', 'true')
  document.body.appendChild(iframe)

  const doc = iframe.contentDocument || iframe.contentWindow?.document
  if (!doc || !iframe.contentWindow) {
    document.body.removeChild(iframe)
    return
  }

  let cleaned = false
  const cleanup = () => {
    if (cleaned) return
    cleaned = true
    try {
      iframe.blur()
      window.focus()
    } catch {
      // Non-fatal
    }
    setTimeout(() => {
      if (iframe.parentNode) {
        iframe.parentNode.removeChild(iframe)
      }
      try {
        window.focus()
      } catch {
        // Non-fatal
      }
    }, 150)
  }

  doc.open()
  doc.write(html)
  doc.close()

  const win = iframe.contentWindow
  win.onafterprint = cleanup

  setTimeout(() => {
    try {
      win.focus()
      win.print()
    } catch {
      cleanup()
    }
    // Safety fallback if browser does not fire onafterprint
    setTimeout(cleanup, 60000)
  }, 150)
}
