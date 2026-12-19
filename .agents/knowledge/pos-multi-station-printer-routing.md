# Jurnal Arsitektur & Basis Pengetahuan: *Multi-Station Printer Routing & Moka/Zoho POS Printer Settings*

---

## 1. Latar Belakang & Akar Masalah (*5W Root Cause*)

Pada outlet F&B / multi-stasiun yang memakai lebih dari satu printer (misal: Printer Kasir Bluetooth/USB, Printer Dapur LAN/Bluetooth, Printer Bar USB/Bluetooth), tiket stasiun produksi gagal tercetak ke printer masing-masing karena 3 celah:

1. **`shapeup_pos_cat_map` tidak pernah ditulis ke `localStorage`:**
   - `buildKitchenTicketsFromItems()` di [`lib/pos/kitchenTicketBuilder.ts`](file:///home/faiz-jazuli/shapeup-crm/lib/pos/kitchenTicketBuilder.ts) mensyaratkan `shapeup_pos_stations` **dan** `shapeup_pos_cat_map` agar routing modular per stasiun aktif. Sebelumnya hanya `shapeup_pos_stations` yang disimpan, sehingga tiket selalu jatuh ke fallback statis (`kitchen` & `bar` tanpa target printer).
2. **`kitchenPrinterDispatcher.ts` hanya menangani `bluetooth` & iframe `system`:**
   - Koneksi **`lan`** (`lanIp:9100`) dan **`system`** dengan `agentPrinterName` (printer USB spesifik di PC via Local Print Agent) dilewati dan jatuh ke dialog browser `window.print()`.
3. **Resolusi `DevicePrinterRegistry` & UI terpecah:**
   - Detail hardware lokal (`lanIp`, `lanPort`, `agentPrinterName`, MAC `address` Bluetooth) tersimpan di `DevicePrinterEntry` (`localStorage`), namun tidak di-resolve oleh dispatcher saat mencetak `KitchenTicketData`.
   - Pengaturan terpecah antara `PrinterListTab` dan `ProductionStationsModal` serta modal `SettingsModal` di mobile belum full-screen drill-down.

---

## 2. Arsitektur Solusi & Peta Modul

| Modul / File | Peran & Perubahan |
| :--- | :--- |
| [`lib/pos/productionRoutingService.ts`](file:///home/faiz-jazuli/shapeup-crm/lib/pos/productionRoutingService.ts) | Menambahkan `syncProductionStationCache(stations, categories)` untuk menulis `shapeup_pos_stations` dan `shapeup_pos_cat_map` secara atomik ke `localStorage`. |
| [`lib/pos/kitchenPrinterDispatcher.ts`](file:///home/faiz-jazuli/shapeup-crm/lib/pos/kitchenPrinterDispatcher.ts) | Menambahkan `resolveLocalPrinterForTicket()` (matching by `stationIds`, `printerDeviceId`/`address`, `printerName`) serta dukungan penuh transport `lan` (`printViaLocalAgent`), `bluetooth` (target `address`/`name` via `bluetoothPool` & Android SPP), dan `system` (`agentPrinterName` fallback iframe). |
| [`lib/pos/kitchenTicketBuilder.ts`](file:///home/faiz-jazuli/shapeup-crm/lib/pos/kitchenTicketBuilder.ts) | Menambahkan field opsional `printerLanIp`, `printerLanPort`, `agentPrinterName` pada `KitchenTicketData`. |
| [`app/pos/components/POSWorkspace.tsx`](file:///home/faiz-jazuli/shapeup-crm/app/pos/components/POSWorkspace.tsx) | Menjalankan background sync `/api/pos/stations` saat workspace mount/ganti bisnis agar cache stasiun & kategori selalu terisi sebelum transaksi. |
| [`app/pos/components/ReceiptSettingsModal.tsx`](file:///home/faiz-jazuli/shapeup-crm/app/pos/components/ReceiptSettingsModal.tsx) & [`app/pos/components/POSPrinterProductionManager.tsx`](file:///home/faiz-jazuli/shapeup-crm/app/pos/components/POSPrinterProductionManager.tsx) | Memanggil `syncProductionStationCache()` setiap kali data stasiun dimuat. |
| [`app/pos/components/PrinterListTab.tsx`](file:///home/faiz-jazuli/shapeup-crm/app/pos/components/PrinterListTab.tsx) | Alur 3 langkah Moka POS dengan tampilan Zoho/Xero, kategori eksklusif per printer stasiun, tombol mobile `min-h-[40px]`, dan `handleTestPrint` Bluetooth yang menargetkan `printer.address` + `printer.name`. |
| [`components/SettingsModal.tsx`](file:///home/faiz-jazuli/shapeup-crm/components/SettingsModal.tsx) | Mobile (`< 768px`): full-screen `100dvh` grouped list drill-down dengan `‹ Menu` & `useModalBackHandler` LIFO. Tablet/Desktop (`>= 768px`): *master-detail* kiri-kanan bergaya Zoho/Xero. |

---

## 3. Invarian Backward Compatibility & Anti-Regresi (Zero Regression)

1. **Kunci `localStorage` Lama Tidak Diubah:** `shapeup_pos_receipt_settings`, `shapeup_pos_kitchen_settings`, `shapeup_pos_bt_id`, `shapeup_pos_bt_name`, dan `shapeup_pos_device_printers_v1_<deviceId>` tetap dipertahankan 100%.
2. **Fallback 1 Printer:** Stasiun dengan `printer_connection_type === 'same_as_cashier'` tetap memakai koneksi kasir default (`connectionType || getStoredReceiptSettings().connectionType`).
3. **Kompatibilitas `SettingsModal`:** Properti baru pada `SettingsModalTab` (`group`, `subtitle`, `badge`) bersifat opsional sehingga pemanggil lain (`/settings/integrations`, `SalaryFormModal`) tetap berjalan normal.
4. **Unified Settings & Anti Flip-Flop Mode POS:**
   - Tombol pengaturan di header `POSHub` menggunakan ikon gear tunggal (`⚙️ Pengaturan`) yang membuka `ReceiptSettingsModal` terpadu (tanpa modal bersarang `ProductionStationsModal`).
   - Mode POS (`Ritel & Fashion` vs `Resto, Kafe & F&B`) berada langsung di tab `Printer & Stasiun`, disinkronkan dengan header `x-business-id` ke `/api/pos/stations`, dan menyiarkan event `shapeup:pos-mode-changed` ke `POSWorkspace` dan `PaymentSuccessView`.
5. **Isolasi `orderNote` vs `footerNote` & Word-Boundary `extractTableNumber`:**
   - `PaymentSuccessView.tsx` hanya meneruskan `receipt.orderNote` (dilarang fallback ke `receipt.note` yang berisi `footerNote` toko) agar catatan footer tidak tercetak sebagai `CATATAN KHUSUS PESANAN` di tiket dapur.
   - `extractTableNumber()` di `lib/pos/kitchenTicketBuilder.ts` wajib memakai word boundary (`\b(?:meja|table)\b...`) agar kata biasa seperti `"dikembalikan"` tidak pernah terdeteksi sebagai `"MEJA BALIKAN"`.
   - `handlePrintKitchen()` wajib memeriksa `posMode.enableProductionTickets` agar mode Ritel tidak pernah mencetak tiket dapur.
6. **Android APK 3-Path Discovery & Zero-Regression Shared Printer Support:**
   - `public/downloads/shapeup-print-agent.mjs` listen di `0.0.0.0:19191` agar PC Agent tetap bekerja lokal di `127.0.0.1:19191` sekaligus melayani tablet/HP APK via WiFi.
   - `android-pos-app/.../PrinterBridge.kt` (`scanLanPrinters`, `printLan`, `printViaAgentLan`, `printSystemHtml`):
     - `scanLanPrinters()` menggabungkan **NSD/mDNS** (`_pdl-datastream._tcp.`, `_ipp._tcp.`), **TCP port `9100`**, dan **PC Print Agent port `19191`** (`GET /printers`) sehingga printer LAN, mDNS, maupun printer USB/Sharing PC terdeteksi otomatis.
     - `printViaAgentLan()` mencetak silent ke printer sharing/USB PC lewat WiFi tanpa dialog.
     - `printSystemHtml()` membuka `android.print.PrintManager` (sama seperti Chrome Android) untuk printer sharing / Mopria / IPP umum tanpa PC Agent.
   - `DevicePrinterEntry`, `ReceiptData`, dan `KitchenTicketData` hanya menambah field opsional (`agentUrl?`, `useAndroidSystemPrint?`). Pengguna lama (Bluetooth APK / Desktop USB / LAN) tidak terdampak sama sekali.
7. **Preservasi `category_id`, Prioritas `roles.kitchenTicket`, Single-Pane Drill-Down (Maks. 2 Kolom), & Panduan Service Print Agent (`PrinterListTab` & `ProductionStationsTab`):**
   - `ReceiptItem` di [`lib/pos/printerAdapter.ts`](file:///home/faiz-jazuli/shapeup-crm/lib/pos/printerAdapter.ts) membawa `category_id?: string | null` dari [`POSWorkspace.tsx`](file:///home/faiz-jazuli/shapeup-crm/app/pos/components/POSWorkspace.tsx) dan [`receiptDataBuilder.ts`](file:///home/faiz-jazuli/shapeup-crm/lib/pos/receiptDataBuilder.ts) agar routing kategori ke printer dapur setelah checkout (`PaymentSuccessView`) tidak kehilangan kategori produk.
   - `resolveLocalPrinterForTicket()` di [`lib/pos/kitchenPrinterDispatcher.ts`](file:///home/faiz-jazuli/shapeup-crm/lib/pos/kitchenPrinterDispatcher.ts) memprioritaskan printer dengan `roles.kitchenTicket === true` (dan menghormati `connectionType` aslinya, mis. `bluetooth`) sebelum fallback ke printer kasir (`roles.receipt`), sambil tetap menjaga fallback 1-printer untuk pengguna lama.
   - [`app/pos/components/PrinterListTab.tsx`](file:///home/faiz-jazuli/shapeup-crm/app/pos/components/PrinterListTab.tsx) dan [`app/pos/components/ProductionStationsTab.tsx`](file:///home/faiz-jazuli/shapeup-crm/app/pos/components/ProductionStationsTab.tsx) wajib menggunakan *single-pane drill-down* penuh di sisi kanan `SettingsModal` (tidak boleh membagi lagi menjadi `grid-cols-12` 3 tingkat pada desktop/tablet). Tampilan awal selalu daftar penuh; saat item atau tombol **+ Tambah** diklik, panel kanan berpindah penuh ke Detail/Tambah dengan tombol `‹ Daftar Printer` / `‹ Daftar Stasiun` dan `useModalBackHandler(activePane !== 'list', ...)` LIFO.
   - **Akses Tutorial Print Agent USB/PC Selalu Terlihat:** Banner status service di `PrinterListTab.tsx` wajib memisahkan tombol **Panduan** dan **Cek Ulang** (aktif baik saat `agentOnline` maupun offline). Pada alur **Tambah Printer → USB / PC**, tautan **Panduan Aktivasi Service PC** wajib selalu tampil (bukan hanya saat 0 printer terdeteksi), dan isi panduan mencantumkan prasyarat **Node.js**, perintah `systemctl --user status shapeup-print-agent.service` (Ubuntu), serta catatan **Windows Defender Firewall → Allow access**.
8. **Preservasi Konfigurasi Printer Perangkat saat Logout / Login Ulang (`UserContext.tsx`):**
   - Tiga jalur pembersihan `localStorage` di [`components/UserContext.tsx`](file:///home/faiz-jazuli/shapeup-crm/components/UserContext.tsx) (`loadProfileAndBusinesses`, `clearCachedUserData`, `handleLogout`) sebelumnya menghapus seluruh prefix `shapeup_*`, sehingga setingan printer & pairing Bluetooth ikut hilang saat logout atau ganti kasir di device yang sama.
   - Kini wajib diproteksi oleh `isPreservedDeviceLocalKey(key)` yang mengecualikan `shapeup_pos_printer_device_id`, `shapeup_pos_device_printers_v1_*`, `shapeup_pos_bt_*`, `shapeup_pos_receipt_settings`, `shapeup_pos_kitchen_settings`, `shapeup_pos_device_tag_v1`, `shapeup_pos_local_seq_v2_*`, `shapeup_pos_offline_seq_v1_*`, dan `shapeup_pos_outbox_mirror_v1_*`.
   - Token auth (`sb-*`), cache user/bisnis (`su_*`, `cache_*`), serta cache routing bisnis (`shapeup_pos_stations`, `shapeup_pos_cat_map`, `shapeup_pos_mode`) tetap dibersihkan agar tidak terjadi kebocoran sesi antar akun.

