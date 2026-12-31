---
name: invoice-ledger
description: "Arsitektur Faktur/Invoice, Two-Dimensional Lifecycle, Decoupled Status, Down Payment & Installments, Atribusi Omnichannel (Channel, PO Ref, UTM), dan Rekonsiliasi Buku Besar Akuntansi. Gunakan skill ini saat mengembangkan atau memodifikasi modul invoice dan pelaporan penjualan."
---

# Invoice Lifecycle, Decoupled Status, Down Payment & Omnichannel Attribution Ledger

Dokumen skill ini menetapkan standar arsitektur kelas dunia untuk modul **Faktur Penjualan (Invoicing)** di ShapeUp CRM. Modul ini terintegrasi penuh secara harmonis dengan Kasir POS, Webhook E-Commerce (WooCommerce), Buku Besar Akuntansi Double-Entry (General Ledger), dan Kartu Stok Fisik Gudang (Stock Moves).

---

## 1. Prinsip Utama (Core Principles)

### 1.1 Two-Dimensional Lifecycle (Separation of Concerns)
Status faktur dipisahkan secara tegas menjadi **2 dimensi independen**:

1. **Status Operasional / Logistik Dokumen (`orders.status`):**
   - `'pending'` = **Draft**: Faktur tersimpan sebagai konsep. Belum memotong stok dan belum mencatat jurnal penjualan.
   - `'processing'` = **Terbit / Belum Selesai**: Faktur telah resmi diterbitkan ke pelanggan. Mengakui penjualan dan piutang.
   - `'shipped'` = **Dikirim**: Barang telah dikirim ke pelanggan (via kurir/ekspedisi). Memicu pemotongan stok fisik gudang (`stock_moves`) dan penjurnalan HPP (`501000` / `102000`) sesuai pengaturan default bisnis (`['shipped', 'completed']`).
   - `'completed'` = **Selesai**: Pesanan/pekerjaan telah diselesaikan dan barang telah diterima pelanggan.
   - `'cancelled'` = **Dibatalkan**: Faktur dibatalkan. Mengembalikan stok fisik dan menerbitkan jurnal pembalikan.

2. **Status Keuangan / Piutang Usaha (`orders.payment_status`):**
   - `'unpaid'` = **Belum Lunas**: Pelanggan belum melakukan pembayaran sama sekali (`amount_paid == 0`).
   - `'partial'` = **Sebagian / DP**: Pelanggan telah membayar uang muka (DP) atau termin sebagian ($0 < \text{amount\_paid} < \text{grand\_total}$).
   - `'paid'` = **Lunas**: Tagihan telah terbayar penuh ($\text{amount\_paid} \ge \text{grand\_total} - 0.01$).

> [!IMPORTANT]
> **Anti-Pola yang Dilarang:** Dilarang keras mengasumsikan bahwa faktur yang berstatus `status === 'completed'` pasti berstatus lunas. Faktur dapat berstatus `completed` (barang/jasa sudah diserahkan) namun pembayarannya masih `unpaid` (tempo piutang 30 hari). Begitu pula faktur bisa berstatus `processing` namun pembayarannya sudah `paid` (pelanggan bayar lunas di muka).

---

## 2. Struktur Data & Atribusi Sumber Pesanan (Omnichannel Attribution)

### 2.1 Atribusi Omnichannel pada Header Pesanan
Untuk mendukung pelaporan performa penjualan multi-channel dan atribusi pemasaran jangka panjang, setiap faktur mencatat metadata sumber secara terstruktur:

```typescript
// Disimpan pada tabel public.orders:
{
  source_platform: 'Shopee', // Channel utama: 'Invoice', 'WhatsApp', 'Instagram', 'Shopee', 'Tokopedia', 'TikTok', 'Manual'
  raw_source_data: {
    is_invoice: true,
    due_date: '2026-11-30',
    payment_terms: 'net-30',
    source_order: {
      channel: 'Shopee',
      reference_no: 'PO-2026-X89', // Nomor PO klien atau nomor pesanan eksternal
      utm_source: 'google_ads',     // Sumber kampanye (kompatibel format WooCommerce)
      utm_campaign: 'promo_q4'      // Nama kampanye
    },
    meta_data: [
      { key: 'shapeup_kurir_awb', value: 'JNE' },
      { key: 'shapeup_resi_awb', value: 'JNE123456789' }
    ]
  }
}
```

### 2.2 Kompatibilitas dengan Ekspor & Laporan Omnichannel
Format `source_order` ini dirancang 100% kompatibel dengan:
- Ekspor order multi-sheet (`/app/orders/services/orderExportService.ts`).
- Analitik sumber penjualan per-platform.
- Webhook WooCommerce yang menyertakan data UTM dari plugin pixel/tracking.

### 2.3 Resolusi Pelanggan Marketplace Tanpa Nomor HP (Buyer PII Masking & Marketplace Profiles)
Marketplace (Shopee, TikTok Shop, Tokopedia, Lazada, Amazon, dll.) menerapkan sensor nomor HP (*PII Masking*). Standar modul invoice dalam menangani ini:
1. **Nomor HP Opsional:** Validasi pelanggan baru di Invoice **HANYA** mewajibkan Nama Pelanggan (`name`). Dilarang memblokir faktur hanya karena nomor HP tidak tersedia.
2. **Dynamic JSONB Profiles:** Identitas pembeli disimpan dalam `metadata.marketplace_profiles` (misal: `{ "shopee": "budi_olshop", "tiktok": "anita_store" }`). Wajib berupa **plain username tanpa simbol `@`** agar sesuai dengan Seller Center dan resi pengiriman.
3. **Smart 3-Tier Customer Matching:**
   - **Tier 1:** Jika ada nomor HP $\rightarrow$ Cocokkan simetris E.164 (`08` $\leftrightarrow$ `628`).
   - **Tier 2:** Jika nomor HP kosong $\rightarrow$ Cocokkan username marketplace pembeli di tabel `customers` pada unit bisnis terkait. Jika cocok, sambungkan ke pelanggan existing (*repeat buyer attribution*).
   - **Tier 3:** Jika tidak ditemukan $\rightarrow$ Terbitkan pelanggan baru dengan metadata marketplace.
4. **Visual Badge Gudang & Resolusi `other_platform`:** Tampilan rincian invoice (`/orders/invoices/[id]`) dan `CustomerSelectCombobox` wajib merender badge platform (`Shopee: budi_olshop`, `TikTok: anita_store`). Untuk platform kustom (`other_handle`), label platform **WAJIB** menggunakan nilai `marketplace_profiles.other_platform` (misal: `🏷️ Lazada: budi_collection`), dilarang menampilkan key mentah `Other_handle`.

### 2.4 Auto-Discovery & Persistensi Kanal / Kurir / UTM Kustom Milik Bisnis (Adaptive Taxonomy)
Untuk mencegah *folksonomy drift* (variasi ketik/typo yang memecah laporan analitik) dan menghilangkan friksi UX mengetik ulang kanal kustom:
1. **Server-Side Hybrid Auto-Discovery (`getBusinessCustomInvoiceOptions`):**
   - Endpoint `GET /api/orders/invoices?only_accounts=true` dan `GET /api/orders/invoices/[id]` mengekstrak daftar unik **`custom_channels`**, **`custom_couriers`**, **`custom_utm_sources`**, dan **`custom_utm_campaigns`** milik `business_id` aktif (di-cache 30 detik di memori server dan di-invalidate otomatis saat mutasi invoice).
   - `custom_channels` dikumpulkan dari `orders.source_platform`, `orders.raw_source_data.source_order.channel`, serta `customers.metadata.marketplace_profiles.other_platform` (dan `lead_source` / `custom_channel`), dide-duplikasi secara *case-insensitive* terhadap kanal standar (`STANDARD_INVOICE_CHANNELS`).
2. **Case-Insensitive Canonicalization (`canonicalizeOption`):**
   - Pada `POST /api/orders/invoices` dan `PUT /api/orders/invoices/[id]`, nilai `source_platform` dan `courier` dinormalisasi terhadap daftar standar dan daftar kustom bisnis yang sudah ada (misal input `"lazada"` otomatis disatukan ke `"Lazada"` jika bisnis sudah memiliki kanal `"Lazada"`).
3. **L2 Client Storage & First-Class Dropdown Options:**
   - Di halaman Buat Baru (`/orders/invoices/new`) dan Edit (`/orders/invoices/[id]/edit`), opsi kustom disimpan juga pada `localStorage` ber-namespace `su_invoice_custom_opts_${businessId}` untuk ketersediaan instan `0ms`.
   - Kanal dan kurir kustom milik bisnis ditampilkan langsung sebagai `<optgroup label="Kanal Kustom Bisnis Anda">` (`🏷️`) dan `<optgroup label="Kurir Kustom Bisnis Anda">` (`🚚`), dilengkapi tombol `+ Simpan Kanal` / `+ Simpan Kurir`, *quick-select chips*, serta tombol 1-klik `Kanal Akun Customer` saat pelanggan pemilik akun marketplace dipilih.

---

## 3. Integrasi Arsitektur Modul Reusable

Semua API route invoice **WAJIB** menggunakan modul terpadu yang telah disediakan:

| Kebutuhan | Modul Standar | Fungsi Utama |
|---|---|---|
| **Auth & Multi-Tenant** | `@/lib/apiContext.ts` | `getApiContext()` (0ms JWT fast-path, profile cache, admin client) |
| **Direktori & Resolusi Customer** | `@/lib/customerHelper.ts` & `@/lib/customerDirectoryStore.ts` | `queryBusinessCustomers()`, `resolveOrCreateCustomer()`, `useCustomerDirectory()`, `notifyCustomerDirectoryUpdate()` |
| **Pencatatan Pembayaran / DP** | `@/lib/paymentLedger.ts` | `recordOrderPayment()` & `recalculateOrderPaymentStatus()` |
| **Buku Besar Penjualan & Stok** | `@/lib/orderLedger.ts` | `syncOrderToLedger()` |
| **Posting Jurnal Anti-Duplikasi** | `@/lib/journalHelper.ts` | `postJournalTransaction()` |
| **Bagan Akun (COA)** | `@/lib/accountHelper.ts` | `getOrCreateDefaultAccounts()` |
| **Sanitasi UUID** | `@/lib/utils.ts` | `isUuid()` (anti-crash PostgreSQL string kosong `""`) |

---

## 4. Alur Akuntansi Keuangan Double-Entry

### 4.1 Saat Faktur Diterbitkan (`processing`, `shipped`, atau `completed`)
`syncOrderToLedger()` mendukung alur **Two-Stage Ledger Trigger**:
- Saat faktur diterbitkan (`status === 'processing'`), jurnal pengakuan penjualan & piutang (`salesTx`) langsung diterbitkan:
  - **Debit:** `103000 Piutang Usaha` (sebesar `grand_total`)
  - **Debit:** `401100 Potongan & Diskon Penjualan` (jika ada diskon)
  - **Kredit:** `401000 Pendapatan Penjualan` (sebesar `subtotal`)
  - **Kredit:** `402000 Pendapatan Ongkos Kirim` (jika ada biaya kirim)
  - **Kredit/Debit:** `403000 Biaya Lain-Lain / Admin` (jika ada)
- Saat status faktur mencapai status pemicu gudang & HPP (`stockReductionStatuses` dan `journalHppStatuses`, default bisnis: `['shipped', 'completed']`):
  - Memotong stok fisik gudang (`stock_moves` via `applyStockMovement()`).
  - Menambahkan baris jurnal HPP ke `salesTx`:
    - **Debit:** `501000 Beban Pokok Penjualan (HPP)`
    - **Kredit:** `102000 Persediaan Barang Dagang`

### 4.2 Saat Uang Muka (DP) atau Pembayaran Termin Diterima (Integrasi Dinamis COA Aktif)
Setiap pembayaran pada halaman Buat Baru (`/orders/invoices/new`), Edit (`/orders/invoices/[id]/edit`), dan Detail/Catat Pembayaran (`/orders/invoices/[id]`) memuat daftar akun **langsung dari COA aktif milik bisnis tersebut** (`getActivePaymentAccounts()` & `isCashBankAccount()` dari `@/lib/accountHelper.ts` / `@/lib/coa.ts`), sehingga mendukung penuh akun Kas/Bank kustom yang berbeda-beda di setiap bisnis (misal: Bank BCA, Bank Mandiri, BRI, Kas Toko, QRIS Midtrans, E-Wallet, dll.):
- Pembayaran dicatat ke tabel **`order_payments`** dengan menyimpan **`payment_method_account_id`** (UUID akun COA aktif) dan **`payment_method`** (nama akun COA aktif) sebagai *Single Source of Truth* melalui `recordOrderPayment()` atau `syncOrderToLedger()`:
  - **Debit:** Akun Kas/Bank COA aktif terpilih (`payment_method_account_id`) sebesar uang yang diterima
  - **Kredit:** `103000 Piutang Usaha` (sebesar uang yang diterima)
- Tanggal pembayaran (`payment_date`) yang diinput pengguna dipertahankan secara utuh pada `order_payments.date`, `order_payments.created_at`, dan `transactions.date`.

### 4.3 Normalisasi & Kompatibilitas Data Historis (Dynamic COA Matching)
Untuk menjamin 0 error pada data faktur lama (sebelum pemisahan `payment_status` atau sebelum kolom `payment_method_account_id`):
1. **Normalisasi Status & Nominal Terbayar:** Jika faktur historis memiliki `status === 'completed'` namun `payment_status` bernilai `null` dan `amount_paid == 0` (tanpa baris aktif di `order_payments`), API (`GET /api/orders/invoices` & `GET /api/orders/invoices/[id]`) menormalisasi `payment_status = 'paid'` dan `amount_paid = grand_total`.
2. **Resolusi Dinamis ke COA Aktif (`resolvePaymentAccountFromCOA`):** Jika baris `order_payments` atau order historis memiliki `payment_method_account_id = null` dan hanya menyimpan string nama metode bayar, sistem mencocokkannya secara dinamis terhadap daftar akun Kas/Bank yang aktif di COA bisnis saat ini (pencocokan nama/kode persis, pencocokan substring seperti `"BCA"` $\leftrightarrow$ `"Bank BCA"`, hingga pencocokan kategori Kas/QRIS/Bank di COA aktif) tanpa melakukan *hardcode* ke kode akun statis.
3. **Sinkronisasi Edit Pembayaran & Status (Pure Append-Only Void & Replacement — PSAK 225 / IAS 8 & PSAK 109 / IFRS 9):**
   - **Zero DELETE Policy:** Dilarang keras melakukan `DELETE` fisik pada tabel `order_payments` maupun `transactions` untuk pembayaran yang telah masuk ke Buku Besar.
   - **Void & Ganti Pembayaran Invoice (`POST /api/orders/invoices/[id]/payment` dengan `action: 'void' | 'replace'`):**
     - **Mode `void`**: Membatalkan baris pembayaran spesifik melalui `voidOrderPayment()` (`lib/paymentLedger.ts`). Menyisipkan baris baru `payment_kind = 'void'` yang merujuk pada `voided_payment_id`, memposting jurnal pembalik (`Debit 103000 Piutang Usaha`, `Kredit Akun Kas/Bank COA asal`) tepat pada tanggal pembayaran asal (*Same-Date Reversal Principle* guna mencegah distorsi *cut-off* rekonsiliasi bank lintas periode), serta menghitung ulang `orders.amount_paid`, `orders.payment_status`, dan `orders.payment_method`.
     - **Mode `replace` (1-Click Remove & Redo)**: Melakukan `voidOrderPayment()` atas pembayaran lama dan langsung memanggil `recordOrderPayment()` dengan akun Kas/Bank COA, nominal, atau tanggal pembayaran yang baru secara atomik.
     - **Isolasi Dimensi Operasional (PSAK 115 vs PSAK 109):** Pembatalan atau penggantian pembayaran hanya mengubah dimensi keuangan (`payment_status` & `amount_paid`) tanpa memundurkan status operasional/logistik (`orders.status`) dan tanpa memicu mutasi ulang kartu stok gudang (`stock_moves`) atau jurnal HPP.
     - **Audit Trail Wajib:** Setiap aksi void/ganti pembayaran wajib menyertakan alasan (`void_reason` min. 5 karakter) dan menampilkan riwayat pembayaran yang telah di-void (`payment_history`) secara transparan di halaman detail invoice (`/orders/invoices/[id]`).

### 4.3 Dampak pada Neraca Keuangan:
$$\text{Sisa Piutang (Outstanding)} = \text{Grand Total} - \sum(\text{order\_payments.amount})$$
- Jika faktur lunas penuh di awal: Piutang langsung menjadi 0, kas/bank terisi penuh.
- Jika ada DP 50%: Piutang Usaha tersisa 50%, kas/bank bertambah 50%.
- Saat pelunasan kedua: Piutang Usaha berkurang menjadi 0, kas/bank bertambah 50% sisanya.

---

## 5. Standar Antarmuka Pengguna (UI/UX)

1. **Ringkasan Keuangan Wave Apps Style & Master-Detail Split View (Zoho Books Style):**
   - Halaman daftar faktur (`/orders/invoices`) menggunakan pola **Zoho/Odoo Master-Detail Split View** (`grid-cols-[360px_minmax(0,1fr)]` dengan [InvoiceDetailPane.tsx](file:///home/faiz-jazuli/shapeup-crm/app/orders/invoices/components/InvoiceDetailPane.tsx) `sticky top-[68px] z-20` di desktop `>= 1024px`, `FullScreenModal` dengan LIFO Back handler di mobile/tablet `< 1024px`, dan `?selected=<id>` untuk kembali ke item yang sama setelah edit).
   - Header `InvoiceDetailPane` menampilkan **corner ribbon** status di kertas tagihan, toolbar aksi tersegmentasi gaya Zoho (`Edit`, dropdown interaktif `Status: ... ▾`, `Catat Pembayaran`, `PDF / Print ▾` cetak langsung Invoice A4 & Label 100×150mm persis template asli via *hidden iframe*, `⋮` `Retur/RMA` & `Void`) dengan **modal konfirmasi kontekstual** (termasuk pilihan tujuan pengembalian stok `Karantina Retur` vs `Gudang Utama` via `restore_bucket` saat membatalkan faktur `shipped`/`completed`), serta modal reusable [DocumentLedgerHistoryModal.tsx](file:///home/faiz-jazuli/shapeup-crm/components/accounting/DocumentLedgerHistoryModal.tsx) (`Jurnal Akuntansi`, `Riwayat Stok` via `v_stock_moves_ledger` dengan tanda `-qty` untuk `delivery`, & `Riwayat Pembayaran`) yang memakai L1 cache `0ms` + SWR.
   - Daftar kiri Split View & tabel penuh menyertakan `ProgressDot` pengiriman/pembayaran (gaya `/purchases`) dan kolom **Kanal** pada tabel penuh.
   - **Server-Side Search, Paginasi, & Anti-Truncation (> 1.000 Faktur):** Halaman `/orders/invoices` dan `GET /api/orders/invoices` menggunakan *debounced server-side search* (`250ms` + `AbortController` + `.trim()`), paginasi server (`page`, `limit`, `tab`, `channel`, `creator_id`, `count: 'exact'`), dan penggabungan grup filter PostgREST tunggal `or=(and(or(...),or(...)))` agar pencarian lintas **seluruh** faktur (termasuk nomor faktur, `reference_no`, kanal, catatan, nama/email/handle marketplace pelanggan, nomor HP simetris `08` $\leftrightarrow$ `628` via `buildPhoneSearchVariants()`, dan pembuat) tidak pernah terpotong batas PostgREST `db-max-rows = 1000`. Tautan `?selected=<id>` juga memiliki *fallback fetch* lintas halaman bila faktur tidak berada di halaman 1.
   - Panel metrik (*Jatuh Tempo*, *Belum Lunas*, *Draft*, *Terbayar 30 Hari*) dan opsi filter (*channels*, *creators*) dihitung di server via `computeInvoiceSummaryAndFacets()` menggunakan `fetchAllSupabaseRows()` pada kolom ringan (tie-breaker `.order('id', { ascending: true })`, L0 cache server 15 detik), didukung hidrasi instan `0ms` (`su_invoices_v2_list_` & `su_invoices_v2_meta_` di [invoiceCache.ts](file:///home/faiz-jazuli/shapeup-crm/app/orders/invoices/lib/invoiceCache.ts)) serta fallback penuh untuk data faktur historis (tanpa `payment_status`, `tax_lines`, atau `items_json`).
2. **Watermark Dokumen Otomatis:**
   - Halaman cetak/tampil invoice (`/orders/invoices/[id]`) menampilkan stempel visual dinamis:
     - 🟢 **LUNAS**: Jika `payment_status === 'paid'`
     - 🔵 **DP DITERIMA**: Jika `payment_status === 'partial'`
     - ⚪ **DRAFT**: Jika `status === 'pending'`
     - 🔴 **BATAL**: Jika `status === 'cancelled'`
3. **Modal Pembayaran Fleksibel:**
   - Menyediakan pilihan cepat antara **Pelunasan Penuh** (mengisi otomatis sisa tagihan) atau **Sebagian / DP** (input manual dengan validasi anti-melebihi batas).
4. **Linimasa Riwayat Pembayaran:**
   - Memuat data langsung dari tabel `order_payments` sehingga staf dapat melihat kronologi pembayaran bertahap secara transparan.
5. **Flat Discrete Variant Selection & Variant-Aware Stock/HPP Ledger:**
   - Pada formulir Buat Invoice Baru (`/orders/invoices/new`) dan Edit Invoice (`/orders/invoices/[id]/edit`), kueri produk **WAJIB** memuat relasi `product_variants(id, name, sku, price, cost_price, stock_quantity)` (dengan fallback jika gagal).
   - Produk yang memiliki variasi di-*unfold* (diratakan) menjadi opsi mandiri pada `ProductSelectCombobox` dengan format **`${product.name} - ${variant.name}`**, menampilkan `sku`, `price`, dan `stock_quantity` milik masing-masing variasi.
   - Setiap baris item di `orders.items_json` menyimpan `product_id`, `variant_id` (tersanitasi via `isUuid()`), dan `cost_price` varian.
   - Saat faktur memicu pemotongan stok & HPP (`syncOrderToLedger()` $\rightarrow$ `applyStockMovement()` & `generateItemizedHppJournalLines()`), mutasi kartu stok dicatat tepat pada partisi `variant_id` terkait di `v_stock_moves_ledger`, dan jurnal HPP (`501000`) menggunakan `cost_price` serta label nama/SKU spesifik variasi tersebut.
   - Tab **History Perpindahan Stok** pada halaman detail invoice (`/orders/invoices/[id]`) melakukan join ke `products(..., product_variants(id, name, sku))` dan `variant_id` untuk menampilkan nama serta SKU variasi yang akurat.

---

## 6. Omnichannel RMA, Credit Memo (Nota Kredit), & Cross-Invoice Store Credit Allocation (PSAK 115 & PSAK 202)

1. **Integrasi Satu Inti (`@/lib/rma` & `lib/pos/returns/engine.ts`):**
   - Seluruh pengajuan retur/komplain dan Nota Kredit pada faktur terbit (`processing`, `shipped`, `completed`) dijalankan melalui `<CreateRmaModal />` (`/orders/invoices/[id]`, `/orders`, dan pusat `/products/rma`) yang memanggil `POST /api/rma` $\rightarrow$ `process_rma_transition_v1`.
   - Kuota barang yang bisa diretur dihitung secara gabungan lintas `pos_return_items` dan `rma_items` (`getOrderRmaPreview`) sehingga mustahil terjadi retur ganda.
2. **Hierarki Penyelesaian Piutang (Settlement Identity):**
   - **Potong Sisa Piutang Nota Asal Terlebih Dahulu (`arCutAmount`):** Jika faktur asal belum lunas (`unpaid` / `partial`), nilai retur otomatis memotong `103000 Piutang Usaha` dan menurunkan `orders.grand_total` tanpa mengeluarkan kas.
   - **Hak Kelebihan Bayar (`refundEligible = max(0, paidBefore - newGrandTotal)`):** Jika faktur asal sudah lunas atau DP melebihi tagihan bersih baru, kelebihan bayar dapat diselesaikan melalui 3 opsi:
     1. **`store_credit` (`🪙 Saldo Kredit Pelanggan`):** Disimpan di sub-ledger `customer_store_credits` + `store_credit_ledger` dan akun COA `202000 Saldo Kredit Pelanggan`.
     2. **`apply_other_invoice` (`📄 Potongkan Langsung ke Piutang Nota Lain` — Ala Zoho Books):** Dalam 1-roundtrip RPC `process_rma_transition_v1`, kelebihan bayar langsung dialokasikan untuk melunasi/memotong nota pelanggan lain yang masih `unpaid`/`partial` (`Dr 202000 / Cr 103000` pada nota tujuan).
     3. **`refund` (`💸 Transfer Refund Bank / Kas`):** Mencatat pengembalian dana dari akun Kas/Bank COA terpilih.
3. **2-Journal Bridge (Keselamatan Laba Rugi *Accrual Basis*, *Cash Basis*, & `get_ap_ar_summary`):**
   - Saat nota yang sudah memiliki pembayaran diretur ke Saldo Kredit (`202000`) atau Refund Kas/Bank (`101xxx`), sistem selalu memposting 2 transaksi berpasangan pada nota asal:
     - **Jurnal 1 (`settlement_journal`, deskripsi mengandung kata `'Retur'`):** `Dr 401100 Retur Penjualan / Cr 103000 Piutang Usaha`
     - **Jurnal 2 (`deposit_transfer_journal`, deskripsi `'Alokasi Deposit Saldo Kredit...'` atau `'Pencairan Kelebihan Bayar...'` tanpa kata `'Retur'`/`'Refund'`/`'Pembayaran'`):** `Dr 103000 Piutang Usaha / Cr 202000 (atau 101xxx)`
   - Sekaligus menyisipkan baris `payment_kind = 'refund'` pada `order_payments` nota asal agar `orders.amount_paid` turun seimbang dengan `orders.grand_total` (`unreconciled_amount = Rp 0` di `get_ap_ar_summary`).
4. **Banner 1-Klik Penggunaan Saldo Kredit pada Invoice Belum Lunas (Ala Odoo ERP):**
   - Endpoint `GET /api/orders/invoices/[id]` memuat `customer_store_credit_balance` dan `store_credit_account_id` (`202000`) di dalam `Promise.all` utama (`0ms` extra latency).
   - Jika pelanggan memiliki `customer_store_credit_balance > 0` pada invoice yang belum lunas, panel kanan `/orders/invoices/[id]` menampilkan banner hijau **`⚡ Gunakan Saldo Kredit (Potong Tagihan Ini)`** dan opsi `[202000] Saldo Kredit Pelanggan` di modal Catat Pembayaran.
   - Pembatalan (*Void*) pembayaran yang menggunakan Saldo Kredit via `voidOrderPayment()` otomatis memulihkan saldo `customer_store_credits` pelanggan dan mencatat `entry_type = 'reversed'` di `store_credit_ledger`.

---

## 7. Standar Pajak Kustom, Snapshot Immutability, & Fondasi EBITDA

1. **Single Pure Calculation Core (`@/lib/taxEngine.ts`):**
   - Seluruh perhitungan pajak invoice (*exclusive*, *inclusive* dengan ekstraksi DPP, dan *withholding tax*) wajib memakai `calculateInvoiceTaxes()` dan `extractOrderTaxSummary()` dari [lib/taxEngine.ts](file:///home/faiz-jazuli/shapeup-crm/lib/taxEngine.ts), dengan pembulatan integer IDR tanpa desimal, agregasi dasar pengenaan per jenis pajak sebelum pembulatan (`exclusiveSalesBuckets` & `withholdingBuckets` agar 100% identik dengan Faktur Pajak DJP/Coretax saat memakai `dpp_ratio` 11/12), dan validasi keseimbangan jurnal (`validateBalancedJournalLines()`).
   - Pada mode *inclusive*, selisih pembulatan 1 rupiah dialokasikan ke pajak tarif terbesar sehingga `DPP + sum(salesTaxAmounts) === lineBase` secara ketat.
2. **Katalog Pajak Bisnis & Preset Negara (`public.business_taxes` & `lib/taxServerHelper.ts`):**
   - Pajak kustom disimpan per unit bisnis pada tabel `public.business_taxes` (dengan RLS union `owner_id` / `business_staff` / `active_business_id`) dan preset default berdasarkan `businesses.country_code` (default `'ID'`: PPN 11%, PB1 10%, PPh 23 2%).
   - Pengambilan & auto-seeding wajib melalui `getOrSeedBusinessTaxes()` ([lib/taxServerHelper.ts](file:///home/faiz-jazuli/shapeup-crm/lib/taxServerHelper.ts)) yang memiliki L0 cache 60 detik, *single-flight deduplication* (mencegah *double-seeding* pada request bersamaan), dan `invalidateBusinessTaxesCache()` pada setiap mutasi `/api/taxes` & `/api/taxes/[id]`.
   - Pembuatan pajak baru (`POST /api/taxes`) menolak duplikasi nama aktif (HTTP 409) dan otomatis mengaktifkan kembali (*upsert-like recovery*) jika nama yang sama berstatus nonaktif (`is_active: false`), serta memvalidasi `account_id` milik unit bisnis terkait via `resolveValidatedTaxAccountId()`.
3. **Snapshot Immutability, Kompatibilitas Legacy, & Posting Double-Entry (`orderLedger.ts`):**
   - Tarif dan rincian pajak yang diterapkan pada invoice wajib disimpan sebagai snapshot di `orders.tax_total` serta `orders.raw_source_data.tax_lines`, `raw_source_data.total_tax`, dan `raw_source_data.tax_total` agar perubahan tarif di pengaturan tidak mengubah faktur lama sekaligus menjaga akurasi `profit_dashboard_rpc` dan `revenue_report_rpc`.
   - `POST /api/orders/invoices` dan `PUT /api/orders/invoices/[id]` menghitung ulang pajak di sisi server, memicu refresh jurnal via `financialsChanged` (membandingkan `tax_mode`, `tax_lines`, dan `tax_total`), serta menyediakan fallback retry tanpa kolom `tax_total` jika migrasi kolom belum diterapkan di DB target.
   - `syncOrderToLedger()` ([lib/orderLedger.ts](file:///home/faiz-jazuli/shapeup-crm/lib/orderLedger.ts)) memposting Kredit `201200` (atau `account_id` pajak penjualan yang tervalidasi terhadap `accounts` bisnis agar bebas error FK) dan Debit `105100` (untuk *withholding tax*), mengurangi `salesTaxTotal` dari kredit `401000` saat mode *inclusive*, serta menjaga keseimbangan Debit = Kredit via `validateBalancedJournalLines()`.
   - Antarmuka form Invoice terpadu ([InvoiceForm.tsx](file:///home/faiz-jazuli/shapeup-crm/app/orders/invoices/components/InvoiceForm.tsx) dengan 0ms cache hydration [invoiceCache.ts](file:///home/faiz-jazuli/shapeup-crm/app/orders/invoices/lib/invoiceCache.ts) + `?slim=1` SWR) mendukung **pajak per-baris item (`tax_ids`)**, format angka lokal (`FormattedNumberInput`), inisialisasi `businesses.default_tax_inclusive` melalui one-time guard (`taxInitializedForBizRef`), serta tampilan baris **DPP (11/12)** di form dan detail/cetak ([/orders/invoices/[id]](file:///home/faiz-jazuli/shapeup-crm/app/orders/invoices/%5Bid%5D/page.tsx)). Combobox pelanggan ([CustomerSelectCombobox.tsx](file:///home/faiz-jazuli/shapeup-crm/components/CustomerSelectCombobox.tsx)) menggunakan standar Zoho/Xero (`useComboboxNavigation` + `createPortal`).
4. **Klasifikasi COA & Dampak ke Laporan Keuangan:**
   - Pajak Penjualan (*pass-through* seperti PPN/PB1) masuk ke Kewajiban `201200` (`current_liabilities`), Pajak Potong B2B (PPh 23) masuk ke Aset `105100` (`Pajak Dibayar di Muka`), dan Pajak Penghasilan usaha masuk ke `506000` (`sub_type: 'income_tax'`) di bawah **EBT** pada Laporan Laba Rugi Multi-Step (`Laba Kotor → EBITDA → EBIT → EBT → Laba Bersih`).
   - Untuk dokumentasi arsitektur lengkap Tahap 1–4A, baca [invoice-tax-and-ebitda-ledger.md](../../knowledge/invoice-tax-and-ebitda-ledger.md).
5. **Pajak Pembelian & Vendor Bill (`lib/purchaseLedger.ts` & `lib/expenseLedger.ts`):**
   - Kalkulasi sisi pembelian/pengeluaran menggunakan `calculatePurchaseTaxes()` & `extractPurchaseTaxSummary()` di [lib/taxEngine.ts](file:///home/faiz-jazuli/shapeup-crm/lib/taxEngine.ts) beserta komponen UI [PurchaseTaxControls.tsx](file:///home/faiz-jazuli/shapeup-crm/components/PurchaseTaxControls.tsx) (*progressive disclosure* — 0 klik ekstra bagi UMKM non-PPN).
   - **PKP (`tax_creditable = true`):** PPN Masukan di-Debit ke `105100` agar otomatis bisa dikompensasi di `/accounting/taxes` tanpa menggelembungkan Persediaan (`102000`), Beban (`503xxx`), maupun WAC HPP (`stock_moves.net_cost`).
   - **Non-PKP (`tax_creditable = false`):** PPN Masukan dikapitalisasi ke biaya/persediaan (`102000`/`503xxx` & WAC HPP) tanpa menyentuh `105100`.
   - **PPh Potong Vendor (`withholding_tax`):** Dikreditkan ke `201200 Hutang Pajak` dan mengurangi net tagihan vendor (`grand_total` / `expenses.amount`).
   - **Migrasi:** [20261207090000_purchase_and_expense_tax_support.sql](file:///home/faiz-jazuli/shapeup-crm/supabase/migrations/20261207090000_purchase_and_expense_tax_support.sql) memperbarui RPC pembelian/pengeluaran + memperbaiki `get_cash_flow_summary` (`LATERAL LIMIT 1` untuk multi-debit pembelian & CAPEX `expense_payments`).

> [!IMPORTANT]
> **Pengingat Wajib Roadmap Sisa Tahap 4 (Pajak Ekosistem & Integrasi):**
> Tahap 1–3 dan Tahap 4A (Pembelian & Pengeluaran/Vendor Bills) sudah selesai. Setiap kali user bekerja pada modul **Kasir POS, Retur/RMA, atau Integrasi (WooCommerce/Accurate)**, ingatkan user bahwa bagian **Tahap 4** berikut masih menunggu untuk diimplementasikan:
> 1. **Integrasi WooCommerce & Accurate Online:** ekstraksi `woo.total_tax` + `woo.tax_lines` + `woo.prices_include_tax` dan Accurate `tax1Amount..tax4Amount` + `inclusiveTax` dengan toggle *opt-in* agar transaksi lama tidak berubah.
> 2. **Kasir POS & Struk Thermal:** dukungan tarif pajak bisnis (mis. `PB1 10%`, *Service Charge*).
> 3. **Retur & RMA (`process_rma_transition_v1`):** penyesuaian proporsi PPN pada Nota Kredit atas invoice berpajak.
