---
name: purchase-lifecycle
description: Arsitektur Pembelian Gaya Zoho (3-Dimension Lifecycle), Penerimaan Barang Parsial/Penuh, Pembayaran ACID (pay_purchase_v1), Void Append-Only (void_purchase_v1), dan Form Halaman Penuh. Wajib dibaca sebelum memodifikasi modul pembelian.
---

# Purchase Lifecycle & Zoho-Style Architecture

## 1. Model 3-Dimensi Status Pembelian
Tabel `public.purchases` memisahkan status menjadi 3 kolom independen:
1. `document_status` (`'draft' | 'ordered' | 'void'`): Diubah oleh aksi pengguna.
   - `draft` **TIDAK** memposting jurnal atau `stock_moves`.
   - `ordered` (*Simpan & Pesan*) memposting jurnal `Dr 102200 Persediaan Dalam Perjalanan / Cr 201000 Hutang Usaha` (+ `105100` jika pajak PKP) agar tagihan langsung muncul di Buku Besar, **tanpa** membuat `stock_moves` (mutasi stok fisik hanya dicatat di `bucket = 'main'` saat Terima Barang).
   - `void` menandakan dokumen dibatalkan (append-only, tanpa `DELETE`).
2. `receipt_status` (`'none' | 'partial' | 'full'`): Dihitung sistem dari perbandingan `purchase_items.qty_received` vs `quantity`. Saat *Terima Barang*, jurnal mereklasifikasi `Dr 102000 Persediaan Barang / Cr 102200 Persediaan Dalam Perjalanan` dan mencatat `stock_moves` langsung ke `bucket = 'main'` (`type = 'receipt'`).
3. `payment_status` (`'unpaid' | 'partial' | 'paid'`): Dihitung sistem dari `amount_paid` vs `grand_total`.

**Single Source of Truth (`v_purchase_ledger_balances`):**
- Sisa Tagihan per pembelian, kartu `Total Hutang`, dan laporan `AP Aging` wajib membaca `gl_payable_balance` dari PostgreSQL View `v_purchase_ledger_balances` (`security_invoker = true`), yang menghitung `SUM(credit - debit)` akun `201000` langsung dari `journal_lines`.

**Status turunan di UI (`derivePurchaseStatus`):**
- `Selesai` = `receipt_status === 'full'` AND `payment_status === 'paid'`.
- `Jatuh Tempo` = dihitung dinamis dari `due_date < today` (berdasarkan `activeBusiness.timezone`) saat belum lunas.
- Data lama otomatis dimigrasi menjadi `document_status = 'ordered'`, `receipt_status = 'full'`.

## 2. Semi-Modular ACID RPCs (Zero Tolerance)
Semua mutasi pembelian dieksekusi dalam 1 blok transaksi PostgreSQL (`20261211100500_purchase_lifecycle_rpcs.sql`):
- `save_purchase_draft_v1`: Simpan/edit `draft` (0 jurnal/stok) atau `ordered` (memposting `Dr 102200 / Cr 201000` tanpa `stock_moves`).
- `receive_purchase_goods_v1`: Penerimaan barang sebagian/penuh (`purchase_receipts` + `purchase_receipt_items`), jurnal Dr Persediaan/Beban / Cr Hutang Usaha, `stock_moves` (`bucket = 'main'`), dan Global Costing Engine `fn_costing_record_in()` (`AVERAGE`/`FIFO`/`LIFO` + auto-jurnal `shortage_variance`, diperbarui di `20261231110000`).
- `create_purchase_transaction_v1`: Alur instan *Simpan & Terima Barang* sekaligus (`ordered` + `full`), memanggil `fn_costing_record_in()` dengan agregasi `(product_id, variant_id)`.
- `pay_purchase_v1`: Pencatatan pembayaran/DP (`is_advance = true` jika `receipt_status = 'none'`). **DILARANG** rollback manual `transactions.delete()` di API Route.
- `void_purchase_v1`: Hapus fisik **hanya** untuk `draft`; untuk `ordered`, wajib posting jurnal pembalik (gunakan variabel terpisah `v_main_rev_tx_id`, `v_rec_rev_tx_id`, `v_pay_rev_tx_id` agar `purchases.reversal_transaction_id` tidak tertimpa) + `stock_moves` kompensasi negatif di `bucket = 'main'` + `fn_costing_record_out(..., p_preferred_source_id => p_purchase_id)` (diperbarui di `20261231110000`).
- **Aturan Edit (`PUT /api/purchases`, Audit-Safe Immutability):**
  - `draft`: bebas edit seluruh field (0 jurnal/stok) dan bisa transisi `draft → ordered`.
  - `ordered` (sudah berjurnal): **hanya metadata non-finansial** (`due_date`, `payment_terms`, `supplier_reference`, `notes`, `attachment_url`) yang boleh diubah tanpa menyentuh jurnal/stok/WAC; koreksi barang, qty, harga, pemasok, atau pajak **wajib lewat Void + Duplikat**.
  - `void`: terkunci penuh dari edit.

## 3. Aturan Query Lintas Modul
Setiap modul lain (AP Aging di `app/api/accounting/reports/route.ts`, Kontak Pemasok di `app/api/contacts/[id]/route.ts`, Laporan Produk) **WAJIB** mengecualikan `draft` dan `void` (`.eq('document_status', 'ordered')` atau `.neq('document_status', 'void')`).

## 4. Standar UI Pembelian
- **Daftar (`app/purchases/page.tsx`):** `PageLayout width="full"`, 4 kartu ringkasan, *View dropdown*, indikator `○ ◐ ●` untuk `Diterima` & `Dibayar`, *server-side sorting*, **Split View** di desktop (`>= 1024px`, `sticky top-[68px] z-20` agar toolbar aksi tidak tertutup topbar `52px`), dan `PurchaseDetailPane` di dalam `FullScreenModal` untuk mobile/tablet (`< 1024px`) agar tidak langsung melompat ke modal jurnal.
- **Detail Dokumen (`PurchaseDetailPane`):** Tabel item menampilkan `Barang` (plus badge `Jasa` & label pajak item dari `tax_ids`), `Qty`, `Harga`, `Diskon`, dan `Jumlah` bersih (`qty * price - discount`); ringkasan bawah menampilkan `Subtotal`, `Diskon`, `Biaya Tambahan`, `DPP`, rincian per pajak via `extractPurchaseTaxSummary()`, serta daftar pembayaran `purchase_payments` bergaya Odoo (baris inline di bawah `Total`) dan Zoho (kartu tabel **Daftar Pembayaran**).
- **Form (`app/purchases/new` & `[id]/edit`):** Halaman penuh (`PurchaseForm.tsx`) dengan *Success Modal* ("Buat Lagi" / "Selesai") dan aksi **Duplikat** via `localStorage` (`duplicatePurchaseData`).
- **Modal (`RecordPaymentModal`, `ReceiveGoodsModal`):** Wajib menggunakan `useModalBackHandler`, *one-time transition guard* `prevIsOpenRef`, dan `z-[1100]` agar selalu tampil di atas `FullScreenModal` (`z-[1000]`) saat dipicu dari detail pembelian mobile/tablet.


## 5. Daftar COA Standar (Wajib Dirujuk Sebelum Menambah Akun Baru)
Agar tidak terjadi bentrok kode akun (seperti `102100` milik RMA vs `102200` milik Pembelian), berikut daftar lengkap COA default (`seed_default_coa_for_business` + `lib/coa.ts`):
- **ASSET (`100000–199999`):** `101000` Kas POS (Tunai), `101100` Rekening Bank Utama, `101200` Bank / QRIS POS, `101300` Kas Kecil / Petty Cash, `102000` Persediaan Barang Dagangan, `102100` Persediaan Karantina & Retur (RMA), `102200` Persediaan Dalam Perjalanan (Pembelian `ordered`), `103000` Piutang Usaha, `105000` Beban Dibayar di Muka, `105100` Pajak Dibayar di Muka (PPN Masukan / PPh 23), `105200` Kredit / Uang Muka Pemasok, `120000` Peralatan & Inventaris Kantor, `129000` Akumulasi Penyusutan Aset Tetap.
- **LIABILITY (`200000–299999`):** `201000` Hutang Usaha, `201100` Hutang Gaji & Upah, `201200` Hutang Pajak (PPN/PPh), `202000` Pendapatan Diterima di Muka, `210000` Hutang Bank / Pinjaman Usaha.
- **EQUITY (`300000–399999`):** `301000` Modal Pemilik, `302000` Prive / Penarikan Pemilik, `303000` Laba Ditahan.
- **REVENUE (`400000–499999`):** `401000` Pendapatan Penjualan POS, `401100` Potongan & Retur Penjualan, `402000` Pendapatan Ongkir, `403000` Pendapatan Lain-lain & Biaya Admin.
- **EXPENSE (`500000–599999`):** `501000` Harga Pokok Penjualan (HPP), `502000` Penyesuaian Persediaan, `502100` Beban Kerusakan & Penyusutan Retur, `503000` Beban Operasional, `503100`–`503900` Beban Operasional Terperinci, `504000` Beban Bunga & Administrasi Bank, `505000` Beban Penyusutan Aset Tetap, `506000` Beban Pajak Penghasilan (PPh).

## 6. Update Terbaru (11 Des 2026)
- **Isolasi Pajak & Reklasifikasi `102200 → 102000`:** `preparePurchaseReceiptLedgerData()` membaca saldo debit aktual `102200` dari `journal_lines` transaksi pesanan (dikurangi penerimaan sebelumnya), sehingga `105100` PKP tidak pernah bocor ke Persediaan/WAC dan `102200` lunas tepat Rp 0 saat penerimaan final.
- **Pajak & Diskon Per Baris Produk (`PurchaseForm.tsx` & `lib/purchaseLedger.ts`):**
  - Kolom **Diskon (Rp)** dan pemilih **Pajak** multi-pilih langsung di setiap baris produk (`items_json[].discount`, `items_json[].tax_ids`) — tanpa tombol `+ Pajak` atau panel pengaturan pajak di Ringkasan Tagihan.
  - Ringkasan Tagihan hanya menampilkan `+ Diskon`, `+ Biaya Lainnya`, baris **DPP (Dasar Pengenaan Pajak)** otomatis saat ada pajak, dan rincian baris pajak per jenis pajak.
  - Status PKP (`businesses.is_pkp`, default `false` Non-PKP) dan `businesses.default_tax_inclusive` dipusatkan di `/settings/taxes`; `lib/purchaseLedger.ts` membaca `businesses.is_pkp` bila `tax_creditable` tidak dikirim eksplisit.
  - **UX Tablet/HP & Keyboard (`PurchaseForm.tsx` & `ProductSelectCombobox.tsx`):** Kartu baris produk *Jurnal-style* pada `< lg` (`lg:hidden`), tabel desktop `>= lg` (`min-w-[260px]` untuk Produk), nama produk *auto-expanding* `<textarea rows={1}>`, dropdown portal `min 300px`, navigasi keyboard `↑/↓/Enter/Esc`, auto-tutup dropdown pajak saat pilih/klik luar + tombol `✕` cepat, serta input angka berformat ribuan sesuai negara/zona bisnis (`FormattedNumberInput`).
- **Hardening RPC:** Seluruh fungsi `SECURITY DEFINER` di `20261211133000` wajib menyertakan `SET search_path = public`.
- **Cache SWR 0ms & View-Aware Upsert (`app/purchases/lib/purchaseCache.ts`):** Daftar & lookup menggunakan L1 RAM + L2 `sessionStorage` + `includeSummary=1`. `upsertPurchaseInCache()` memvalidasi kecocokan `view` sebelum menyisipkan/memperbarui baris cache, dan mutasi di list menggunakan `silentRefresh` (tanpa spinner).
- **Fallback Data Lama:** Data lama tanpa `document_status`/`receipt_status` diperlakukan sebagai `ordered` + `full`; `PUT /api/purchases` memakai `document_status !== 'draft'` agar data lama otomatis masuk jalur *metadata-only edit*.
- **Detail Pembelian Responsif & Daftar Pembayaran (12 Des 2026):**
  - Klik baris pada mobile/tablet (`< 1024px`) membuka `PurchaseDetailPane` dalam `FullScreenModal` (bukan langsung `PurchaseDetailModal`), menjaga konsistensi toolbar aksi dan navigasi Back LIFO; `PurchaseDetailModal` diakses lewat tombol `Jurnal & Riwayat`.
  - Split View desktop memakai `sticky top-[68px] z-20` agar header tombol aksi tetap berada di bawah topbar global (`52px`) saat scroll.
  - `PurchaseDetailPane` menampilkan kolom `Diskon` & pajak item, `DPP` + rincian pajak per baris (`extractPurchaseTaxSummary`), serta riwayat pembayaran `purchase_payments` (inline Odoo-style + kartu tabel Zoho-style). Lihat `.agents/knowledge/purchase-lifecycle-and-split-view.md`.
- **0ms Edit Hydration & Combobox Zoho/Xero (13 Des 2026):**
  - Mode Edit (`PurchaseForm.tsx`) memakai *0ms Instant Hydration + SWR* via `findCachedPurchaseById()` & `getCachedPurchaseProducts()` di `purchaseCache.ts` (dengan fallback `su_pos_cat_v2_*`) serta endpoint `GET /api/purchases?id=...&slim=1&business_id=...` yang melewati view buku besar & relasi anak berat (lihat skill `zero-latency-ux`).
  - `ProductSelectCombobox.tsx` dan `SupplierSelectCombobox.tsx` memakai `hooks/useComboboxNavigation.ts` (navigasi panah `↑/↓/Enter/Esc`, portal, DOM windowing 50 item, capture-phase outside click, dan tipografi Zoho/Xero tanpa emoji).
- **Akurasi Kalkulator Diskon Faktur, Retur & Penerimaan Parsial (24 Des 2026):**
  - `calculatePurchaseTaxes()` (`lib/taxEngine.ts`) wajib mendistribusikan diskon tingkat faktur (*invoice-level discount*) secara pro-rata menggunakan **Largest Remainder (Hamilton) Method** berbasis `BigInt` (`BigInt(0)` — kompatibel `ES2017`) hanya pada baris bernilai positif (`rawLine > 0`). **Dilarang** membuang sisa pembulatan ke indeks terakhir (`items.length - 1`), karena baris kosong otomatis di `PurchaseForm.tsx` atau item bonus `Rp 0` akan membuat sisa diskon ter-clamp ke 0 dan menimbulkan selisih `Total Akhir` (mis. +Rp 2).
  - Diskon faktur wajib dibatasi `discount_amount <= subtotal` baik di UI (`PurchaseForm.tsx`, termasuk sinkronisasi `draft` pada `FormattedNumberInput` saat clamp `max`) maupun backend (`lib/purchaseLedger.ts`).
  - Valuasi retur (`lib/purchaseReturnLedger.ts` & `ReturnGoodsModal.tsx`) dan pro-rata penerimaan barang parsial + WAC (`preparePurchaseReceiptLedgerData()` di `lib/purchaseLedger.ts`) wajib memakai `resolvePurchaseItemNetUnitPrice()` (`lib/taxEngine.ts`) agar harga satuan bersih memperhitungkan diskon per baris (`items_json[].discount` via `sort_order`).

## 7. Retur Pembelian & Kredit Pemasok (12 Des 2026)
- **Migrasi & Skema (`20261212100000_purchase_returns_and_supplier_credits.sql`):**
  - Tabel `purchase_returns`, `purchase_return_items`, `supplier_credits` (PK `(business_id, contact_id)`), dan `supplier_credit_ledger` dengan RLS union owner/staff.
  - Kolom `purchase_items.qty_returned`, `purchases.returned_payable_amount`, `purchases.returned_total_amount`, `purchase_payments.is_supplier_credit`.
  - `v_purchase_ledger_balances` mencakup transaksi retur (`transaction_id` & `reversal_transaction_id`), `get_ap_ar_summary` memperhitungkan `returned_payable_amount`, dan `void_purchase_v1` memblokir void bila masih ada retur aktif.
- **Modul Terpusat & ACID RPC:**
  - `preparePurchaseReturnLedgerData()` di `lib/purchaseReturnLedger.ts` menghitung DPP proporsional, Nota Retur PPN (`105100`, opsional via toggle `include_tax`), selisih WAC (`502000`), dan alokasi penyelesaian (`reduce_payable` / `cash_refund` / `supplier_credit` ke `105200`).
  - Mutasi stok langsung keluar dari gudang utama via `stock_moves` (`type = 'delivery'`, `qty > 0`, `bucket = 'main'`, `source_type = 'purchase_return'`).
  - Penebusan kredit pemasok via `redeem_supplier_credit_v1` (`Dr 201000 / Cr 105200` dengan `FOR UPDATE` row lock) dari `RecordPaymentModal` → `POST /api/purchases/[id]/pay`.
  - Void retur bersifat append-only via `void_purchase_return_v1` (`POST /api/purchase-returns/[id]/void`).

## 8. B2B Product Alias & Merge Produk ke Alias (14–15 Des 2026)
- **Referensi Lengkap:** [.agents/knowledge/b2b-product-alias-and-merge.md](file:///home/faiz-jazuli/shapeup-crm/.agents/knowledge/b2b-product-alias-and-merge.md)
- **Gelombang 1 (Selesai — Menunggu Apply Migrasi DB `20261214154500`):**
  - Tabel `public.product_aliases`, `products.archived_at`, dan ACID RPC `merge_product_to_alias_v1`.
  - Helper terpusat `lib/productAliasHelper.ts` (`0ms` L1/L2 cache + `buildPurchaseComboboxItems()`), API `/api/products/aliases` & `/api/products/merge-alias`, Tab **Alias Pembelian** di `ProductModal.tsx`, serta integrasi di `PurchaseForm.tsx` & `ProductSelectCombobox.tsx`.
- **Pengingat Wajib Sesi Berikutnya (Gelombang 2 — Fitur Produk B2B):**
  - Saat user kembali membahas modul Produk atau Pembelian B2B, ingatkan untuk melanjutkan **Gelombang 2**: (1) konversi satuan beli `conversion_factor` di `PurchaseForm` & `receive_purchase_goods_v1`, (2) *auto-update* `last_unit_price` per vendor saat simpan PO, (3) dukungan merge produk yang memiliki varian (`product_variants`), serta (4) opsi alias sisi pelanggan B2B.

## 9. Pembayaran Pembelian Multi-Faktur, Partial Void & Non-Modal UX (30 Des 2026)
- **Referensi Lengkap:** [.agents/knowledge/purchase-payments-batch-and-void.md](../../knowledge/purchase-payments-batch-and-void.md)
- **Penempatan & Isolasi RBAC (`Produk` vs `Pengeluaran`):**
  - Submenu **Pembayaran Pembelian** (`/purchases/payments`) ditempatkan di bawah grup **Produk** (`app/layout.tsx`) dan **khusus** mengelola `purchase_payments` (tidak mencampur `expense_payments` agar staf `manage_purchases` tidak melihat biaya operasional di `/expenses`).
  - Akses rute mengikuti `canAccessPath('/purchases/payments', ...)` (`manage_purchases`, `manage_bills`, `view_financials_no_salary`, Owner/Admin), sedangkan aksi **Void Pembayaran** dibatasi via [`canVoidPurchasePayment()`](../../../lib/permissions.ts) khusus **Owner / Admin / `manage_bills` / `view_financials_no_salary`** (ditegakkan di frontend & server API).
- **Arsitektur Header–Detail + 1-1 Ledger per Faktur (`20261230100000_purchase_payment_batches_and_void_rpc.sql`):**
  - Tabel `public.purchase_payment_batches` (1 bukti transfer `PAY-YYYYMM-XXXX` + unique partial index `idempotency_key` + RLS union) mengelompokkan $N$ baris `purchase_payments` (`batch_id`, `payment_number`, `reference_number` nullable — **0 backfill/update data lama**).
  - Setiap alokasi faktur **wajib tetap memiliki 1 `transactions` sendiri** (1-1 per `purchase_id`) agar `v_purchase_ledger_balances`, `void_purchase_v1`, dan **Partial Void (1 faktur saja)** berjalan 100% presisi tanpa merusak faktur lain dalam batch yang sama.
- **ACID RPCs & Guard Retur (`SET search_path = public` + Canonical Lock Ordering `ORDER BY id ASC FOR UPDATE`):**
  - `pay_purchases_batch_v1`: Idempoten via `idempotency_key`, mendukung Kas/Bank maupun penebusan saldo `supplier_credits` (`105200`), serta validasi `grand_total - returned_payable_amount`.
  - `void_purchase_payment_v1`: Mendukung **single allocation void** (`partial_void` pada batch) maupun **full batch void** (`void`), append-only reversal, **auto-restore saldo `supplier_credits`** + `supplier_credit_ledger` (`entry_type = 'reversed'`), dan menolak void bila faktur memiliki retur `cash_refund`/`supplier_credit` aktif yang membuat `new_amount_paid < settled_returns`.
  - `v_all_payments` Branch 2 memfilter `status = 'posted'` & `is_supplier_credit = false`; `get_cash_flow_summary` (`ops_suppliers_q`) mengecualikan `is_supplier_credit = true` sambil mempertahankan transaksi void sesuai PSAK 2 agar $\Delta \text{Kas Neraca} \equiv \text{Arus Kas Bersih}$ lintas periode.
  - `lib/expenseSync.ts` (`syncPurchaseStatus`) diubah menjadi append-only (zero hard `DELETE`) dan memperhitungkan `write_off_amount` + `returned_payable_amount`.
- **0ms Speed, Optimistic Upsert & Non-Modal HCI UX:**
  - `app/api/purchases/payments/route.ts` & `[id]/void/route.ts` memakai `preferredRegion = 'sin1'`, `v_purchase_ledger_balances` untuk KPI `Total Hutang` & `Jatuh Tempo` (MODE 2), `accountMapById` in-memory lookup (anti PostgREST `PGRST201`), dan cast `rows as any[]` saat mengakses relasi bersarang PostgREST (`purchases:purchase_id (...)`) agar `next build` tidak gagal menginferensi relasi sebagai array `[]`. Untuk `mode=unpaid_by_vendor`, sisa tagihan dihitung langsung dari `grand_total - amount_paid - returned_payable_amount` (selaras dengan `pay_purchases_batch_v1`, tanpa scan `v_purchase_ledger_balances`), memfilter `contacts` per `legacy_supplier_id` saat 1 vendor dipilih, dan menerima `today=YYYY-MM-DD` opsional agar melewati query `businesses`.
  - `app/purchases/payments/lib/paymentCache.ts` (`su_purchase_payments_v1_*`, otomatis dibersihkan `clearUserScopedLocalStorage()`) menerapkan L1 RAM + L2 `localStorage` SWR + view-aware `upsertPaymentBatchInCache()` + sinkronisasi silang `su_purchases_sync_v1` ↔ `su_purchase_payments_sync_v1`.
  - **Zoho-Aligned UX, Corner Ribbon & Modal Void:** Form `/purchases/payments/new` halaman penuh + **0ms Pre-warming** (`getCachedUnpaidVendors` + 1x background prefetch `unpaid_by_vendor` ke `unpaidByVendorRef`, `AbortController` + `supplierIdRef`/`businessIdRef` anti-race, dan `hasUserEditedAllocRef` + `onChangeCapture` anti-clobber) + *Auto-Alokasi FIFO* + **Inline Bukti Pembayaran** pasca-simpan. Header halaman `/purchases/payments` memakai *Segmented KPI Bar* & header detail `PaymentDetailPane.tsx` memakai *2-Row Zoho Header* + **Zoho Corner Ribbon** (selaras dengan `PurchaseDetailPane` & `InvoiceDetailPane`). Konfirmasi Void di `PaymentDetailPane.tsx` menggunakan **Modal Dialog** (`createPortal`, `z-[1100]` di atas `FullScreenModal` `z-[1000]`) dengan `useModalBackHandler` LIFO dan `prevVoidOpenRef`.

## 10. Status Retur Pembelian, Riwayat Retur & Penyelarasan Layout Invoice (30 Des 2026)
- **Helper Status Retur Aman Data Lama & Baru (`app/purchases/lib/purchaseTypes.ts`):**
  - `getPurchaseReturnStatus(p)` mengevaluasi `returned_total_amount` & `returned_payable_amount` (aman terhadap `null`/`undefined`/`0` data lama, mengecualikan `draft`/`void`) terhadap basis barang yang dapat diretur (`grand_total - other_fees`) untuk menghasilkan **`Diretur Penuh`** vs **`Diretur Sebagian`**.
  - Badge retur berwarna *rose* dirender berdampingan dengan badge status utama di `StatusBadge` (tabel desktop, kartu Split View kiri, kartu mobile, dan header `PurchaseDetailPane`) agar status jatuh tempo/pembayaran tetap terlihat.
- **Filter `Ada Retur`, Cache L1/L2 Retur & Ekspor:**
  - Filter `view = 'returned'` (`Ada Retur`) didukung di `PURCHASE_VIEWS`, `GET /api/purchases` (`document_status = 'ordered'` & `returned_total_amount > 0`), dan `upsertPurchaseInCache()` (`purchaseCache.ts`).
  - `purchaseCache.ts` menyimpan cache L1/L2 `su_purchases_v2_returns_*` untuk `purchase_returns` (termasuk invalidasi saat retur dibuat, di-void, dan lintas tab `subscribePurchasesSync`).
  - `purchaseExport.ts` menyertakan label retur di kolom `Status` dan memakai `returned_total_amount` pada kolom `Retur (Rp)`.
- **Penyelarasan Header Detail, Header Metrik & Lebar Desktop Kecil (`app/purchases/page.tsx`):**
  - **KPI Bar (Gaya Invoice):** Label `uppercase tracking-wider` berwarna semantik, grid adaptif `grid-cols-2 xl:grid-cols-4` (`min-w-0 overflow-hidden`, `title` nominal lengkap) agar lega di laptop `1024px–1279px`.
  - **Header `PurchaseDetailPane` (2-Baris Zoho/Invoice-Style):** Baris 1 memuat `Unit: {businessName}`, nomor pembelian + `StatusBadge`, serta tombol `Jurnal & Riwayat` + `✕`; Baris 2 berupa *Segmented Action Toolbar* (`Edit`, `Terima Barang`, `Catat Pembayaran`, `PDF / Print ▾`, dan menu `⋮` berisi `Retur Barang`, `Duplikat Pembelian`, `Lihat Jurnal & Riwayat`, `Hapus Draft`/`Batalkan (Void)`).
  - **Ringkasan & Kartu `Riwayat Retur`:** Ringkasan menampilkan `Potongan Retur` (`-Rp ...`) dan `Retur (Refund / Kredit)` tanpa mengubah `Sisa Tagihan` (`gl_payable_balance`); kartu **Riwayat Retur** di bawah **Daftar Pembayaran** hanya dirender saat `returns.length > 0 || retStatus.level !== 'none'` (tanpa *layout flash*).
  - **Split View Desktop Kecil:** Menggunakan lebar adaptif `grid-cols-[280px_minmax(0,1fr)] xl:grid-cols-[310px_minmax(0,1fr)] 2xl:grid-cols-[340px_minmax(0,1fr)] gap-3 xl:gap-4` serta `max-h-[calc(100vh-8.5rem)]`. Lihat [.agents/knowledge/purchase-lifecycle-and-split-view.md](../../knowledge/purchase-lifecycle-and-split-view.md).
