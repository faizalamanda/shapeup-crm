# Jurnal Arsitektur & Basis Pengetahuan: *End-to-End POS Keyboard `Enter` Flow & Print Iframe Focus Recovery*

---

## 1. Latar Belakang & Akar Masalah (*Problem Statement*)

Untuk mendukung operasional kasir ritel/F&B berkecepatan tinggi berbasis keyboard dan barcode scanner tanpa perlu mengklik tombol layar berulang kali, seluruh siklus checkout POS harus berjalan mulus dengan tombol `Enter` (`Enter` & `NumpadEnter`):
`Keranjang (POSWorkspace) → Pembayaran (CashPaymentModal) → Cetak Struk (PaymentSuccessView) → Kembali ke POSWorkspace`.

Pada audit implementasi sebelumnya ditemukan 3 celah utama:

1. **Tahap 1 (`POSWorkspace.tsx`) belum terhubung ke Pembayaran:**
   - Tombol `Enter` pada kolom pencarian (`searchInputRef`) dan listener global hanya memproses scan barcode/SKU. Ketika input pencarian kosong (`""`) atau kasir menekan `Enter` setelah memilih item via klik/tap, tidak ada aksi lanjutan menuju modal pembayaran.
   - Modal eksternal yang di-mount oleh `POSContainer.tsx` (`OrderHistoryModal` & `POSOrderDetailModal`) belum masuk ke kalkulasi `isAnyModalOpen` milik `POSWorkspace.tsx`.
2. **Tahap 2 (`CashPaymentModal.tsx`) gagal mengeksekusi `Validate` via `Enter`:**
   - Listener `window.addEventListener('keydown', ...)` memanggil `handleConfirm()` secara langsung tanpa `ref` dan tanpa memasukkannya ke dependency array (*stale closure*), sehingga `Enter` mengeksekusi fungsi lama/basi.
   - Guard `if (e.target instanceof HTMLInputElement && e.target.type === 'text') return` memblokir `Enter` secara penuh di kolom `No. Ref / Approval` maupun bila fokus tertinggal di input belakang modal.
   - State sub-modal (`isSplitBillOpen`, `isReceiptDetailsOpen`, `isAmountModalOpen`) tidak ikut di-reset saat modal pembayaran dibuka ulang, dan `handleConfirm` belum memiliki guard sinkronus `isSubmittingRef`.
3. **Tahap 3 (`PaymentSuccessView.tsx` & `printerAdapter.ts`) kehilangan tombol `Enter` setelah cetak struk:**
   - `printReceiptViaIframe()` dan `testPrintStationTicket()` memanggil `iframe.contentWindow.focus()` sebelum `iframe.contentWindow.print()`. Setelah dialog print ditutup, fokus keyboard browser tertinggal di dalam hidden `<iframe>` (`#pos-thermal-print-iframe` / `#pos-station-test-print-iframe`).
   - Karena event `keydown` di dalam `<iframe>` tidak pernah melakukan *bubbling* ke parent `window`, menekan `Enter` setelah cetak struk (termasuk saat *Auto-Print* aktif) tidak pernah menutup `PaymentSuccessView` untuk kembali ke `POSWorkspace`.

---

## 2. Arsitektur Solusi & Peta Modul

| Komponen / Modul | Peran & Perubahan Arsitektur |
| :--- | :--- |
| [`app/pos/POSContainer.tsx`](file:///home/faiz-jazuli/shapeup-crm/app/pos/POSContainer.tsx) | Mengirim `hasExternalModalOpen={isOrderHistoryOpen \|\| Boolean(selectedOrderForDetail)}` ke `POSWorkspace` agar shortcut `Enter` dan HID scanner terkunci saat modal Layanan Nota / Detail Nota aktif. |
| [`app/pos/components/POSWorkspace.tsx`](file:///home/faiz-jazuli/shapeup-crm/app/pos/components/POSWorkspace.tsx) | Mengekstrak logika tombol **Bayar** ke `handleOpenPayment()`, menghubungkan `Enter` / `NumpadEnter` pada `searchInputRef` (hanya saat `searchQuery.trim() === ''`) dan global `keydown` (saat bebas modal, bukan HID scanner burst, melewati cooldown `350ms` pasca-scan `lastBarcodeSubmitAtRef`, dan tab `keypad` kosong). |
| [`app/pos/components/CashPaymentModal.tsx`](file:///home/faiz-jazuli/shapeup-crm/app/pos/components/CashPaymentModal.tsx) | Menggunakan `handleConfirmRef` & `handleToggleTenderRef` untuk mengeliminasi *stale closure*, menambah `isSubmittingRef`, guard `e.repeat` + *grace window* `250ms` (`openedAtRef`), reset sub-modal di dalam `prevIsOpenRef`, dukungan `NumpadEnter`, serta `Enter` dari kolom `No. Ref / Approval`. |
| [`lib/pos/printerAdapter.ts`](file:///home/faiz-jazuli/shapeup-crm/lib/pos/printerAdapter.ts) | Menambahkan `restoreParentFocus` (`iframe?.blur()` + `window.focus()`) lewat listener `afterprint`, pasca-`print()`, dan fallback `150ms` pada `printReceiptViaIframe()` dan `testPrintStationTicket()`. |
| [`app/pos/components/PaymentSuccessView.tsx`](file:///home/faiz-jazuli/shapeup-crm/app/pos/components/PaymentSuccessView.tsx) | Menambahkan `restoreCompletionFocus()` (`containerRef`, `newSaleBtnRef`, dan listener `window` `focus` untuk merebut balik fokus dari `IFRAME`), memakai `onCloseRef`/`hasPrintedRef`/`isVoidingRef`, guard `e.repeat` + *grace window* `250ms` pasca-buka/pasca-cetak, serta `NumpadEnter`. |

---

## 3. Pagar Pengaman & Invarian Kepatuhan (*Zero Regression*)

1. **Prioritas Barcode Scanner & Cooldown `350ms` (`pos-fast-barcode-scan-and-stock-guard.md`):**
   - `Enter` di `searchInputRef` tetap menjalankan `handleBarcodeOrSkuSubmit()` selama `searchQuery.trim().length > 0` (mendukung SKU `0ms`, server search fallback, dan nomor nota `POS-...`).
   - Jeda `350ms` setelah setiap submit/match barcode mencegah hardware scanner yang mengirim suffix ganda (`CR+LF`) melompat langsung ke modal pembayaran setelah memindai produk pertama.
2. **Strict Session Gating, Stock Guard & Price Guard (`pos-session-ledger` Bab 1.1 & 28.2):**
   - Shortcut `Enter` memanggil `handleOpenPayment()` yang sama persis dengan klik tombol **Bayar**: memeriksa `!activeShift` (membuka `ShiftModal`) dan menjalankan `validateCartGuards()` sebelum membuka `CashPaymentModal`.
3. **Proteksi Lintas-Tahap (`250ms` Grace Window & `e.repeat`):**
   - Mencegah 1 ketukan `Enter` panjang (`e.repeat`) atau ketukan cepat menembus beberapa tahap sekaligus (misal `Enter` buka payment langsung memvalidasi pembayaran, atau `Enter` tutup dialog print langsung menutup layar kembalian sebelum kasir sempat melihat uang kembalian).
   - `e.preventDefault()` selalu dipanggil di awal cabang `Enter` sebelum pengecekan grace window agar fokus pada elemen `<button>` (seperti `+ Transaksi Baru`) tidak menjalankan klik ganda bawaan browser.
4. **Invarian Modal & Anti-Clipping Tablet (`mobile-modal-ux` & `pos-workspace-responsive-ux`):**
   - `prevIsOpenRef` di `CashPaymentModal.tsx` tetap menjadi satu-satunya penjaga reset saat transisi buka; tidak ada penambahan dependensi mutable.
   - Seluruh `useRef`/`useEffect`/`useCallback` di `CashPaymentModal.tsx` dan `PaymentSuccessView.tsx` tetap dideklarasikan sebelum conditional `return null`.
   - Dependency array `useEffect` inisialisasi/auto-print di `PaymentSuccessView.tsx` (`[isOpen, receipt, checkoutKey, isSyncingOrderNumber, posMode.enableProductionTickets]`) **tidak diubah** agar state `hasPrinted` tidak pernah ter-reset dan auto-print tidak tercetak ganda.
   - Tombol **Bayar** di panel keranjang tidak ditambah badge teks ekstra agar lebar panel tablet (`280px`) tetap bebas *clipping*.
   - HTML cetak (`generateReceiptHtml`), Epson LX-310 (`4.2mm` top margin & anti-dither), BLE 4KB flow control, dan Android SPP Bridge tidak tersentuh.

---

## 4. Checklist Verifikasi Pasca-Modifikasi

1. Keranjang berisi item (`searchQuery` kosong) → tekan `Enter` (atau `NumpadEnter`) → membuka `ShiftModal` jika belum buka shift, atau `CashPaymentModal` jika shift aktif & `validateCartGuards()` lolos.
2. Scan barcode SKU atau ketik SKU di kolom pencarian lalu tekan `Enter` → item tetap masuk ke keranjang tanpa membuka `CashPaymentModal`, dan tidak terpental ke pembayaran jika scanner mengirim double `Enter` dalam `< 350ms`.
3. Saat `OrderHistoryModal`, `POSOrderDetailModal`, `isCustomerDropdownOpen`, atau modal lain terbuka → menekan `Enter` di belakang modal tidak memicu pembayaran.
4. Di `CashPaymentModal` → menunggu `>= 250ms` lalu menekan `Enter` (baik di canvas utama maupun setelah mengisi `No. Ref / Approval`) → memproses pembayaran dan berpindah ke `PaymentSuccessView` (tetap mendukung Split Bill, Split Tender, dan `Alt+1..9`).
5. Di `PaymentSuccessView` → `Enter` pertama mencetak struk; setelah dialog print ditutup (fokus kembali dari iframe), `Enter` berikutnya langsung menutup `PaymentSuccessView` dan kembali ke `POSWorkspace` siap untuk transaksi baru.
6. `npx tsc --noEmit` lulus tanpa error.

