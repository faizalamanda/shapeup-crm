# Purchase List Split View, Mobile/Tablet UX & Payment Breakdown

## Ringkasan Arsitektur UI (`app/purchases/page.tsx`)

Halaman daftar pembelian menggunakan pola **Zoho/Odoo-style Master-Detail** dengan perilaku responsif berikut:

1. **Desktop (`>= 1024px`) & Geometri Layar Laptop Kecil:**
   - **Header Metrik (KPI Bar):** Disamakan dengan halaman Invoice (`uppercase tracking-wider`, warna label & angka semantik) dengan grid adaptif `grid-cols-2 xl:grid-cols-4` (`min-w-0 overflow-hidden`, `text-base xl:text-lg font-bold tabular-nums truncate`, dan `title` nominal lengkap) agar lega (2×2) pada layar `1024px–1279px` dan 4 kolom penuh di `>= 1280px`.
   - **Split View Adaptif:** Mengklik baris pada tabel membuka **Split View** dengan proporsi adaptif `grid-cols-[280px_minmax(0,1fr)] xl:grid-cols-[310px_minmax(0,1fr)] 2xl:grid-cols-[340px_minmax(0,1fr)] gap-3 xl:gap-4` sehingga layar desktop kecil (`1024px–1279px`) mendapat tambahan `+80px` ruang di panel detail kanan.
   - Karena topbar global di `app/layout.tsx` memiliki tinggi `52px` (`position: sticky; top: 0; z-index: 40`), panel `PurchaseDetailPane` **WAJIB** menggunakan `sticky top-[68px] z-20` dan kontainer gulir internal `max-h-[calc(100vh-8.5rem)] overflow-y-auto`.
   - **Header Detail 2-Baris (Disamakan dengan `InvoiceDetailPane`):**
     - **Baris 1 (Judul):** Kiri memuat `Unit: {businessName}`, nomor pembelian, dan `<StatusBadge p={p} />`; kanan memuat tombol `Jurnal & Riwayat` (ikon) dan tombol tutup `✕` (SVG).
     - **Baris 2 (Segmented Action Toolbar):** `border-y border-slate-200 bg-slate-50/70 divide-x divide-slate-200` memuat aksi utama (`Edit`, `Terima Barang`, `Catat Pembayaran`, `PDF / Print ▾`) serta menu **`⋮` (Menu Lainnya)** untuk aksi sekunder (`Retur Barang`, `Duplikat Pembelian`, `Lihat Jurnal & Riwayat`, `Hapus Draft` / `Batalkan (Void)`).

2. **Mobile & Tablet (`< 1024px`):**
   - Mengklik baris **tidak boleh** langsung membuka `PurchaseDetailModal` (modal tab *Rincian Tagihan / Jurnal Stok / Jurnal Keuangan*), karena pengguna kehilangan akses cepat ke dokumen & tombol aksi utama.
   - `PurchaseDetailPane` dirender di dalam `FullScreenModal` (`inModal={true}`, `desktopSize="lg"`) sehingga:
     - Tombol Back perangkat/browser otomatis menutup detail kembali ke daftar (LIFO).
     - Tidak ada *nested scroll* di dalam `FullScreenModal` (`inModal` menonaktifkan `max-h-[...]` & `overflow-y-auto` internal).
     - Tombol `Jurnal & Riwayat` di header/menu membuka `PurchaseDetailModal` sebagai modal bertumpuk di atasnya (pastikan `PurchaseDetailModal` dirender setelah `FullScreenModal` detail di JSX).
     - Modal aksi sekunder (`RecordPaymentModal`, `ReceiveGoodsModal`, `ReturnGoodsModal`) wajib memakai `z-[1100]` (di atas `FullScreenModal` `z-[1000]`) dan mendaftarkan `useModalBackHandler` agar tidak tertutup oleh modal detail di mobile/tablet.

3. **Tabel Item & Ringkasan Pajak (`PurchaseDetailPane`):**
   - Tabel item dibungkus `overflow-x-auto` (`min-w-[420px]`) dengan kolom: `Barang` (menampilkan badge `Jasa` bila `!is_physical` dan badge pajak item dari pencocokan `tax_ids` terhadap `tax_lines`), `Qty`, `Harga`, `Diskon`, dan `Jumlah` bersih (`Math.max(0, Math.round(qty * price) - Math.round(discount || 0))`).
   - Bagian bawah ringkasan (`w-full sm:w-72 xl:w-80`) menggunakan `extractPurchaseTaxSummary(purchase)` dari `@/lib/taxEngine` untuk menampilkan `Subtotal`, `Diskon`, `Biaya Tambahan`, `DPP (Dasar Pengenaan Pajak)`, rincian per jenis pajak (`PKP` / `Non-PKP` / `Potong`, `Inkl.` / `+` / `-`), baris `Potongan Retur` (`-Rp ...` jika `returned_payable_amount > 0`), dan info `Retur (Refund / Kredit)` (jika `returned_total_amount > returned_payable_amount`) tanpa mengubah `Sisa Tagihan` (`gl_payable_balance`).

4. **Daftar Pembayaran Gaya Odoo & Zoho (`purchase_payments`) & Riwayat Retur (`purchase_returns`):**
   - Saat transaksi dipilih (`selectedId`), komponen memuat `purchase_payments` dan `purchase_returns` (dengan L1/L2 cache `su_purchases_v2_payments_*` & `su_purchases_v2_returns_*`) secara paralel dan menyegarkannya ulang saat pembayaran/retur dibuat atau di-void.
   - **Status Retur (`getPurchaseReturnStatus`):** Menampilkan badge rose **`Diretur Penuh`** (`returned_total_amount >= grand_total - other_fees - 1`) atau **`Diretur Sebagian`** berdampingan dengan badge status utama di tabel, kartu Split View kiri, kartu mobile, dan header `PurchaseDetailPane`; aman untuk data lama (`null`/`undefined`/`0` -> `'none'`). Tersedia pula filter tampilan **`Ada Retur`** (`view=returned`).
   - **Gaya Odoo (Pembayaran):** Di blok ringkasan bawah (antara `Total` dan `Sisa Tagihan`), setiap pembayaran aktif (`status !== 'void'`) ditampilkan sebagai baris `✓ Dibayar <tanggal> • (<kode>) <nama akun>` beserta nominalnya.
   - **Gaya Zoho (Pembayaran & Retur):** Di bawah dokumen tagihan, ditampilkan kartu tabel **Daftar Pembayaran** dan kartu tabel **Riwayat Retur** (hanya muncul bila `returns.length > 0 || retStatus.level !== 'none'` agar tidak ada *layout flash* pada pembelian normal).

5. **0ms Edit Form Hydration & Zoho/Xero Combobox (`PurchaseForm.tsx`):**
   - Halaman Edit (`/purchases/[id]/edit`) melakukan hidrasi instan **0ms** dari `findCachedPurchaseById()` (`purchaseCache.ts`) dan `getCachedPurchaseProducts()` (dengan fallback ke `su_pos_cat_v2_${businessId}`), lalu menyinkronkan data terbaru lewat `GET /api/purchases?id=...&slim=1&business_id=...` di latar belakang (*SWR*) tanpa menimpa ketikan pengguna (`hasUserEditedRef`).
   - `ProductSelectCombobox` (dibagi dengan modul Invoice) dan `SupplierSelectCombobox` memakai `useComboboxNavigation` (`hooks/useComboboxNavigation.ts`) untuk navigasi panah `↑/↓/Enter/Esc`, portal, DOM windowing 50 item, *capture-phase outside click*, dan tipografi Zoho/Xero tanpa emoji. Lihat skill `zero-latency-ux`.

