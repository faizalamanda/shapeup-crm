# Purchase List Split View, Mobile/Tablet UX & Payment Breakdown

## Ringkasan Arsitektur UI (`app/purchases/page.tsx`)

Halaman daftar pembelian menggunakan pola **Zoho/Odoo-style Master-Detail** dengan perilaku responsif berikut:

1. **Desktop (`>= 1024px`):**
   - Mengklik baris pada tabel membuka **Split View** (`grid-cols-[360px_minmax(0,1fr)]`) dengan `PurchaseDetailPane` di sisi kanan.
   - Karena topbar global di `app/layout.tsx` memiliki tinggi `52px` (`position: sticky; top: 0; z-index: 40`), panel `PurchaseDetailPane` **WAJIB** menggunakan `sticky top-[68px] z-20` (bukan `top-4`) dan kontainer gulir internal `max-h-[calc(100vh-7.5rem)] overflow-y-auto` agar baris tombol aksi (`Edit`, `Terima Barang`, `Catat Pembayaran`, `Duplikat`, `Jurnal & Riwayat`, `Void`) tidak tertutup topbar saat halaman di-scroll.

2. **Mobile & Tablet (`< 1024px`):**
   - Mengklik baris **tidak boleh** langsung membuka `PurchaseDetailModal` (modal tab *Rincian Tagihan / Jurnal Stok / Jurnal Keuangan*), karena pengguna kehilangan akses cepat ke dokumen & tombol aksi utama.
   - `PurchaseDetailPane` dirender di dalam `FullScreenModal` (`inModal={true}`, `desktopSize="lg"`) sehingga:
     - Tombol Back perangkat/browser otomatis menutup detail kembali ke daftar (LIFO).
     - Tidak ada *nested scroll* di dalam `FullScreenModal` (`inModal` menonaktifkan `max-h-[...]` & `overflow-y-auto` internal).
     - Tombol `Jurnal & Riwayat` di toolbar membuka `PurchaseDetailModal` sebagai modal bertumpuk di atasnya (pastikan `PurchaseDetailModal` dirender setelah `FullScreenModal` detail di JSX).
     - Modal aksi sekunder (`RecordPaymentModal`, `ReceiveGoodsModal`) wajib memakai `z-[1100]` (di atas `FullScreenModal` `z-[1000]`) dan mendaftarkan `useModalBackHandler` agar tidak tertutup oleh modal detail di mobile/tablet.

3. **Tabel Item & Ringkasan Pajak (`PurchaseDetailPane`):**
   - Tabel item dibungkus `overflow-x-auto` (`min-w-[460px]`) dengan kolom: `Barang` (menampilkan badge `Jasa` bila `!is_physical` dan badge pajak item dari pencocokan `tax_ids` terhadap `tax_lines`), `Qty`, `Harga`, `Diskon`, dan `Jumlah` bersih (`Math.max(0, Math.round(qty * price) - Math.round(discount || 0))`).
   - Bagian bawah ringkasan menggunakan `extractPurchaseTaxSummary(purchase)` dari `@/lib/taxEngine` untuk menampilkan `Subtotal`, `Diskon`, `Biaya Tambahan`, `DPP (Dasar Pengenaan Pajak)`, dan rincian per jenis pajak (`PKP` / `Non-PKP` / `Potong`, `Inkl.` / `+` / `-`).

4. **Daftar Pembayaran Gaya Odoo & Zoho (`purchase_payments`):**
   - Saat transaksi dipilih (`selectedId`), komponen mengambil baris `purchase_payments` (dan memperbarui ulang saat `RecordPaymentModal` selesai lewat `paymentRefreshKey`).
   - **Gaya Odoo:** Di blok ringkasan bawah (antara `Total` dan `Sisa Tagihan`), setiap pembayaran aktif (`status !== 'void'`) ditampilkan sebagai baris `✓ Dibayar <tanggal> • (<kode>) <nama akun>` beserta nominalnya.
   - **Gaya Zoho:** Di bawah dokumen tagihan, ditampilkan kartu tabel **Daftar Pembayaran** (Tanggal, Kas / Bank, Catatan, Jumlah, penanda `Void` dicoret, dan tombol cepat `+ Catat Pembayaran`).

5. **0ms Edit Form Hydration & Zoho/Xero Combobox (`PurchaseForm.tsx`):**
   - Halaman Edit (`/purchases/[id]/edit`) melakukan hidrasi instan **0ms** dari `findCachedPurchaseById()` (`purchaseCache.ts`) dan `getCachedPurchaseProducts()` (dengan fallback ke `su_pos_cat_v2_${businessId}`), lalu menyinkronkan data terbaru lewat `GET /api/purchases?id=...&slim=1&business_id=...` di latar belakang (*SWR*) tanpa menimpa ketikan pengguna (`hasUserEditedRef`).
   - `ProductSelectCombobox` (dibagi dengan modul Invoice) dan `SupplierSelectCombobox` memakai `useComboboxNavigation` (`hooks/useComboboxNavigation.ts`) untuk navigasi panah `↑/↓/Enter/Esc`, portal, DOM windowing 50 item, *capture-phase outside click*, dan tipografi Zoho/Xero tanpa emoji. Lihat skill `zero-latency-ux`.

