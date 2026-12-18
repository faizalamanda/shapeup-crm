# Unified POS Layanan Nota Modal, Payment Breakdown & Settlement Receipt Architecture

## 1. Problem Statement & Root Cause Analysis

1. **Duplikasi Modal Hub vs Workspace:**
   `POSHub.tsx` dan `POSWorkspace.tsx` sebelumnya masing-masing me-mount instance `<OrderHistoryModal>` dan `<POSOrderDetailModal>` sendiri-sendiri, sementara tombol cetak ulang di `ShiftDetailModal` (`handleDirectPrintOrder`) memanggil `buildReceiptDataFromOrder` tanpa mengirim `payments`, `loyaltyInfo`, maupun piutang nota lain.
2. **Bug Struk Pelunasan & Split Payment (`Math.max` / Ambil Terakhir):**
   `buildReceiptDataFromOrder()` sebelumnya hanya mencari 1 pembayaran tunai paling akhir (`reverse().find(...)`) dan mengambil `Math.max(sliceCashRec, raw.cash_received)`. Akibatnya, nota split/cicilan (mis. Transfer Rp 10.000.000 + Tunai Rp 1.554.000) tercetak keliru seolah `Metode Bayar: CASH`, `Bayar Tunai: 10.000.000`, `STATUS: LUNAS`.
3. **Hilangnya Nama Akun COA, Loyalty & Piutang Nota Lain:**
   - `OrderHistoryModal.tsx` tidak mengikutkan `customer_id` pada `.select(...)` `orders`, sehingga `POSOrderDetailModal` tidak dapat mengambil poin loyalty maupun piutang nota lain milik pelanggan tersebut.
   - `POSOrderDetailModal.tsx` belum men-join `accounts` pada `order_payments`.
4. **UX Penutupan Modal & Full-List Refetch:**
   - Memilih nota menutup `OrderHistoryModal`, sehingga menutup `POSOrderDetailModal` langsung melempar kasir keluar dari Layanan Nota.
   - Refetch seluruh 100 baris daftar nota setelah pelunasan membuat scroll/filter melompat.

---

## 2. Implemented Architecture

### 2.1 Single Unified Modal & Targeted Row Patching
- **`app/pos/POSContainer.tsx`:** Menyimpan 1 instance `<OrderHistoryModal>` + `<POSOrderDetailModal>` untuk Hub dan Workspace, dengan guard `prevBusinessIdRef` yang mereset modal saat berpindah unit bisnis.
- **Preserved Modal Stack:** `onSelectOrder` di `OrderHistoryModal` tidak menutup daftar nota di belakangnya; tombol tutup/Back menutup `POSOrderDetailModal` terlebih dahulu secara LIFO.
- **Targeted In-Place Row Patching (`patchedOrder`):**
  - Pelunasan, void pembayaran, dan refund mengirim patch `{ id, amount_paid, payment_status, status }` dan langsung memperbarui 1 baris terkait di memori + `sessionStorage` (`0ms`).
  - Retur/tukar barang mengirim `{ id, _needsSingleRowRefresh: true }` agar hanya 1 baris nota tersebut yang diambil ulang dari Supabase.

### 2.2 `paymentLines`, Bukti Pelunasan Ringkas & Piutang Nota Lain
- **`lib/pos/receiptDataBuilder.ts` & `lib/pos/printerAdapter.ts`:**
  - `ReceiptData` diperluas dengan `paymentLines?: ReceiptPaymentLine[]`, `otherUnpaidOrders?: CustomerOtherDebtItem[]`, dan `hideItemsSection?: boolean` dengan paritas penuh antara HTML (`generateReceiptHtml`) dan Bluetooth ESC/POS (`encodeReceiptToEscPos`), tetap *zero-bold* (anti-bleed).
  - `buildReceiptDataFromOrder` mengecualikan baris pembayaran yang di-`void`, memakai label akun COA (`account.name`), menyertakan tanggal singkat `DD/MM` saat multi-bayar/mode ringkas, serta mempertahankan `options.cashReceived`/`options.changeAmount` agregat pada checkout gabungan piutang lama (*FIFO Waterfall*).
- **`app/pos/components/POSOrderDetailModal.tsx` & `ReceiptPreviewModal.tsx`:**
  - Selesai pelunasan otomatis membuka `ReceiptPreviewModal` dalam mode **`Bukti Pelunasan (Ringkas)`** (tanpa daftar item) dengan switcher 1-klik (`receiptModeToggle`) ke **`Nota Lengkap (Dengan Item)`**.
  - Piutang nota lain diambil via `/api/pos/customer-receivables` (otomatis mengecualikan Walk-in/Guest) dengan guard `isUuid()` untuk keamanan nota offline (`offline-...`), lalu dicetak pada blok `INFO PIUTANG PELANGGAN` (maksimal 5 `#order_number` + `+N nota lainnya` + `TOTAL SISA PIUTANG`).

---

## 3. Penarikan Piutang Tanpa Batas 100 Baris & Pencarian Server-Side (`Zero Silent Truncation`)

### Akar Masalah
1. `OrderHistoryModal.tsx` sebelumnya hanya mengeksekusi 1 query `.eq('source_platform', 'POS').order('created_at', { ascending: false }).limit(100)`, sementara `GET /api/pos/shifts?mode=shift_details` menarik seluruh order milik `shift_id` tanpa batas 100 baris dan tanpa filter `source_platform = 'POS'`.
2. Akibatnya, nota piutang/cicilan dari shift sebelumnya yang posisinya sudah tergeser ke urutan `> 100` tidak ikut ter-fetch, sehingga muncul di Shift tetapi **hilang** dari tab `Belum Lunas` maupun hasil pencarian di Layanan Nota POS.

### Solusi yang Diterapkan (`OrderHistoryModal.tsx`)
1. **Parallel Fetch + Unbounded Active Receivables:**
   - Menjalankan `Promise.all` antara 100 order terbaru dan seluruh order belum lunas aktif menggunakan `fetchAllSupabaseRows()` (`lib/chunkedQueryHelper.ts`) dengan tie-breaker `.order('id', { ascending: true })`.
   - Cakupan diselaraskan dengan Shift: `.or('source_platform.eq.POS,shift_id.not.is.null')`.
   - Filter piutang menggunakan `.neq('status', 'cancelled').or('payment_status.in.(unpaid,partial),payment_status.is.null')` agar baris dengan `payment_status IS NULL` tetap tertangkap (menghindari jebakan `NULL != 'paid'` di SQL).
2. **Debounced Server-Side Search Fallback (300ms):**
   - Jika kasir mengetik minimal 2 karakter, pencarian ikut menembak `customers` (`name`/`phone`) dan `orders` (`order_number`, `printed_order_number`, `reconciled_from_number`) dengan sanitasi karakter `,` dan `()` sebelum digabungkan ke hasil lokal.
3. **SWR Cache Hydration & Multi-Tenant Refund:**
   - Menghidrasi langsung dari `readOrderHistoryCache(businessId)` saat modal dibuka (`0ms`) sebelum refresh background, serta menyertakan `business_id` dan header `x-business-id` pada `handleRefund`.
   - Select kolom dan pemetaan disatukan ke `POS_ORDER_SELECT` dan `mapServerOrderRow()`.

