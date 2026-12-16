import { formatDisplayDate } from '@/lib/timeUtils'
import { extractPurchaseTaxSummary } from '@/lib/taxEngine'
import {
  Account,
  derivePurchaseStatus,
  formatIDR,
  getPurchaseBalance,
  Purchase
} from './purchaseTypes'
import type { PurchasePaymentCacheRow } from './purchaseCache'

export type PurchasePdfMode = 'bill' | 'po'

export interface PrintPurchasePdfOptions {
  purchase: Purchase
  businessName: string
  timezone: string
  today: string
  accounts: Account[]
  payments: PurchasePaymentCacheRow[]
  mode?: PurchasePdfMode
}

const esc = (val: unknown): string =>
  String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')

function printHtmlViaIframe(html: string) {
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

function getReceiptLabel(status?: string): string {
  if (status === 'full') return 'Diterima Penuh'
  if (status === 'partial') return 'Diterima Sebagian'
  return 'Belum Diterima'
}

function getPaymentLabel(status?: string): string {
  if (status === 'paid') return 'Lunas'
  if (status === 'partial') return 'Dibayar Sebagian'
  return 'Belum Dibayar'
}

function getStatusBadgeStyle(tone: string): { bg: string; color: string; border: string } {
  switch (tone) {
    case 'emerald':
      return { bg: '#ecfdf5', color: '#047857', border: '#a7f3d0' }
    case 'red':
      return { bg: '#fef2f2', color: '#b91c1c', border: '#fecaca' }
    case 'amber':
      return { bg: '#fffbeb', color: '#b45309', border: '#fde68a' }
    case 'blue':
      return { bg: '#eff6ff', color: '#1d4ed8', border: '#bfdbfe' }
    default:
      return { bg: '#f8fafc', color: '#475569', border: '#e2e8f0' }
  }
}

/**
 * Generates and prints a Zoho Books-style Purchase Bill / Purchase Order A4 PDF via hidden iframe.
 */
export function printPurchasePdf({
  purchase: p,
  businessName,
  timezone,
  today,
  accounts,
  payments,
  mode = 'bill'
}: PrintPurchasePdfOptions) {
  const items = Array.isArray(p.items_json) ? p.items_json : []
  const taxSummary = extractPurchaseTaxSummary(p)
  const taxById = new Map<string, string>()
  for (const tl of taxSummary.taxLines) {
    if (tl.tax_id) taxById.set(tl.tax_id, `${tl.short_code || tl.name} ${tl.rate}%`)
  }

  const getAccountLabel = (id?: string | null) => {
    if (!id) return 'Kas / Bank'
    const acc = accounts.find(a => a.id === id)
    return acc ? `(${acc.code}) ${acc.name}` : 'Kas / Bank'
  }

  const isVoid = p.document_status === 'void'
  const balance = isVoid ? 0 : getPurchaseBalance(p)
  const derived = derivePurchaseStatus(p, today)
  const badgeStyle = getStatusBadgeStyle(derived.tone)
  const activePayments = payments.filter(pay => pay.status !== 'void')
  const primaryDpp =
    taxSummary.taxLines.find(tl => tl.tax_type === 'sales_tax')?.taxable_amount ??
    taxSummary.taxLines[0]?.taxable_amount ??
    0

  const docTitle = mode === 'po' ? 'PURCHASE ORDER' : 'BILL PEMBELIAN'
  const docSubtitle = mode === 'po' ? 'Pesanan Pembelian ke Pemasok' : 'Faktur / Tagihan Pembelian'

  const itemRowsHtml =
    items.length > 0
      ? items
          .map((it, idx) => {
            const qty = Number(it.quantity || 0)
            const price = Number(it.price || 0)
            const lineDisc = Math.round(Number(it.discount || 0))
            const lineTotal = Math.max(0, Math.round(qty * price) - lineDisc)
            const itemTaxes = Array.isArray(it.tax_ids)
              ? it.tax_ids.map(id => taxById.get(id)).filter((v): v is string => Boolean(v))
              : []
            const tagsHtml = [
              it.is_physical === false
                ? `<span style="display:inline-block;font-size:9px;font-weight:600;padding:1px 5px;border-radius:3px;background:#fffbeb;color:#b45309;border:1px solid #fde68a;margin-right:4px;">Jasa</span>`
                : '',
              ...itemTaxes.map(
                lbl =>
                  `<span style="display:inline-block;font-size:9px;font-weight:600;padding:1px 5px;border-radius:3px;background:#eff6ff;color:#1d4ed8;border:1px solid #bfdbfe;margin-right:4px;">${esc(lbl)}</span>`
              )
            ]
              .filter(Boolean)
              .join('')

            return `<tr>
              <td style="padding:9px 10px;border-bottom:1px solid #e2e8f0;color:#64748b;text-align:center;vertical-align:top;width:34px;">${idx + 1}</td>
              <td style="padding:9px 10px;border-bottom:1px solid #e2e8f0;vertical-align:top;">
                <div style="font-weight:600;color:#0f172a;font-size:12px;">${esc(it.name || 'Item')}</div>
                ${tagsHtml ? `<div style="margin-top:4px;">${tagsHtml}</div>` : ''}
              </td>
              <td style="padding:9px 10px;border-bottom:1px solid #e2e8f0;text-align:right;font-variant-numeric:tabular-nums;vertical-align:top;width:64px;">${qty}</td>
              <td style="padding:9px 10px;border-bottom:1px solid #e2e8f0;text-align:right;font-variant-numeric:tabular-nums;vertical-align:top;width:110px;">${esc(formatIDR(price))}</td>
              <td style="padding:9px 10px;border-bottom:1px solid #e2e8f0;text-align:right;font-variant-numeric:tabular-nums;color:${lineDisc > 0 ? '#e11d48' : '#94a3b8'};vertical-align:top;width:96px;">${lineDisc > 0 ? `-${esc(formatIDR(lineDisc))}` : '—'}</td>
              <td style="padding:9px 10px;border-bottom:1px solid #e2e8f0;text-align:right;font-weight:700;color:#0f172a;font-variant-numeric:tabular-nums;vertical-align:top;width:120px;">${esc(formatIDR(lineTotal))}</td>
            </tr>`
          })
          .join('')
      : `<tr><td colspan="6" style="padding:16px;text-align:center;color:#94a3b8;border-bottom:1px solid #e2e8f0;">Tidak ada rincian item</td></tr>`

  const taxRowsHtml = taxSummary.hasTax
    ? taxSummary.taxLines
        .map(tl => {
          const isWht = tl.tax_type === 'withholding_tax'
          const labelSuffix = tl.tax_type === 'sales_tax' ? (tl.is_creditable ? ' · PKP' : ' · Non-PKP') : ' · Potong'
          const val = isWht
            ? `-${formatIDR(tl.tax_amount)}`
            : tl.is_inclusive
              ? `(Inkl.) ${formatIDR(tl.tax_amount)}`
              : `+${formatIDR(tl.tax_amount)}`
          return `<tr>
            <td style="padding:4px 0;color:${isWht ? '#b45309' : '#1d4ed8'};font-size:11.5px;">${esc(tl.name)} (${tl.rate}%)${esc(labelSuffix)}</td>
            <td style="padding:4px 0;text-align:right;font-weight:600;color:${isWht ? '#b45309' : '#1d4ed8'};font-size:11.5px;font-variant-numeric:tabular-nums;">${esc(val)}</td>
          </tr>`
        })
        .join('')
    : Number(p.tax_total || 0) !== 0
      ? `<tr>
          <td style="padding:4px 0;color:#475569;">Pajak</td>
          <td style="padding:4px 0;text-align:right;font-weight:600;font-variant-numeric:tabular-nums;">${esc(formatIDR(Number(p.tax_total)))}</td>
        </tr>`
      : ''

  const inlinePaymentsHtml =
    activePayments.length > 0
      ? activePayments
          .map(pay => {
            const writeOff = Number(pay.write_off_amount || 0)
            return `<tr>
              <td style="padding:4px 0;color:#047857;font-size:11.5px;vertical-align:top;">
                ✓ Dibayar ${esc(formatDisplayDate(pay.date, 'short', timezone))}
                <div style="font-size:10px;color:#64748b;">${esc(getAccountLabel(pay.payment_method_account_id))}</div>
              </td>
              <td style="padding:4px 0;text-align:right;color:#047857;font-weight:600;font-size:11.5px;font-variant-numeric:tabular-nums;vertical-align:top;">
                -${esc(formatIDR(pay.amount))}
                ${writeOff !== 0 ? `<div style="font-size:10px;color:#e11d48;">Penyesuaian ${esc(formatIDR(writeOff))}</div>` : ''}
              </td>
            </tr>`
          })
          .join('')
      : p.amount_paid > 0
        ? `<tr>
            <td style="padding:4px 0;color:#047857;font-size:11.5px;">✓ Dibayar</td>
            <td style="padding:4px 0;text-align:right;color:#047857;font-weight:600;font-size:11.5px;font-variant-numeric:tabular-nums;">-${esc(formatIDR(p.amount_paid))}</td>
          </tr>`
        : ''

  const paymentHistoryTableHtml =
    activePayments.length > 0
      ? `<div style="margin-top:26px;border:1px solid #e2e8f0;border-radius:6px;overflow:hidden;">
          <div style="background:#f8fafc;padding:8px 12px;border-bottom:1px solid #e2e8f0;font-size:11px;font-weight:700;color:#1e293b;text-transform:uppercase;letter-spacing:0.04em;">
            Riwayat Pembayaran (${activePayments.length})
          </div>
          <table style="width:100%;border-collapse:collapse;font-size:11.5px;">
            <thead>
              <tr style="background:#ffffff;border-bottom:1px solid #e2e8f0;color:#64748b;font-size:10.5px;">
                <th style="padding:7px 12px;text-align:left;">Tanggal</th>
                <th style="padding:7px 12px;text-align:left;">Kas / Bank</th>
                <th style="padding:7px 12px;text-align:left;">Catatan</th>
                <th style="padding:7px 12px;text-align:right;">Jumlah</th>
              </tr>
            </thead>
            <tbody>
              ${activePayments
                .map(
                  pay => `<tr style="border-bottom:1px solid #f1f5f9;">
                    <td style="padding:7px 12px;white-space:nowrap;">${esc(formatDisplayDate(pay.date, 'short', timezone))}</td>
                    <td style="padding:7px 12px;">${esc(getAccountLabel(pay.payment_method_account_id))}</td>
                    <td style="padding:7px 12px;color:#64748b;">${esc(pay.notes || '—')}</td>
                    <td style="padding:7px 12px;text-align:right;font-weight:700;font-variant-numeric:tabular-nums;">${esc(formatIDR(pay.amount))}</td>
                  </tr>`
                )
                .join('')}
            </tbody>
          </table>
        </div>`
      : ''

  const html = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <title>${esc(docTitle)} - ${esc(p.purchase_number)}</title>
  <style>
    @page { size: A4; margin: 14mm; }
    * { box-sizing: border-box; -webkit-print-color-adjust: exact !important; print-color-adjust: exact !important; }
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: #1e293b; font-size: 12px; margin: 0; background: #ffffff; }
  </style>
</head>
<body>
  <!-- Zoho Books Purchase Header -->
  <div style="display:flex;justify-content:space-between;align-items:flex-start;padding-bottom:16px;border-bottom:2px solid #0f172a;margin-bottom:20px;">
    <div>
      <div style="font-size:20px;font-weight:800;color:#0f172a;letter-spacing:-0.02em;">${esc(businessName)}</div>
      <div style="font-size:11px;color:#64748b;margin-top:2px;">${esc(docSubtitle)}</div>
    </div>
    <div style="text-align:right;">
      <div style="font-size:22px;font-weight:900;letter-spacing:0.04em;color:#0f172a;">${esc(docTitle)}</div>
      <div style="font-family:monospace;font-size:13px;font-weight:700;color:#475569;margin-top:2px;"># ${esc(p.purchase_number)}</div>
      <div style="margin-top:6px;">
        <span style="display:inline-block;font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:0.04em;padding:3px 8px;border-radius:4px;background:${badgeStyle.bg};color:${badgeStyle.color};border:1px solid ${badgeStyle.border};">
          ${esc(derived.label)}
        </span>
      </div>
    </div>
  </div>

  <!-- Vendor & Document Metadata -->
  <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:24px;margin-bottom:22px;">
    <div style="max-width:52%;">
      <div style="font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;color:#64748b;margin-bottom:4px;">PEMASOK (VENDOR)</div>
      <div style="font-size:14px;font-weight:700;color:#0f172a;">${esc(p.suppliers?.name || 'Tanpa Pemasok')}</div>
      ${p.suppliers?.phone ? `<div style="font-size:11.5px;color:#475569;margin-top:2px;">Telp: ${esc(p.suppliers.phone)}</div>` : ''}
      ${p.suppliers?.email ? `<div style="font-size:11.5px;color:#475569;">Email: ${esc(p.suppliers.email)}</div>` : ''}
      ${p.suppliers?.address ? `<div style="font-size:11px;color:#64748b;margin-top:3px;line-height:1.4;">${esc(p.suppliers.address)}</div>` : ''}
      ${p.supplier_reference ? `<div style="font-size:11.5px;color:#334155;margin-top:5px;">Ref. Pemasok: <strong>${esc(p.supplier_reference)}</strong></div>` : ''}
    </div>

    <table style="border-collapse:collapse;font-size:11.5px;min-width:240px;">
      <tr>
        <td style="padding:3px 12px 3px 0;color:#64748b;text-align:right;">Tanggal:</td>
        <td style="padding:3px 0;font-weight:600;color:#0f172a;text-align:right;">${esc(formatDisplayDate(p.date, 'medium', timezone))}</td>
      </tr>
      <tr>
        <td style="padding:3px 12px 3px 0;color:#64748b;text-align:right;">Jatuh Tempo:</td>
        <td style="padding:3px 0;font-weight:600;color:#0f172a;text-align:right;">${p.due_date ? esc(formatDisplayDate(p.due_date, 'medium', timezone)) : '—'}</td>
      </tr>
      ${p.payment_terms ? `<tr>
        <td style="padding:3px 12px 3px 0;color:#64748b;text-align:right;">Termin:</td>
        <td style="padding:3px 0;font-weight:600;color:#0f172a;text-align:right;">${esc(p.payment_terms)}</td>
      </tr>` : ''}
      <tr>
        <td style="padding:3px 12px 3px 0;color:#64748b;text-align:right;">Penerimaan:</td>
        <td style="padding:3px 0;font-weight:600;color:#0f172a;text-align:right;">${esc(getReceiptLabel(p.receipt_status))}</td>
      </tr>
      <tr>
        <td style="padding:3px 12px 3px 0;color:#64748b;text-align:right;">Pembayaran:</td>
        <td style="padding:3px 0;font-weight:600;color:${p.payment_status === 'paid' ? '#047857' : '#b91c1c'};text-align:right;">${esc(getPaymentLabel(p.payment_status))}</td>
      </tr>
    </table>
  </div>

  <!-- Items Table -->
  <table style="width:100%;border-collapse:collapse;margin-bottom:20px;">
    <thead>
      <tr style="background:#1e293b;color:#ffffff;font-size:10px;text-transform:uppercase;letter-spacing:0.05em;">
        <th style="padding:9px 10px;text-align:center;">#</th>
        <th style="padding:9px 10px;text-align:left;">Barang / Jasa</th>
        <th style="padding:9px 10px;text-align:right;">Qty</th>
        <th style="padding:9px 10px;text-align:right;">Harga</th>
        <th style="padding:9px 10px;text-align:right;">Diskon</th>
        <th style="padding:9px 10px;text-align:right;">Jumlah</th>
      </tr>
    </thead>
    <tbody>${itemRowsHtml}</tbody>
  </table>

  <!-- Notes & Financial Summary -->
  <div style="display:flex;justify-content:space-between;align-items:flex-start;gap:24px;">
    <div style="flex:1;max-width:48%;font-size:11.5px;color:#475569;">
      ${p.notes ? `<div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;padding:10px 12px;">
        <div style="font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:0.05em;color:#64748b;margin-bottom:4px;">Catatan</div>
        <div style="white-space:pre-line;line-height:1.45;">${esc(p.notes)}</div>
      </div>` : ''}
    </div>

    <table style="width:290px;border-collapse:collapse;font-size:12px;">
      <tr>
        <td style="padding:4px 0;color:#64748b;">Subtotal</td>
        <td style="padding:4px 0;text-align:right;font-weight:600;font-variant-numeric:tabular-nums;">${esc(formatIDR(p.subtotal))}</td>
      </tr>
      ${p.discount_amount > 0 ? `<tr>
        <td style="padding:4px 0;color:#e11d48;">Diskon</td>
        <td style="padding:4px 0;text-align:right;color:#e11d48;font-weight:600;font-variant-numeric:tabular-nums;">-${esc(formatIDR(p.discount_amount))}</td>
      </tr>` : ''}
      ${p.other_fees > 0 ? `<tr>
        <td style="padding:4px 0;color:#475569;">Biaya Tambahan</td>
        <td style="padding:4px 0;text-align:right;font-weight:600;font-variant-numeric:tabular-nums;">+${esc(formatIDR(p.other_fees))}</td>
      </tr>` : ''}
      ${taxSummary.hasTax && primaryDpp > 0 ? `<tr style="border-top:1px solid #f1f5f9;">
        <td style="padding:5px 0 4px;color:#64748b;font-size:11.5px;">DPP (Dasar Pengenaan Pajak)</td>
        <td style="padding:5px 0 4px;text-align:right;font-weight:600;font-size:11.5px;font-variant-numeric:tabular-nums;">${esc(formatIDR(primaryDpp))}</td>
      </tr>` : ''}
      ${taxRowsHtml}
      <tr style="border-top:2px solid #0f172a;font-size:14px;font-weight:800;color:#0f172a;">
        <td style="padding:8px 0;">Total</td>
        <td style="padding:8px 0;text-align:right;font-variant-numeric:tabular-nums;">${esc(formatIDR(p.grand_total))}</td>
      </tr>
      ${inlinePaymentsHtml}
      <tr>
        <td colspan="2" style="padding-top:6px;">
          <div style="display:flex;justify-content:space-between;align-items:center;padding:8px 10px;border-radius:6px;background:${balance > 0 ? '#fef2f2' : '#ecfdf5'};border:1px solid ${balance > 0 ? '#fecaca' : '#a7f3d0'};color:${balance > 0 ? '#b91c1c' : '#047857'};font-size:13px;font-weight:800;">
            <span>Sisa Tagihan</span>
            <span style="font-variant-numeric:tabular-nums;">${esc(formatIDR(balance))}</span>
          </div>
        </td>
      </tr>
    </table>
  </div>

  ${paymentHistoryTableHtml}

  <div style="margin-top:32px;padding-top:12px;border-top:1px dashed #cbd5e1;display:flex;justify-content:space-between;font-size:10px;color:#94a3b8;">
    <span>Dicetak oleh ${esc(businessName)}</span>
    <span>Dokumen sah sistem ShapeUp CRM</span>
  </div>
</body>
</html>`

  printHtmlViaIframe(html)
}

