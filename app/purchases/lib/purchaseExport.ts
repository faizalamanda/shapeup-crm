import * as XLSX from 'xlsx'
import { shareOrDownloadWorkbook, type ExportFileFormat } from '@/lib/fileExporter'
import { formatDisplayDate } from '@/lib/timeUtils'
import {
  derivePurchaseStatus,
  getPurchaseBalance,
  getPurchaseReturnStatus,
  Purchase,
  PURCHASE_VIEWS,
  PurchaseView
} from './purchaseTypes'

export interface ExportPurchasesOptions {
  purchases: Purchase[]
  view: PurchaseView
  today: string
  timezone: string
  format: ExportFileFormat
}

function receiptStatusLabel(status?: string): string {
  if (status === 'full') return 'Diterima Penuh'
  if (status === 'partial') return 'Diterima Sebagian'
  return 'Belum Diterima'
}

function paymentStatusLabel(status?: string): string {
  if (status === 'paid') return 'Lunas'
  if (status === 'partial') return 'Sebagian'
  return 'Belum Dibayar'
}

/**
 * Exports a filtered list of purchases to Excel (.xlsx with summary + line items sheets) or CSV.
 */
export async function exportPurchasesToFile({
  purchases,
  view,
  today,
  timezone,
  format
}: ExportPurchasesOptions): Promise<void> {
  const summaryRows = purchases.map(p => {
    const derived = derivePurchaseStatus(p, today)
    const retStatus = getPurchaseReturnStatus(p)
    const balance = p.document_status === 'void' ? 0 : getPurchaseBalance(p)
    return {
      'No. Pembelian': p.purchase_number,
      'Tanggal': formatDisplayDate(p.date, 'short', timezone),
      'Jatuh Tempo': p.due_date ? formatDisplayDate(p.due_date, 'short', timezone) : '-',
      'Pemasok': p.suppliers?.name || 'Tanpa Pemasok',
      'Ref. Pemasok': p.supplier_reference || '-',
      'Status': retStatus.level !== 'none' ? `${derived.label} (${retStatus.label})` : derived.label,
      'Penerimaan': receiptStatusLabel(p.receipt_status),
      'Pembayaran': paymentStatusLabel(p.payment_status),
      'Subtotal (Rp)': Math.round(Number(p.subtotal || 0)),
      'Diskon (Rp)': Math.round(Number(p.discount_amount || 0)),
      'Biaya Lainnya (Rp)': Math.round(Number(p.other_fees || 0)),
      'Pajak (Rp)': Math.round(Number(p.tax_total || 0)),
      'Total (Rp)': Math.round(Number(p.grand_total || 0)),
      'Dibayar (Rp)': Math.round(Number(p.amount_paid || 0)),
      'Retur (Rp)': Math.round(retStatus.returnedTotal),
      'Sisa Tagihan (Rp)': Math.round(balance),
      'Catatan': p.notes || ''
    }
  })

  const wb = XLSX.utils.book_new()
  const wsSummary = XLSX.utils.json_to_sheet(summaryRows)
  XLSX.utils.book_append_sheet(wb, wsSummary, 'Daftar Pembelian')

  if (format === 'xlsx') {
    const itemRows: Record<string, string | number>[] = []
    for (const p of purchases) {
      const items = Array.isArray(p.items_json) ? p.items_json : []
      for (const it of items) {
        const qty = Number(it.quantity || 0)
        const price = Number(it.price || 0)
        const disc = Math.round(Number(it.discount || 0))
        const total = Math.max(0, Math.round(qty * price) - disc)
        itemRows.push({
          'No. Pembelian': p.purchase_number,
          'Tanggal': formatDisplayDate(p.date, 'short', timezone),
          'Pemasok': p.suppliers?.name || 'Tanpa Pemasok',
          'Nama Barang / Jasa': it.name || 'Item',
          'Tipe': it.is_physical === false ? 'Jasa' : 'Produk',
          'Qty': qty,
          'Harga Satuan (Rp)': Math.round(price),
          'Diskon Baris (Rp)': disc,
          'Jumlah (Rp)': total
        })
      }
    }
    if (itemRows.length > 0) {
      const wsItems = XLSX.utils.json_to_sheet(itemRows)
      XLSX.utils.book_append_sheet(wb, wsItems, 'Rincian Item')
    }
  }

  const viewMeta = PURCHASE_VIEWS.find(v => v.key === view)
  const slug = (viewMeta?.label || 'Semua').toLowerCase().replace(/[^a-z0-9]+/g, '_')
  const fileName = `Pembelian_${slug}_${today}.${format}`

  await shareOrDownloadWorkbook(wb, fileName, {
    bookType: format,
    autoWidth: true,
    title: `Daftar Pembelian (${viewMeta?.label || 'Semua'})`
  })
}

