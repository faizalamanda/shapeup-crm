---
name: purchase-lifecycle
description: Arsitektur Pembelian Gaya Zoho (3-Dimension Lifecycle), Penerimaan Barang Parsial/Penuh, Pembayaran ACID (pay_purchase_v1), Void Append-Only (void_purchase_v1), dan Form Halaman Penuh. Wajib dibaca sebelum memodifikasi modul pembelian.
---

# Purchase Lifecycle & Zoho-Style Architecture

## 1. Model 3-Dimensi Status Pembelian
Tabel `public.purchases` memisahkan status menjadi 3 kolom independen:
1. `document_status` (`'draft' | 'ordered' | 'void'`): Diubah oleh aksi pengguna.
   - `draft` **TIDAK** memposting jurnal atau `stock_moves`.
   - `ordered` (*Simpan & Pesan*) memposting jurnal `Dr 102100 Persediaan Dalam Perjalanan / Cr 201000 Hutang Usaha` dan `stock_moves(bucket = 'in_transit', type = 'receipt')` sehingga tagihan langsung muncul di Buku Besar & *Movement History* tanpa menambah stok siap jual (`bucket = 'main'`).
   - `void` menandakan dokumen dibatalkan (append-only, tanpa `DELETE`).
2. `receipt_status` (`'none' | 'partial' | 'full'`): Dihitung sistem dari perbandingan `purchase_items.qty_received` vs `quantity`. Saat *Terima Barang*, jurnal mereklasifikasi `Dr 102000 Persediaan Barang / Cr 102100 Persediaan Dalam Perjalanan` dan memindahkan `stock_moves` secara *append-only* dari `bucket = 'in_transit'` (`type = 'transfer'`) ke `bucket = 'main'` (`type = 'receipt'`).
3. `payment_status` (`'unpaid' | 'partial' | 'paid'`): Dihitung sistem dari `amount_paid` vs `grand_total`.

**Single Source of Truth (`v_purchase_ledger_balances`):**
- Sisa Tagihan per pembelian, kartu `Total Hutang`, dan laporan `AP Aging` wajib membaca `gl_payable_balance` dari PostgreSQL View `v_purchase_ledger_balances` (`security_invoker = true`), yang menghitung `SUM(credit - debit)` akun `201000` langsung dari `journal_lines`.

**Status turunan di UI (`derivePurchaseStatus`):**
- `Selesai` = `receipt_status === 'full'` AND `payment_status === 'paid'`.
- `Jatuh Tempo` = dihitung dinamis dari `due_date < today` (berdasarkan `activeBusiness.timezone`) saat belum lunas.
- Data lama otomatis dimigrasi menjadi `document_status = 'ordered'`, `receipt_status = 'full'`.

## 2. Semi-Modular ACID RPCs (Zero Tolerance)
Semua mutasi pembelian dieksekusi dalam 1 blok transaksi PostgreSQL (`20261211100500_purchase_lifecycle_rpcs.sql`):
- `save_purchase_draft_v1`: Simpan/edit `draft` atau `ordered` tanpa jurnal/stok.
- `receive_purchase_goods_v1`: Penerimaan barang sebagian/penuh (`purchase_receipts` + `purchase_receipt_items`), jurnal Dr Persediaan/Beban / Cr Hutang Usaha, update WAC, dan `stock_moves` (`bucket = 'main'`).
- `create_purchase_transaction_v1`: Alur instan *Simpan & Terima Barang* sekaligus (`ordered` + `full`).
- `pay_purchase_v1`: Pencatatan pembayaran/DP (`is_advance = true` jika `receipt_status = 'none'`). **DILARANG** rollback manual `transactions.delete()` di API Route.
- `void_purchase_v1`: Hapus fisik **hanya** untuk `draft`; untuk `ordered`, wajib posting jurnal pembalik (gunakan variabel terpisah `v_main_rev_tx_id`, `v_rec_rev_tx_id`, `v_pay_rev_tx_id` agar `purchases.reversal_transaction_id` tidak tertimpa) + `stock_moves` kompensasi negatif (`main` & sisa `in_transit`, append-only).
- **Aturan Edit (`PUT /api/purchases`):** Hanya `draft` atau `ordered` yang **belum memiliki pembayaran (`payment_status === 'unpaid' && amount_paid === 0`)** yang boleh diedit. Pembelian yang sudah memiliki DP/cicilan atau berstatus `void` wajib dikunci dari edit.

## 3. Aturan Query Lintas Modul
Setiap modul lain (AP Aging di `app/api/accounting/reports/route.ts`, Kontak Pemasok di `app/api/contacts/[id]/route.ts`, Laporan Produk) **WAJIB** mengecualikan `draft` dan `void` (`.eq('document_status', 'ordered')` atau `.neq('document_status', 'void')`).

## 4. Standar UI Pembelian
- **Daftar (`app/purchases/page.tsx`):** `PageLayout width="full"`, 4 kartu ringkasan, *View dropdown*, indikator `○ ◐ ●` untuk `Diterima` & `Dibayar`, *server-side sorting*, dan **Split View** di desktop.
- **Form (`app/purchases/new` & `[id]/edit`):** Halaman penuh (`PurchaseForm.tsx`) dengan *Success Modal* ("Buat Lagi" / "Selesai") dan aksi **Duplikat** via `localStorage` (`duplicatePurchaseData`).
- **Modal (`RecordPaymentModal`, `ReceiveGoodsModal`):** Wajib menggunakan `useModalBackHandler` dan *one-time transition guard* `prevIsOpenRef`.

