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

