---
name: pos-session-ledger
description: Arsitektur Sesi Kasir POS, Rekonsiliasi Kas Laci (Floating Drawer), Multi-Tender Split Payment, Cicilan/DP, dan Append-Only Void/Refund Ledger. Gunakan skill ini saat mengembangkan atau memodifikasi modul kasir POS dan tabel order_payments.
---

# POS Session & Financial Ledger Architecture (World-Class Standard)

Dokumen skill ini menetapkan arsitektur standar untuk sistem Kasir / Point of Sale (POS), kontrol sesi (*session gating*), rekonsiliasi kas laci fisik (*cash drawer reconciliation*), pembayaran split/cicilan (*multi-tender*), dan audit trail pembayaran *append-only* di ShapeUp CRM.

---

## 1. Prinsip Utama (Core Principles)

### 1.0 SOP Pengembangan POS: Wajib Rujuk Skill & Minta Konfirmasi Sebelum Beraksi
- **Knowledge-First Rule:** Setiap modifikasi modul kasir POS (`CashPaymentModal`, `POSWorkspace`, `ShiftModal`, `/api/pos/*`) **WAJIB diawali dengan membaca isi skill ini (`pos-session-ledger`) dan knowledge base terkait**. Dilarang keras berasumsi atau mengubah mekanisme alur kasir tanpa mencocokkannya dengan Bab 2 (*Multi-Tender Split Payment & Dual Split Bill Architecture*).
- **Konfirmasi Rencana Sebelum Eksekusi:** Sebelum mengubah logika pembayaran atau tombol kasir, AI wajib menjelaskan pemahaman masalah, menguraikan rencana perubahan, serta meminta konfirmasi pengguna untuk mencegah regresi fitur kritis (seperti terganggunya fitur kombinasi pembayaran/split tender).

### 1.1 Strict Session Gating (Zero-Bypass Policy)
- **Aturan:** Transaksi kasir (checkout, pembayaran cicilan, atau void pembayaran) **DILARANG KERAS** diproses tanpa sesi kasir aktif (`pos_shifts.status = 'open'`).
- **Implementasi:** 
  - API endpoint (`/api/pos/order`, `/api/pos/order/pay`, `/api/pos/order/payment-void`) wajib memeriksa keberadaan shift aktif pemanggil (`user_id` + `business_id`) dan mengembalikan HTTP `403 Forbidden` jika shift belum dibuka.
  - Komponen antarmuka (UI) memeriksa status shift sebelum membuka modal pembayaran.

### 1.2 Dynamic Floating Drawer (Laci Kas Dinamis)
- Daripada mengikat kasir ke nomor register hardware yang kaku atau memperbanyak akun buku besar di Bagan Akun (COA), sistem menggunakan konsep **Floating Cashier Drawer**:
  - Semua laci kasir berinduk pada akun GL Control `101000` (*Kas POS Berjalan*), dengan sub-ledger relasional pada tabel `pos_shifts`.
  - Kasir membawa modal awal (`initial_cash`) saat shift dibuka dan bertanggung jawab penuh atas uang tunai di lacinya sampai shift ditutup.
  - Jika kasir ditugaskan pada mesin/meja kasir spesifik (`register_id`), akun laci mesin tersebut (`pos_registers.account_id`) yang digunakan.

### 1.3 Strict Drawer Reconciliation & Selisih Kas (*Over/Short*)
- Saat shift ditutup, sistem menghitung saldo kas yang diharapkan (*Expected Drawer Cash*):
  $$\text{Expected Cash} = \text{Initial Cash} + \text{Cash Sales} + \text{Cash In} - \text{Cash Out} - \text{Cash Refunds}$$
- Kasir memasukkan hitungan fisik kas aktual (`actual_cash`).
- Selisih kas ($\Delta = \text{Actual Cash} - \text{Expected Cash}$) diperlakukan secara akuntansi:
  - **Selisih Kurang ($\Delta < 0$):** Diposting ke akun `503000` (*Beban Selisih Kas / Operasional Lainnya*).
  - **Selisih Lebih ($\Delta > 0$):** Diposting ke akun `403000` (*Pendapatan Operasional Lainnya*).
  - Kas aktual disetorkan ke rekening tujuan (`target_account_code` / Bank/Brankas).

### 1.4 Real-Time Petty Cash Movement Journaling & Cash Flow Integration (PSAK 2 / IAS 7)
- **Zero Orphan Cash Movement:** Setiap mutasi kas laci kasir (`pos_shift_movements`) baik berupa pengeluaran (*Cash Out*) maupun penambahan modal (*Cash In*) **WAJIB** terikat langsung ke Bagan Akun (COA) dan diposting seketika (*Real-Time Perpetual*) ke modul akuntansi (`transactions` & `journal_lines`).
- **Aturan Jurnal Kas Keluar (Petty Cash Outflow):**
  - **Debit:** Akun Beban Terpilih (Default: `503000 Beban Operasional`, atau sesuai pemetaan kategori preset seperti `503400 Beban Perlengkapan & ATK`, `503500 Beban Transportasi/Kurir`, `503900 Beban Konsumsi`, `503200 Beban Utilitas`).
  - **Kredit:** Akun Kas POS / Laci Kasir (`101000` atau register laci aktif).
  - **Dampak Arus Kas:** Pengeluaran ini seketika diakui pada Laporan Arus Kas di bawah *Arus Kas Keluar dari Aktivitas Operasi (Operating Outflows: Expenses)* tanpa menunggu shift kasir ditutup.
- **Aturan Jurnal Kas Masuk (Petty Cash Inflow):**
  - **Debit:** Akun Kas POS / Laci Kasir (`101000`).
  - **Kredit:** Akun Sumber Dana (Default: `101100 Rekening Bank Utama / Kas Utama`, atau `301000 Modal Pemilik`).
  - **Dampak Arus Kas:** Jika bersumber dari Kas/Bank lain, diklasifikasikan sebagai mutasi kas internal (saldo kas bersih tidak berubah). Jika bersumber dari modal pemilik, diakui pada *Arus Kas Aktivitas Pendanaan (Financing Flows)*.
- **Audit Trail & Idempotent Linking:**
  - Header jurnal transaksi menggunakan format deskripsi standar `[POS-MOV-{movement.id}] ...`.
  - Hal ini menjamin pelacakan dua arah antara log laci kasir dan buku besar akuntansi, serta mencegah duplikasi posting jurnal secara atomik.

### 1.5 Void Pengeluaran & Masukan Kas pada Shift Aktif (Compensating Reversal via Universal Ledger)
- **Strict Active Shift Gating:** Mutasi kas laci kasir (`pos_shift_movements`) hanya dapat dibatalkan (void) jika sesi shift kasir pemilik mutasi masih berstatus buka (`pos_shifts.status = 'open'`). Sesi shift yang telah ditutup (`closed`) dilarang di-void untuk menjaga keutuhan Z-Report yang telah ditandatangani.
- **Universal Ledger Engine Delegation (`lib/paymentLedger.ts`):** Logika pembatalan dipusatkan pada fungsi `voidPosCashMovement()`. Endpoint API `POST /api/pos/shifts` (`action: void_cash_movement`) bertindak sebagai kontroler tipis yang memvalidasi otorisasi sebelum mendelegasikan ke modul ledger.
- **Double-Entry Compensating Reversal:**
  - **Void Cash Out:** Membalik jurnal pengeluaran dengan mendebit kembali Kas POS (`101000` / register laci aktif) dan mengkredit akun Beban terkait (`503000 Beban Operasional`).
  - **Void Cash In:** Membalik jurnal kas masuk dengan mendebit akun sumber dana (`101100 Kas Utama` / `301000 Modal`) dan mengkredit Kas POS (`101000`).
  - Deskripsi transaksi jurnal: `[POS-MOV-VOID-{movement.id}] Void Pengeluaran/Kas Masuk POS: {note} (Alasan: {void_reason}) - {cashier_name}`.
- **In-Place Status & Audit Trail:**
  - Baris mutasi pada `pos_shift_movements` tidak pernah di-`DELETE`. Status diperbarui menjadi `status = 'voided'` dengan mencatat `void_reason` (min. 5 karakter), `voided_at`, `voided_by`, dan `reversal_transaction_id`.
  - Prefix defensif `[VOID: {reason}]` disematkan ke kolom `note` untuk menjamin konsistensi tampilan dan filtering.
- **Role-Aware Security & Manager PIN Gating:**
  - Kasir Owner dan Admin dapat langsung melakukan void mutasi pada shift aktif mana pun.
  - Kasir Staf wajib memilih Approver dan memasukkan 6 digit PIN jika bisnis telah mengonfigurasi approver dengan PIN aktif di tabel `pos_approver_pins`. Jika toko beroperasi kasir tunggal tanpa approver PIN, staf diizinkan void mandiri dengan audit trail alasan wajib.
- **Z-Report & Thermal Receipt Presentation:**
  - Saldo `Petty Cash Masuk` dan `Petty Cash Keluar` pada Z-Report dihitung secara bersih (*Net Active*) mengecualikan transaksi yang di-void.
  - Jika terdapat transaksi yang dibatalkan pada shift tersebut, Z-Report mencetak 1 baris catatan audit ringkas di bagian bawah: `*Catatan: {count} mutasi di-void ({totalIDR})`.

### 1.6 Multi-Unit Business Isolation & Explicit Scope Protocol
- **Strict Business Scoping:** Setiap sesi kasir POS (`pos_shifts`), transaksi laci kasir (`pos_shift_movements`), hold orders (`pos_held_orders`), dan transaksi penjualan (`orders`) terikat kuat pada `business_id` unit bisnis yang aktif.
- **Client-to-Server Explicit Attribution:** Komponen frontend POS (`POSHub.tsx`, `POSWorkspace.tsx`) wajib menyertakan `business_id` di query string (`?business_id=${activeBusiness.id}`) serta header HTTP `x-business-id` pada setiap panggilan fetch ke `/api/pos/shifts` dan `/api/pos/order`. Endpoint backend memverifikasi kepemilikan/penugasan staf via `getApiContext({ req })` dalam 0ms fast-path.
- **Isolasi L2 Cache Kasir (`businessId + userId`):** Data sesi kasir di browser (`su_pos_hub_v2_${businessId}`, `sessionStorage` + mirror `localStorage`) wajib diikat ketat ke `businessId` sekaligus `userId` pemilik sesi tanpa fallback `'default'`. Jika `businessId` atau `userId` belum tersedia atau `parsed.userId !== userId`, pembacaan cache wajib mengembalikan `null` untuk mencegah pencemaran data antar bisnis maupun antar kasir pada perangkat bersama. TTL 5 menit hanya dilewati saat `navigator.onLine === false`.
- **Immediate Purge on Business Switch:** Saat pengguna beralih unit bisnis melalui `handleSwitchBusiness` di CRM, sistem otomatis menghapus seluruh entri cache kasir di `sessionStorage` dan `localStorage` (`su_pos_`) serta memanggil `invalidateProfileCache(userId)` di server agar sesi kasir unit bisnis sebelumnya tidak pernah bocor ke unit bisnis yang baru dibuka.
- **Pelestarian `business_id` pada Objek Nota & Modal Pelunasan:** `OrderHistoryModal.tsx` wajib menyertakan `business_id` pada setiap item order (baik hasil kueri server maupun antrean offline), dan `POSOrderDetailModal.tsx` wajib meneruskan `effectiveBusinessId` (bukan `currentOrder.business_id` mentah) serta `customerInfo` & `cartItems` ke `CashPaymentModal.tsx`, sekaligus menyertakan header `x-business-id` + `business_id` pada mutasi `/api/pos/order/pay`, `/api/pos/order/payment-void`, dan `/api/pos/refund`.
- **Hard Guard Query Akun & Tender Kasir:** `CashPaymentModal.tsx` dilarang keras mengeksekusi kueri `supabase.from('accounts')` tanpa filter `.eq('business_id', businessId)` (wajib `if (!businessId) return`), dan panggilan `/api/settings/pos/tenders` wajib menyertakan `?business_id=...` dan header `x-business-id`.

### 1.7 Stabilitas Form Modal Operasional POS & Pencegahan Input Ke-Reset Saat Mengetik
- **Akar Masalah (*Input Wiping Bug*):** Pada antarmuka kasir yang memuat data secara reaktif, parent container (`POSHub.tsx`) sering memuat data shift secara periodik. Jika modal form (`ShiftModal.tsx`, `CashPaymentModal.tsx`, `PrintingDimensionModal.tsx`, `VariantSelectorModal.tsx`) memiliki `useEffect` yang mereset input form berdasarkan objek mutable (`activeShift`, `variants`, `tenderOptions`), setiap kali parent selesai melakukan fetch, efek akan terpicu ulang dan menghapus teks/angka yang sedang diketik oleh kasir.
- **Standar Solusi (One-Time Transition Guard via `prevIsOpenRef`):**
  - Setiap modal form wajib menggunakan `const prevIsOpenRef = useRef(false)`.
  - Reset form (`setActualCash('')`, `setNote('')`, dsb.) **HANYA BOLEH DIEKSEKUSI** pada saat transisi pembukaan pertama kali (`isOpen && !prevIsOpenRef.current`).
  - Baris `prevIsOpenRef.current = isOpen` dicatat di awal effect untuk mengunci siklus hidup inisialisasi.
- **Pemisahan Resolusi Data Asinkron:**
  - Jika data relasi (seperti akun kas atau varian produk) baru selesai di-fetch beberapa milidetik setelah modal dibuka, update metadata di `useEffect` terpisah dengan guard kondisi kosong (`if (isOpen && variants.length > 0 && !selectedVariant)`), **TANPA** menyentuh input teks yang sedang diisi oleh kasir.
- **Pencegahan Infinite Re-fetch Loop pada Parent:**
  - Fungsi `useCallback` untuk memuat data di parent container (`loadData` di `POSHub.tsx`) **DILARANG KERAS** menyertakan variabel state yang di-set oleh fungsi itu sendiri (`activeShift`, `pastShifts.length`) dalam dependency array.
  - Gunakan `hasLoadedDataRef` untuk memastikan inisialisasi awal hanya berjalan 1 kali per perubahan unit bisnis aktif (`activeBusiness?.id`).

---

## 2. Multi-Tender Split Payment & Dual Split Bill Architecture

### 2.1 Hubungan 1:N Antara Order dan Pembayaran
- Tabel `order_payments` bertindak sebagai *Single Source of Truth* untuk semua arus kas/tender:
  - Kolom `payment_kind`: `'payment'` (penerimaan), `'refund'` (pengembalian), `'void'` (pembatalan).
  - Kolom `status`: `'confirmed'`, `'voided'`, `'refunded'`.
  - Kolom `payment_method_account_id`: Foreign key ke ID akun kas/bank di tabel `accounts`.
  - Kolom `voided_payment_id`: Foreign key ke ID baris pembayaran yang dibatalkan.
- Satu pesanan (`orders`) dapat dibayar menggunakan kombinasi metode:
  - Misal: Tunai Rp 50.000 + QRIS Rp 50.000 untuk total belanja Rp 100.000.
  - Masing-masing disimpan sebagai baris terpisah di `order_payments`.

### 2.2 Integrasi Akuntansi Kas & Bank & Hybrid Tender Engine (Multi-QRIS & Laci Kas Fisik)
- Sesuai standar POS kelas ERP (Odoo, NetSuite, SAP), setiap metode pembayaran di antarmuka kasir terikat langsung ke akun Aset Kas & Bank riil dari Bagan Akun (*Chart of Accounts*):
  - Akun Kas POS: `101000 Kas POS (Tunai)` / register laci shift aktif
  - Akun Rekening Bank / QRIS: `101200 Bank / QRIS POS`, `101201 QRIS BCA`, `101202 QRIS Mandiri`, `101101 Bank BCA`, dsb.
  - Akun Kas Utama: `101100 Kas Utama`
- **1-Click Cashier Ergonomics vs Chart of Accounts Abstraction:**
  - Kasir memilih metode melalui tombol-tombol cepat (`💵 Tunai (Laci Kasir)`, `📱 QRIS BCA`, `📱 QRIS Mandiri`, `💳 EDC BCA`), bukan dropdown buku besar akuntansi mentah.
  - Pemilihan tombol `Tunai` otomatis mengikat penerimaan kas ke laci fisik shift kasir yang aktif (`expected_cash`).
  - Pemilihan tombol `QRIS` atau `Bank` otomatis mendebit rekening bank penerbit tanpa mencemari uang fisik di laci kasir.
- **Konfigurasi Dedicated Tender di `/settings/pos`:**
  - Pemilik toko dapat mengatur nama tombol, mengaktifkan/menonaktifkan tender, serta menambah multi-QRIS & multi-bank yang dipetakan ke akun Aset COA.
  - Jika belum dikonfigurasi, sistem menerapkan *Smart Auto-Classification Fallback* dari COA secara otomatis.
  - **Pemisahan Filter Tender Aktif (Kasir vs Settings):** `resolveBusinessTenders()` pada fallback COA sengaja mempertahankan akun sekunder berstatus `is_active: false` (seperti `101300 Kas Kecil / Petty Cash`) agar tetap dapat di-toggle di `/settings/pos`; penyaringan `is_active !== false` wajib dilakukan di `CashPaymentModal.tsx` (`tenderOptions`).
  - **Anti Multi-Highlight & Resync Baris Default:** Pencocokan tombol tender aktif di `CashPaymentModal.tsx` memprioritaskan `tenderId` / `accountId` (fallback `accountCode`/`tenderName` hanya untuk placeholder `default-*`), sementara efek sinkronisasi baris tunggal (`tenderLines.length === 1`) tetap melakukan resync bila baris awal menjadi yatim (`!exactMatch`) setelah custom tender selesai dimuat.
- Ketika transaksi dibayar:
  - Jurnal penerimaan kas mendebit langsung ke `payment_method_account_id` yang dipilih kasir tanpa perantara *clearing account* yang menggantung.
  - Saldo kas laci kasir dan saldo rekening bank di buku besar langsung bertambah secara presisi dan siap direkonsiliasi.

### 2.3 Dual Split Engine: Split Bill vs Split Tender
Sistem memisahkan dua konsep pemecahan secara tegas dan mendukung keduanya secara sinergis:
1. **Split Bill (Pecah Tagihan / Orang):**
   - **Mode A: Split by Item (Pecah per Menu):** Kasir mencentang menu tertentu untuk diselesaikan pada Sub-Bill 1. Sisa item yang belum dibayar otomatis diberi label penegasan **`SISA ITEM (BELUM LUNAS)`**.
   - **Mode B: Split Equal (Bagi Rata):** Tagihan dibagi rata ke $N$ orang (@ `grandTotal / N`). Porsi orang pertama dibayar, porsi sisanya ditandai **`BELUM LUNAS`**.
2. **Split Tender (Pecah Metode Bayar):**
   - Kasir menekan tombol `+ Tambah Pembayaran (Split)` untuk menambah baris pembayaran baru dalam 1 tagihan atau sub-bill.
   - Sistem secara otomatis menghitung sisa nominal yang belum tertutup (`remaining = target - sum(lines)`).
   - Setiap baris memiliki tombol tender masing-masing (misal: Baris 1 Tunai Rp 50.000 + Baris 2 QRIS Mandiri Rp 50.000).

### 2.4 Cicilan & Uang Muka (Partial Payment / DP)
- Jika pelanggan membayar kurang dari tagihan (`amount_paid < grand_total`):
  - Kolom `orders.payment_status` diset menjadi `'partial'`.
  - Sisa tagihan diakui sebagai **Piutang Usaha** (`103000`):
    - Jurnal Penjualan: Debit Piutang `103000` = Grand Total, Credit Pendapatan `401000`.
    - Jurnal Pembayaran: Debit Kas/Bank (`payment_method_account_id`) = DP yang dibayar, Credit Piutang `103000` = DP yang dibayar.
  - Sisa saldo piutang dapat dilunasi kapan saja melalui tombol **Bayar Sisa Tagihan** di `POSOrderDetailModal` yang memanggil `POST /api/pos/order/pay`.

### 2.5 Standar Antarmuka Kasir Ultra-Minimalis (Zero-Clutter)
- Mengacu pada hukum **Hick-Hyman**, beban kognitif kasir dioptimalkan dengan:
  - **Glif Fungsional vs Ikon Dekoratif:** Simbol kategori pembayaran (`💵`, `📱`, `💳`, `🏦`) diizinkan murni sebagai penanda fungsional cepat (*glanceable tender category glyphs*) pada tombol kasir, namun dilarang menumpuk emoji kartun dekoratif non-fungsional (`✓`, `⏳`, `🎉`, dll) yang membuat antarmuka sesak.
  - **Hirarki Tipografi Monokrom:** Penegasan informasi menggunakan ketebalan teks (`slate-950`), kontras angka nominal, dan badge status fungsional (Emerald untuk `LUNAS`, Amber/Rose untuk `BELUM LUNAS` / `SISA PIUTANG`).

### 2.6 Standar Arsitektur Pemilih Varian & Modifier POS (`VariantSelectorModal`)
Ketika kasir memilih produk yang memiliki varian atau modifier, antarmuka membuka modal pemilih varian berstandar ERP:
1. **Intelligent Multi-Attribute Dimensional Breakdown:**
   - Varian dengan format hyphen multi-dimensi (contoh: `"Hitam - XL"`, `"Merah - M"`, `"Matcha - Less Ice"`) secara otomatis didekonstruksi menjadi pil pemilih terpisah (Dimensi 1: *Warna*, Dimensi 2: *Ukuran*, Dimensi 3: *Suhu/Es*).
   - Seluruh operasi string wajib menerapkan pengamanan kenihilan (`v?.name && typeof v.name === 'string'`) sebelum melakukan `split(' - ')` atau `.trim()` guna mencegah error runtime tipe data.
2. **Aturan Mutlak React Hooks (Zero Early Return Crash):**
   - **DILARANG KERAS** meletakkan `if (!isOpen || !product) return null` sebelum hooks (`useMemo`, `useState`, `useEffect`). Guard return wajib diletakkan di baris paling bawah tepat sebelum me-return JSX.
   - Semua memoization wajib dirancang *defensive* terhadap kondisi `product === null` (fallback ke array kosong `[]`).
3. **On-The-Fly DB Variant Fetching Fallback:**
   - Jika suatu produk memiliki flag `has_variants = true` namun array relasi varian lokal belum lengkap di cache/katalog POS, modal wajib secara otomatis menjalankan kueri asinkronus ke tabel `product_variants` dengan indikator loading (`isLoadingVariants`) sehingga kasir tidak pernah mengalami dialog kosong atau macet.
4. **Flat Cart & Thermal Receipt Presentation:**
   - Nama produk bervarian disimpan secara linier sebaris (`${rawName} - ${variantName}`) tanpa bullet list bertingkat untuk menghemat kertas struk kasir 30%–50% dan mempercepat pembacaan staf barista/dapur.

---

## 3. Pure Append-Only Void & Refund (Zero DELETE Policy)

Dilarang keras melakukan `DELETE` atau menghapus rekaman pembayaran historis.

### 3.1 Void Per Baris Tender / Pembayaran (Payment Line Void — POS & Invoice)
- Kasir POS maupun Admin/Staf Invoice dapat membatalkan baris pembayaran tertentu jika salah memasukkan nominal atau salah memilih metode/akun Kas & Bank COA (misal terlanjur klik Tunai/BCA padahal pelanggan bayar QRIS/Mandiri).
- Alur:
  1. **Kasir POS:** Panggil `POST /api/pos/order/payment-void` dengan `payment_id` dan `void_reason` (dilindungi *Active Shift Gating*).
  2. **Faktur / Invoice:** Panggil `POST /api/orders/invoices/[id]/payment` dengan `action: 'void'` (atau `action: 'replace'` untuk sekaligus mencatat pembayaran pengganti dalam 1 langkah).
  3. Sistem (`voidOrderPayment` di `lib/paymentLedger.ts`) memasukkan baris baru ke `order_payments` dengan:
     - `payment_kind = 'void'`
     - `voided_payment_id = original_payment.id`
     - `shift_id = active_shift.id` (untuk POS, mengurangi kas fisik di laci kasir saat ini jika tunai).
  4. Memposting jurnal pembalik (Debit Piutang `103000`, Credit Kas/Bank COA asal) pada tanggal efektif pembayaran asal (*PSAK 225 Same-Date Reversal*) agar rekonsiliasi bank dan arus kas pada tanggal tersebut bersih (*net zero*).
  5. Menghitung ulang saldo terbayar (`orders.amount_paid`), status pembayaran (`orders.payment_status`), dan metode bayar aktif (`orders.payment_method`).

### 3.2 Pembatalan & Refund Pesanan Penuh (Full Order Refund)
- Saat pesanan dibatalkan/direfund:
  1. Status pesanan diubah menjadi `'cancelled'`.
  2. `syncOrderToLedger()` membalikkan stok secara massal ke gudang dan menjurnal balik penjualan.
  3. Semua baris pembayaran aktif di-insert baris penyeimbang `payment_kind = 'refund'` dengan `shift_id = current_shift_id` (agar laci kasir yang mengeluarkan uang tunai fisik berkurang secara tepat).

### 3.3 Arsitektur Ketahanan Buku Besar Refund & Pencegahan Duplikasi (Ledger Resilience & Anti-Duplication)
Untuk menjamin integritas buku besar dan laci kasir saat terjadi pembatalan pesanan:
1. **Service Role / Admin DB Client on Refund:**
   - Endpoint `/api/pos/refund` dan background execution hook `after()` pada checkout wajib menggunakan `dbClient = supabaseAdmin || supabase`. Hal ini mencegah kegagalan RLS parsial (*partial commit*) di mana status pesanan berubah menjadi `cancelled`, namun penulisan `order_payments` bertipe `payment_kind = 'refund'` terblokir oleh RLS sesi kasir.
2. **Fatal Error on Payment Ledger Refund (`throw refErr`):**
   - Operasi insert `order_payments` penyeimbang refund **DILARANG KERAS** dibungkus hanya dengan `console.warn`. Jika penulisan refund gagal, operasi wajib melempar exception (`throw refErr`) agar pembatalan gagal secara atomik dan tidak menghasilkan desinkronisasi kas laci.
3. **Resilient Fallback for Missing Initial Payment Transaction:**
   - Di `syncOrderToLedger()`, jika transaksi header pembayaran awal (`paymentTx`) belum terbentuk di `transactions` (akibat kegagalan background sync saat checkout), sistem secara otomatis membaca baris aktif di `order_payments` (`payment_kind = 'payment'`) untuk menyusun jurnal pembalikan kas/bank secara akurat (Debit Piutang `103000`, Credit Kas/Bank sesuai tender masing-masing).
4. **Defensive PostgREST Self-Healing in `postJournalTransaction()`:**
   - Pada pengecekan transaksi eksisting (`select('id, journal_lines(id)')`), jika relasi nested `journal_lines` mengembalikan array kosong akibat batasan seleksi RLS, fungsi wajib melakukan verifikasi kedua secara langsung:
     ```typescript
     const { count, error } = await supabase
       .from('journal_lines')
       .select('id', { count: 'exact', head: true })
       .eq('transaction_id', tx.id)
     if (!error && (count ?? 0) > 0) hasLines = true
     ```
     Hal ini mencegah self-healing salah mengira transaksi belum memiliki baris jurnal, yang sebelumnya memicu duplikasi baris jurnal (2x, 3x, 9x) saat retry refund.
5. **Direct Shelf Restock untuk Nota POS:**
   - Mutasi pengembalian barang atas pembatalan/refund nota POS langsung mengembalikan stok barang ke rak display kasir (`bucket: 'main'` dengan `status: 'done'`), bukan ke karantina.
   - Catatan: mutasi stok fisik hanya terjadi pada produk bertipe `stock_type = 'tracked'`.

---

## 4. Standar Kode & Endpoint Terkait

| Endpoint / Komponen | Peran Arsitektur |
| :--- | :--- |
| `POST /api/pos/shifts` (`action: open`) | Buka shift kasir, catat modal awal dan akun sumber |
| `POST /api/pos/shifts` (`action: close`) | Rekonsiliasi expected vs actual, jurnal selisih kas, transfer setoran |
| `POST /api/pos/shifts` (`action: cash_movement`) | Catat kas keluar (petty cash) / kas masuk laci kasir |
| `POST /api/pos/shifts` (`action: void_cash_movement`) | Batalkan (void) mutasi kas keluar/masuk pada shift aktif via universal ledger |
| `GET /api/pos/shifts?mode=monitoring` | Data real-time saldo laci seluruh kasir aktif untuk dashboard manajer |
| `POST /api/pos/order` | Checkout pesanan POS, validasi stok, insert multi-tender `order_payments` |
| `POST /api/pos/order/pay` | Penerimaan cicilan/pelunasan sisa piutang pesanan |
| `POST /api/pos/order/payment-void` | Void baris pembayaran spesifik secara *append-only* |
| `POST /api/pos/refund` | Batalkan & refund seluruh pesanan dengan atribusi laci aktif |
| `lib/paymentLedger.ts` | Universal backend payment engine (record, void, refund, recalculate) |
| `app/pos/components/CashPaymentModal.tsx` | Universal frontend payment modal (full, partial, split tender) |
| `app/pos/components/POSOrderDetailModal.tsx` | UI detail pesanan dengan riwayat payment ledger & aksi pay/void |
| `app/pos/components/ShiftModal.tsx` | UI buka/tutup shift dengan live reconciliation sheet |

---

## 5. Local-First Durable Outbox & Modul Universal

### 5.1 Real Action First (0ms UI + Local-First Sequential Per-Device Numbering — Opsi A)
- Di kasir fisik (retail/F&B), aksi nyata kasir adalah prioritas utama: modal pembayaran langsung tertutup, keranjang belanja langsung bersih, stok lokal L1/L2 langsung berkurang, nomor nota permanen dialokasikan di perangkat, dan `PaymentSuccessView` langsung tampil & mencetak struk pada **0ms** tanpa menunggu respons internet/server.
- **Durable Outbox IndexedDB (`lib/pos/posOutboxDb.ts`):** Seluruh transaksi POS disimpan secara atomik per `attemptId` ke IndexedDB (`shapeup_pos_outbox_v1`, object store `outbox` & `counters`) dilengkapi mirror sinkronus `localStorage` (`shapeup_pos_outbox_mirror_v1_<businessId>`) sebelum request jaringan dikirim. Mekanisme ini menggantikan penimpaan array antrean `localStorage` penuh dan mengeliminasi *race condition* kehilangan data.
- **Isolasi Modul Checkout (`lib/pos/posCheckoutService.ts`):** Orkestrasi checkout (`submitPosCheckout`), pengalokasi urutan per perangkat (`allocateLocalPosOrderNumber` & `hydrateLocalSequenceCounter`), penanda perangkat (`getOrCreateDeviceTag`), pekerja sinkronisasi latar belakang (`flushOfflineOrderQueue` & `startOutboxBackgroundSync`), dan `client_attempt_id` idempotency dipisahkan dari `POSWorkspace.tsx`.
- **Sequential Cashier + Device Order Numbering (`POS-YYMMDD-<INISIAL><TAG>-XXXX`):**
  - Setiap perangkat kasir memiliki *device tag* permanen 2 karakter (tanpa huruf `O`), dipadukan otomatis dengan 2 huruf inisial nama kasir aktif (`buildCashierInitials` + `resolveCashierDeviceTag`, misal `siti` di perangkat `5Q` → `POS-261201-SI5Q-0001`), menghasilkan nomor urut harian yang strictly sequential, mudah dicocokkan ke kasirnya, dan anti-bentrok lintas kasir/offline. Inisial `OF` otomatis dialihkan ke `KF` agar tidak pernah tertukar dengan pola `OF` fallback lama.
  - Server (`POST /api/pos/order`, `preferredRegion = 'sin1'`) menerima nomor `is_local_first: true` secara langsung (*verbatim*) tanpa RPC generator tambahan, dan menjaga waktu asli transaksi (`client_created_at` / `offline_created_at`) pada `orders.order_date` & `order_payments.date`. Jika terjadi tabrakan sangat jarang setelah reset storage, server otomatis menyelesaikannya ke urutan resmi dengan `replacement_reason = 'collision_resolved'`.
- **Zero-Silent-Drop Sync Worker:**
  - **HTTP 200:** Memperbarui hanya record `attemptId` terkait menjadi `status = 'synced'` (di-prune otomatis setelah 24 jam).
  - **HTTP 401 (JWT Kedaluwarsa):** Melakukan `supabase.auth.refreshSession()` otomatis dan mencoba ulang 1 kali; jika tetap 401, record **tetap ditahan** di `pending` (tidak pernah dihapus).
  - **HTTP 400/403/404/422:** **DILARANG KERAS** menghapus record diam-diam (*silent drop*). Record dipindah ke `status = 'failed'` beserta `lastError` dari server dan lanjut memproses antrean berikutnya.
  - **HTTP 5xx/408/429/Network Error:** Tetap `pending` dengan *capped exponential backoff* (3s–60s) dan *auto-flush* saat event `online`, `visibilitychange`, maupun polling berkala 20 detik.
- **Kompatibilitas Mundur Nota `OF`, Penarikan Piutang Tanpa Batas & Pencarian Server-Side (`OrderHistoryModal.tsx` & `POSHub.tsx`):**
  - `OrderHistoryModal.tsx` **DILARANG** hanya mengandalkan `.limit(100)` dan `.eq('source_platform', 'POS')` karena nota piutang/cicilan lama yang tergeser > 100 transaksi terbaru atau transaksi lintas saluran yang terikat `shift_id` akan muncul di Rincian Shift tetapi hilang di Layanan Nota.
  - Wajib menjalankan fetch paralel: (1) `100` order terbaru (`source_platform.eq.POS,shift_id.not.is.null`), dan (2) **seluruh** order belum lunas aktif (`status != 'cancelled'` dan `payment_status.in.(unpaid,partial)` atau `payment_status.is.null` untuk menghindari jebakan `NULL != 'paid'` SQL) menggunakan `fetchAllSupabaseRows()` dengan tie-breaker `.order('id', { ascending: true })`.
  - Wajib menyediakan **debounced server-side search fallback** (300ms, sanitasi delimiter `,` dan `()` PostgREST) untuk nomor nota/struk awal maupun nama/HP pelanggan, serta hidrasi instan `sessionStorage` (SWR) saat modal dibuka.
  - `OrderHistoryModal.tsx` menggabungkan antrean `pending`, `syncing`, `failed`, dan `cancelled` dari IndexedDB (`getOutboxOrders`) secara reaktif (`subscribeOutboxChanged`), menampilkan banner peringatan merah + tombol **`🔄 Coba Sinkronkan Ulang`** bila ada item `failed`, serta tetap mendukung `extractPosOrderNumberAudit` & `matchesPosOrderNumberSearch` untuk nota rekonsiliasi `OF` historis.
  - `PaymentSuccessView.tsx` melacak `autoPrintedReceiptRef` berdasarkan `checkoutAttemptId` (bukan referensi objek `receipt`) sehingga pembaruan state asinkron tidak pernah memicu cetak ulang ganda.

### 5.2 Universal Reusable Payment Module ("Sekali Edit, Berubah Semua")
- **Backend (`lib/paymentLedger.ts`):** Seluruh logika validasi saldo, posting jurnal akuntansi, penambahan baris `order_payments`, dan sinkronisasi `orders.amount_paid` serta `orders.payment_status` dipusatkan dalam satu modul backend reusable. Endpoint `/api/pos/order/pay`, `/api/pos/order/payment-void`, dan checkout hanya bertindak sebagai *controller* tipis yang memanggil modul ini.
- **Frontend (`CashPaymentModal.tsx`):** Komponen modal pembayaran reusable yang mendukung mode Bayar Penuh, Cicilan/DP, dan Split Payment. Digunakan langsung oleh:
  1. Halaman Kasir POS (`POSWorkspace.tsx`) saat checkout baru.
  2. Modal Detail Pesanan (`POSOrderDetailModal.tsx`) saat pelunasan sisa tagihan.
  3. Halaman invoice atau penagihan piutang di masa mendatang.
- Penambahan metode tender baru (misal QRIS dinamis atau EDC Bluetooth) cukup dilakukan satu kali di `CashPaymentModal.tsx` dan otomatis aktif di seluruh sistem.

### 5.3 Sinergi Antara syncOrderToLedger() dan lib/paymentLedger.ts
- **`syncOrderToLedger()` (Master Order Orchestrator):**
  Mengelola siklus pesanan utuh: Mutasi Stok Fisik (`stock_moves`) + Kalkulasi HPP + Pengakuan Pendapatan + Jurnal Kas Pembayaran Awal + Pencatatan Baris `order_payments` + Loyalty Points. Digunakan saat order dibuat atau diubah statusnya di seluruh saluran (POS, WooCommerce Webhook, Invoice, Accurate ERP, Order Manual).
- **`lib/paymentLedger.ts` (Payment Lifecycle Specialist):**
  Mengelola transaksi pembayaran susulan: Pembayaran Cicilan Tahap 2 dst, Pelunasan Sisa Piutang, dan Pembatalan (Void) Baris Tender. Bekerja murni pada mutasi Kas/Bank dan Piutang Usaha (`103000`) tanpa memicu mutasi stok ulang.

---

## 6. Omnichannel & Two-Dimensional Order Payment Lifecycle

### 6.1 State Machine Pemisahan Dua Dimensi (Separation of Concerns)
Dalam siklus hidup pesanan modern omnichannel (POS, Online Store/WooCommerce, Invoice Penjualan, Accurate ERP), status pesanan dipecah menjadi dua mesin status (*state machines*) independen:
1. **Fulfillment / Operational Status (`orders.status`):**
   - Menggambarkan pergerakan fisik barang atau tahapan logistik: `pending` $\rightarrow$ `processing` $\rightarrow$ `shipped` $\rightarrow$ `completed` (atau `cancelled`).
2. **Financial / Settlement Status (`orders.payment_status`):**
   - Menggambarkan penyelesaian transaksi finansial kas/piutang: `unpaid` $\rightarrow$ `partial` $\rightarrow$ `paid`.
   - Dilengkapi nominal terbayar `orders.amount_paid` dan saldo piutang $\text{Piutang} = \max(0, \text{grand\_total} - \text{amount\_paid})$.

**Dilarang Keras:** Menjadikan `orders.status === 'completed'` sebagai satu-satunya indikator pesanan lunas. Pesanan online transfer berstatus `shipped` atau `processing` uangnya telah masuk ke rekening bank sejak awal, sehingga berstatus `paid`.

### 6.2 Aturan Settlement Non-COD vs COD (World-Class E-Commerce Standard)
| Metode Pembayaran | Fulfillment Status | Settlement Status (`payment_status`) | Waktu Pengakuan Kas di Jurnal Akuntansi & `order_payments` |
| :--- | :--- | :--- | :--- |
| **Non-COD** (Transfer Bank, Gateway, QRIS, CC) | `processing` / `shipped` / `completed` | **`paid` (Lunas)** | Seketika saat pesanan dibuat / diproses (pelanggan bayar di muka). `amount_paid = grand_total`. |
| **COD** (Cash on Delivery) | `processing` / `shipped` | **`unpaid` (Belum Bayar)** | Kas belum diterima (barang masih di kurir). `amount_paid = 0`. Jurnal mencatat piutang COD (`103000`). |
| **COD** (Cash on Delivery) | `completed` | **`paid` (Lunas)** | Diakui saat kurir menyetorkan uang remitansi kas/bank. `amount_paid = grand_total`. |

### 6.3 Single Source of Truth & Zero-Orphan Payment Records
- Setiap pesanan yang berstatus lunas (`paid`) atau cicilan (`partial`) **WAJIB** memiliki baris rekaman di tabel `order_payments`.
- Pada sinkronisasi pesanan (`syncOrderToLedger`), sistem melakukan *idempotent check*: jika pesanan non-COD berstatus dibayar namun belum ada baris di `order_payments`, sistem otomatis meng-insert baris pembayaran penyeimbang yang berelasi ke akun Bank/Kas tujuan.
- Riwayat pembayaran di Modal Detail Pesanan (`OrderDetailModal.tsx` & `POSOrderDetailModal.tsx`) membaca langsung dari `order_payments` dengan relasi ke akun buku besar, nama kasir/shift, referensi dokumen, dan status *append-only*.

### 6.4 Standar Kecepatan Akses Database (High-Performance Zero N+1)
- Untuk menyajikan status pembayaran dan ringkasan finansial di tabel pesanan (`OrderTable.tsx`), **DILARANG KERAS** melakukan query terpisah atau perhitungan loop di sisi JavaScript / client.
- Status pembayaran (`payment_status`) dan total terbayar (`amount_paid`) diagregasikan langsung pada tingkat PostgreSQL RPC (`get_order_list` dan `get_order_analytics_metrics`).
- Database PostgreSQL dioptimalkan dengan indeks komposit:
  ```sql
  CREATE INDEX IF NOT EXISTS idx_orders_business_payment_status 
  ON public.orders (business_id, payment_status, created_at DESC);
  ```
- Pemfilteran multi-status (`unpaid`, `partial`, `paid`) dieksekusi di database server menggunakan klausa `AND (filter_payment_status IS NULL OR o.payment_status = ANY(filter_payment_status))`.

---

## 7. Unified Post-Purchase Service Hub (World-Class POS Standard)

Sesuai standar POS modern kelas dunia (Shopify POS & Lightspeed Retail), layanan purna jual kasir disatukan ke dalam **Pusat Layanan Nota & Transaksi POS**:
1. **Pelunasan Piutang / Cicilan (AR Collections)**
2. **Tukar Barang (Exchanges / Return & Replace)**
3. **Pengembalian Dana (Refunds)**

### 7.1 Pertukaran Barang Atomik (Atomic Exchange)
Transaksi tukar barang diproses secara atomik via `POST /api/pos/order/exchange`:
- **Isolasi Mutasi Stok Event-Sourced:**
  - Setiap sesi penukaran menggunakan ID dokumen unik (`exchangeId = crypto.randomUUID()`) dan `sourceType: 'order_exchange'`.
  - Ini mencegah tabrakan pada PostgreSQL unique constraint `uq_stock_moves_document_product_type (business_id, source_type, source_id, product_id, type)` meskipun pelanggan menukar barang dengan varian/produk yang sama dengan saat checkout awal.
- **Multi-Bucket Condition Routing:**
  - Barang retur kondisi layak jual (`condition: 'good'`) langsung masuk ke `bucket: 'main'` (+stok rak gudang aktif).
  - Barang retur cacat/rusak/kotor (`condition: 'damaged'`) masuk ke `bucket: 'quarantine'` tanpa mencemari stok siap jual.
  - Barang pengganti baru keluar dari `bucket: 'main'` (-stok rak gudang aktif).
- **Penyeimbangan Jurnal HPP & Persediaan:**
  - Sistem menghitung dampak selisih harga pokok: $\text{netCogs} = \text{newItemsCost} - \text{returnGoodCost}$.
  - Jika $\text{netCogs} > 0$: Debit `501000 HPP`, Credit `102000 Persediaan Barang`.
  - Jika $\text{netCogs} < 0$: Debit `102000 Persediaan Barang`, Credit `501000 HPP`.

### 7.2 Logika Matematika Penukaran pada Pesanan Piutang / Cicilan (Partial Debt)
Jika pesanan yang ditukar belum lunas (`amount_paid < grand_total`):
- $\Delta = \text{Nilai Barang Baru} - \text{Nilai Kredit Barang Retur}$.
- $\text{Total Baru} = \text{Grand Total Lama} + \Delta$.
- **Kasus A: Tukar Tambah ($\Delta > 0$):**
  Pelanggan membayar selisih $\Delta$ di kasir saat itu juga (`Debit Kas/Bank`, `Credit Penjualan`). Sisa pokok piutang pesanan tetap terjaga utuh.
- **Kasus B: Tukar Turun ($\Delta < 0$):**
  - **Jika Pembayaran Awal $\le$ Total Baru:**
    Pelanggan masih berhutang pada toko, sehingga **DILARANG KERAS** mengeluarkan uang tunai dari laci kasir! Selisih harga $\Delta$ otomatis memotong sisa piutang (`Debit Penjualan 401000`, `Credit Piutang Usaha 103000`).
  - **Jika Pembayaran Awal $>$ Total Baru:**
    Kasir hanya mengembalikan kelebihan uang fisik riil ($\text{Cash Refund} = \text{Paid} - \text{Total Baru}$) melalui `order_payments` bertipe `refund`, dan sisa tagihan dinyatakan lunas.

---

## 8. Cross-Shift Reconciliation & Audited Tender Breakdown

### 8.1 Atribusi Kas Fisik Lintas Shift
Ketika kasir pada Shift B menerima pelunasan tagihan piutang atau mengeluarkan refund kasir atas pesanan yang dibuat pada Shift A:
- Arus kas masuk/keluar dicatat ke `order_payments` dengan `shift_id = Shift B.id`.
- Uang fisik di laci Shift B bertambah (pelunasan) atau berkurang (refund).
- Endpoint `GET /api/pos/shifts?mode=shift_details` otomatis menarik nota-nota lintas shift tersebut (`is_cross_shift = true`) via query `order_payments.order_id`.

### 8.2 Pemisahan Rincian Tender Z-Report (Tender Breakdown Separation)
Pada Z-Report penutupan kasir, saldo kas dipisahkan secara teraudit:
- **`cash_sales`:** Penjualan tunai langsung atas pesanan shift ini.
- **`cash_ar_collections`:** Penerimaan pelunasan piutang atas pesanan masa lalu / shift lain.
- **`cash_refunds`:** Pengeluaran kasir untuk refund tunai.
- Saldo laci kasir riil:
  $$\text{Drawer Cash} = \text{Initial Cash} + \text{cash\_sales} + \text{cash\_ar\_collections} - \text{cash\_refunds} + \text{cash\_in} - \text{cash\_out}$$

---

## 9. Thermal Receipt Printing & Device Spooling Architecture (World-Class POS Standard)

Sistem pencetakan struk kasir thermal (POS) menggunakan arsitektur **Dual-Mode Hybrid Printing Engine** yang menggabungkan transmisi langsung biner perangkat (**Direct Web Bluetooth**) dan isolasi dokumen (**Isolated DOM via Hidden Iframe**) untuk menjamin hasil cetak struk 100% bersih, cepat, tanpa artefak antarmuka layar (*zero screen clutter*), dan tanpa keluar dari PWA (*zero PWA exit*).

### 9.1 Analisis Masalah Spooler Pihak Ketiga (The RawBT / OS Spooler Paradox)
1. **Penyebab Watermark Pihak Ketiga:**
   - Pada perangkat Android, printer thermal Bluetooth portable umumnya tidak memiliki driver resmi dari Google Mopria. Pengguna mengandalkan aplikasi perantara seperti **RawBT**.
   - Aplikasi RawBT versi gratis (*free-tier*) secara otomatis menyuntikkan teks *disclaimer* komersial di akhir kertas struk. Teks ini murni disisipkan oleh RawBT, bukan dari kode aplikasi ShapeUp CRM.
2. **Penyebab PWA Tertutup Saat Cetak:**
   - Memanggil `iframe.print()` atau `window.print()` pada Android PWA memicu *intent* peluncuran **Android System Print Spooler**.
   - Ini menyebabkan aplikasi PWA kehilangan fokus (*minimized/interrupted*), membuka antarmuka sistem Android atau jendela RawBT, dan kasir harus menekan tombol cetak ulang sebelum kembali ke kasir.
3. **Penyebab Teks Patah & Font Kasar:**
   - Penggunaan font monospace `Courier New` dengan kait tebal (*slab serif*) boros ruang horizontal.
   - Penyematan awalan `Rp ` pada kertas 58mm (lebar efektif 48mm / 32 kolom) menyebabkan kolom harga satuan dan total melebihi batas baris sehingga teks harga patah canggung menjadi dua baris (`1 x Rp ... Rp ...`).
   - Format tanggal yang menyertakan teks bulan dan zona waktu (`20 Okt 2026, 12.26 WIB`) terlalu panjang dan membuat kata `WIB` terdorong patah ke baris bawah.

### 9.2 Arsitektur Dual-Mode Mesin Cetak ShapeUp POS (`printerAdapter.ts`)
ShapeUp POS mengimplementasikan dua jalur transmisi yang saling melengkapi dengan mekanisme *auto-fallback*:

1. **Jalur 1: Direct Web Bluetooth ESC/POS (Mode Instan untuk Tablet / HP):**
   - Menggunakan **Web Bluetooth API** (`navigator.bluetooth`) yang didukung natively di Google Chrome (Android & Desktop).
   - Menghubungkan langsung ke karakteristik GATT write printer Bluetooth (mencakup UUID standar `000018f0`, `49535343`, `e7810a71`, dll).
   - Mengubah objek `ReceiptData` menjadi *raw byte sequence* ESC/POS biner (`encodeReceiptToEscPos`) dengan font hardware internal (Font A 12x24 dots).
   - Mentransmisikan paket data secara *chunked* (64 bytes) untuk mencegah *buffer overflow* pada mikrokontroler printer thermal.
   - **Keunggulan:** 
     - Kecepatan cetak 0.2 detik (instan).
     - **100% berada di dalam PWA** (tanpa keluar aplikasi).
     - **Bebas dari aplikasi RawBT** dan 100% bebas watermark.
   - **Safe Fallback:** Jika perangkat tidak mendukung Web Bluetooth (misal di iOS Safari) atau koneksi Bluetooth terputus, sistem secara otomatis beralih ke *Hidden Iframe System Print* tanpa memunculkan error fatal.

2. **Jalur 2: Printer Sistem via Hidden Iframe (Mode Desktop PC / Kabel USB):**
   - Untuk komputer/laptop kasir dengan printer kabel USB atau LAN, sistem merender struk ke dalam `pos-thermal-print-iframe`.
   - Komputer Windows/macOS mengenali printer lewat driver OS tanpa membutuhkan RawBT sama sekali (bebas watermark).
   - Mendukung **Chrome Kiosk Silent Printing** (`--kiosk-printing`), memungkinkan cetak 1-klik tanpa menampilkan popup konfirmasi print browser.

### 9.3 Standar Tipografi & Anti-Wrap Layout Struk
1. **Clean Modern Sans-Serif:**
   - Template struk menggunakan font sistem modern:
     ```css
     font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
     ```
   - Karakter huruf proporsional dan bersih, meningkatkan daya tampung teks per baris dan menghasilkan struk yang rapi setara standar retail modern (seperti Pawoon POS / Starbucks).
2. **Zero Currency Prefix ("Rp" Removal):**
   - Seluruh nominal harga ditampilkan sebagai angka murni dengan pemisah ribuan titik (contoh: `265.000`), tanpa awalan `Rp `.
   - Tata letak item produk: Nama produk di baris 1; Kuantitas x Harga Satuan di kolom kiri baris 2; Subtotal di kolom kanan baris 2 (*right-aligned*).
3. **Kompak Single-Line Date (`mode: 'receipt'`):**
   - Tanggal struk diformat via `formatDisplayDate(date, 'receipt', timezone)` menghasilkan string numerik ringkas: **`DD-MM-YYYY HH:mm`** (contoh: `20-10-2026 12:26`).
   - Tanpa imbuhan zona waktu (`WIB`) agar pas 1 baris utuh dan tidak terdorong ke baris baru.
4. **Universal Normal Weight & Zero-Bold Standard (Anti-Bleed):**
   - **Larangan Teks Bold:** Head printer thermal bekerja dengan memanaskan jarum pin. Penggunaan teks tebal (**Bold** / `font-weight: 600/700` pada HTML atau `ESC E 1` / `0x1B, 0x45, 0x01` pada ESC/POS) memicu *double-strike pulse* yang menyebabkan panas merambat ke serat kertas sekitar titik dot. Ini membuat huruf kecil, rincian produk, dan nominal harga meleber (*bleeding*), dempet, buram, serta mempercepat ausnya print-head.
   - **Universal Monoline / Normal Weight:** Seluruh template struk wajib menggunakan font weight normal (`font-weight: 400` / regular) tanpa perintah emphasized mode ESC/POS. Penekanan hierarki visual dilakukan murni melalui *font-size*, garis putus-putus pembatas (`divider`), dan huruf kapital (*uppercase*).
   - **Konsistensi WYSIWYG Live Previews:** Komponen pratinjau struk modal (`ReceiptPreviewModal.tsx`) dan live preview pengaturan struk (`ReceiptSettingsModal.tsx`) wajib meniadakan kelas `font-bold` dan `font-semibold` agar tampilan digital di layar 100% konsisten (*What You See Is What You Get*) dengan fisik kertas hasil cetak.

### 9.4 Kompensasi Lebar Efektif Kertas Thermal Fisik & Multi-Unit Custom Width Engine
| Ukuran Kertas | Lebar Fisik Roll | Area Cetak Efektif (*Printable Width*) | Karakteristik Head / Kolom ESC/POS | CSS Aturan |
| :--- | :--- | :--- | :--- | :--- |
| **44mm (Custom)** | 44 mm | **36 mm** | 288 dots (~24 karakter/baris) | `@page { size: 44mm auto; margin: 0; }` width: `36mm` |
| **58mm** | 58 mm | **48 mm** | 384 dots (~32 karakter/baris) | `@page { size: 58mm auto; margin: 0; }` width: `48mm` |
| **76mm (Impact)** | 76 mm | **63 mm** | 504 dots (~42 karakter/baris) | `@page { size: 76mm auto; margin: 0; }` width: `63mm` |
| **80mm** | 80 mm | **72 mm** | 576 dots (~48 karakter/baris) | `@page { size: 80mm auto; margin: 0; }` width: `72mm` |
| **104mm (4")** | 104 mm | **96 mm** | 768 dots (~64 karakter/baris) | `@page { size: 104mm auto; margin: 0; }` width: `96mm` |
| **120mm (LX-310 4.75" Samping)** | 120.7 mm | **100 mm** | Continuous Form NCR Bagi 2 Vertikal (Rata Samping Kiri) | `@page { size: 120.7mm auto; margin: 0; }` width: `100mm`, `margin: 0 auto 0 0` |
| **140mm (LX-310 5.5" Samping)** | 139.7 mm | **120 mm** | Kertas Setengah Halaman Dipasang Posisi Samping (Rata Kiri) | `@page { size: 139.7mm auto; margin: 0; }` width: `120mm`, `margin: 0 auto 0 0` |
| **241mm (LX-310 9.5"×5.5")** | 241.3 mm | **203 mm** | Continuous Form NCR Faktur Setengah (80 kolom, Rata Kiri) | `@page { size: 241.3mm auto; margin: 0; }` width: `203mm`, `margin: 0 auto 0 0` |
| **A4** | 210 mm | **180 mm** | Lembar standar printer desktop | `@page { size: A4 portrait; margin: 15mm; }` width: `180mm` |

### 9.5 Defense-in-Depth (@media print Fallback)
Pada komponen modal pratinjau (`ReceiptPreviewModal.tsx`), ditambahkan perlindungan lapis ganda:
- Tag `.no-print` disematkan pada backdrop, modal header, dan footer kontrol.
- Blok `<style>` `@media print` menyembunyikan semua elemen selain `#thermal-receipt-container` (`body * { visibility: hidden !important; }`).
- Hal ini menjamin jika kasir tidak sengaja menekan tombol shortcut cetak browser (`Ctrl+P` / `Cmd+P`), struk tetap tercetak bersih tanpa elemen modal di kertas.

---

## 10. Smartphone & Tablet Landscape Ergonomics (Countertop POS Stand Standard)

Pada operasional ritel & toko fisik kasir sering menempatkan smartphone atau tablet di atas meja counter kasir menggunakan *stand* dudukan secara horizontal (lanskap) untuk mempercepat entri transaksi dan memindai barcode pakaian.

### 10.1 Konfigurasi Manifest Bebas Rotasi (`orientation: any`)
- Berkas `public/manifest.json` wajib menyetel `"orientation": "any"` agar WebAPK Android dan iOS WebClip tidak mengunci orientasi ke potret.
- Transisi antara potret dan lanskap terjadi secara otomatis mengikuti sensor giroskop perangkat jika pengguna mengaktifkan fitur *Auto-Rotate* di pengaturan cepat sistem operasi ponsel.

### 10.2 Safe Area Horizontal Insets (`Zero Notch Collision`)
- Saat ponsel pintar dalam posisi lanskap, kamera depan (*punch-hole*), poni (*notch*), atau *Dynamic Island* berpindah ke sisi **kiri** atau **kanan** layar.
- Dokumen HTML root menyertakan `<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />` via `PWAHead` di `app/layout.tsx`.
- Kontainer luar `POSWorkspace.tsx` dan `POSHub.tsx` menerapkan padding safe-area:
  ```tsx
  style={{
    paddingLeft: 'env(safe-area-inset-left, 0px)',
    paddingRight: 'env(safe-area-inset-right, 0px)',
  }}
  ```
  Ini mencegah tombol navigasi kembali, nama kasir, status shift, dan tombol aksi terpotong oleh lubang kamera ponsel.

### 10.3 Adaptasi Grid Katalog pada Orientasi Lanskap
- Lebar layar ponsel lanskap ($\sim 844\text{px} - 932\text{px}$) berada di atas breakpoint `sm:` (640px) dan `md:` (768px), sehingga grid produk otomatis melebar menjadi 3 hingga 4 kolom (`sm:grid-cols-3 md:grid-cols-4`).
- Area daftar produk dan keranjang belanja mempertahankan kontainer `overflow-y-auto` mandiri untuk mengakomodasi keterbatasan ruang vertikal ponsel lanskap ($\sim 350\text{px} - 400\text{px}$) dengan lancar.

---

## 11. Touch-First POS Order & Item Notes Architecture

Pencatatan instruksi khusus pesanan pada kasir POS dirancang berdasarkan prinsip Human-Computer Interaction (HCI), ergonomi layar sentuh, dan teori persistensi data transaksional.

### 11.1 Ergonomi Layar Sentuh & Direct Input (HCI Standard)
1. **Pencegahan Distraksi & Entri Catatan Bebas:**
   - Antarmuka difokuskan pada input textarea langsung yang bersih tanpa tombol chip preset yang memadati layar, memberikan keleluasaan penuh bagi kasir untuk mengetik instruksi pesanan yang relevan sesuai kebutuhan toko.
2. **Pencegahan Virtual Keyboard Viewport Occlusion & Auto-Zoom:**
   - Input textarea diformat dengan ukuran font $16\text{px}$ pada mobile (`text-base sm:text-xs`) untuk mencegah safari iOS melakukan *auto-zoom* viewport yang merusak tata letak.
   - Komponen modal menggunakan outer shell `FullScreenModal` terpusat (`desktopSize="sm"`), menjamin tombol aksi ("Batal", "Hapus", "Simpan Catatan") tetap berlabuh di atas keyboard virtual dengan target sentuh $\ge 44\text{px}$.

### 11.2 In-Memory Zero-Latency State & Safeguarded Persistence
1. **Zero-Latency Reactive State:**
   - Penambahan dan perubahan catatan dikelola $100\%$ di memori RAM browser (`useState` pada `POSWorkspace`).
   - Tidak ada network roundtrip atau debounce lag saat kasir menyunting catatan di keranjang.
2. **Hold & Resume Order Synchronization:**
   - Catatan global disimpan ke kolom `pos_held_orders.note`, dan catatan item tersimpan dalam `pos_held_orders.cart_json`.
   - Pembersihan cart (`setCart([])`, `setOrderNote('')`) hanya dieksekusi jika server mengonfirmasi keberhasilan simpan (`res.ok`), melindungi kasir dari kehilangan data draft jika koneksi jaringan terganggu.
3. **Optimistic Checkout with Local Variable Capture:**
   - Sebelum state lokal dibersihkan, nilai catatan diekstrak ke variabel lokal konstan (`const effectiveOrderNote = orderNote.trim() || undefined`).
   - Catatan langsung dipaketkan ke dalam struk instan (0ms) untuk dicetak, sekaligus disinkronkan ke endpoint `/api/pos/order`.

### 11.3 Database Theory & Event-Sourced Storage (Zero Migration)
1. **Item-Level Notes:**
   - Disimpan secara atomik di dalam objek baris produk pada kolom JSONB `orders.items_json[i].note` dan `line_items[i].meta_data[{ key: 'Note', value: '...' }]`.
2. **Global Order Notes:**
   - Disimpan pada kolom JSONB `orders.raw_source_data.notes` dan `orders.raw_source_data.customer_note`.
   - Pola ini menjamin **Zero Schema Migration**, bebas downtime, dan kompatibel 100% dengan ekosistem omnichannel (seperti sinkronisasi WooCommerce dan Accurate ERP).

### 11.4 Standar Cetak Thermal ESC/POS (Anti-Bleed Normal Weight & World-Class Bottom Placement)
- **Catatan Item (Line-Item Note):** Dicetak tepat di bawah baris nama produk dengan indentasi (`• Less ice, gula 50%`) menggunakan font reguler/normal (tanpa emphasized mode `0x1B, 0x45, 0x01`).
- **Catatan Global Pesanan (Order-Level Note):** Dicetak pada **bagian bawah struk** setelah rincian pembayaran & status piutang (dan sebelum Loyalty Rewards / Catatan Kaki Toko) dalam blok bergaris putus-putus (`Catatan Pesanan: Meja 04 - Bawa pulang, titip kasir sampai jam 17:00`). Penempatan ini menjamin alur membaca cepat (*F-Pattern reading*) pelanggan tidak terganggu oleh instruksi panjang sebelum melihat daftar barang belanjaan.

---

## 12. Unified POS Receipt Engine Architecture (Single Source of Truth)

Untuk mencegah fragmentasi antarmuka dan deviasi visual antara pratinjau di layar dengan fisik kertas printer thermal, sistem menerapkan arsitektur terpadu 3 lapis (*Unified Engine*):

### 12.1 Normalisasi Data Terpusat (`lib/pos/receiptDataBuilder.ts`)
Seluruh jalur transaksi (POS Checkout, Layanan Nota & Piutang `POSOrderDetailModal`, Riwayat Pesanan, POSHub Quick Print, dan Z-Report Reprint) **WAJIB** menggunakan `buildReceiptDataFromOrder(order, options)`.
- Mengonsolidasikan pembacaan konfigurasi toko dari `receiptSettings.ts` (nama toko, alamat, telepon, nomor urut item, catatan kaki).
- Memetakan varian, catatan item, kuantitas, harga, diskon, dan subtotal secara seragam.
- **Dukungan Penuh Layanan Nota & Piutang:** Otomatis menghitung `amountPaid`, `outstandingAmount`, dan status penagihan (`STATUS: BELUM LUNAS` beserta `SISA PIUTANG` jika transaksi bertipe tempo/cicilan, atau `STATUS: LUNAS`).
- Mengekstrak catatan global dari berbagai fallback (`order.order_note`, `order.notes`, `raw_source_data.customer_note`, `raw_source_data.notes`).

### 12.2 Single Visual Representation & 100% WYSIWYG
- Fungsi `generateReceiptHtml(receipt, paperSize)` dalam `lib/pos/printerAdapter.ts` bertindak sebagai satu-satunya *template engine* untuk representasi visual HTML.
- **Zero JSX Duplication:** Komponen pratinjau modal (`ReceiptPreviewModal.tsx`) dan live preview pengaturan (`ReceiptSettingsModal.tsx`) merender langsung HTML hasil `generateReceiptHtml` ke dalam *sandboxed iframe*.
- Mengubah format, padding, garis pembatas, atau penempatan blok di `generateReceiptHtml` otomatis memperbarui tampilan pratinjau di modal, live preview di pengaturan, dan cetakan printer sistem via iframe seketika (*zero-drift*).

### 12.3 Dual-Mode Mirroring (ESC/POS Bluetooth & System Printer)
- Generator biner ESC/POS `encodeReceiptToEscPos(receipt, paperSize)` di-mirror 1-to-1 dengan urutan HTML:
  1. Header Toko (Nama, Alamat, Telp)
  2. Metadata (Invoice, Tanggal, Kasir, Pelanggan)
  3. Daftar Item (Nama, Varian, Catatan Item, Qty x Harga, Diskon, Subtotal)
  4. Perhitungan Total (Subtotal, Diskon Promo, Pajak, TOTAL)
  5. Rincian Pembayaran & Piutang (Metode, Tunai, Kembalian, Status Lunas/Belum Lunas, Sisa Piutang)
  6. **Catatan Global Pesanan** (Di bawah pembayaran, sebelum loyalty)
  7. Loyalty Rewards (Tier, Poin Transaksi, Total Saldo Poin)
  8. Catatan Kaki Toko & Branding ("Powered by ShapeUp POS")

---

## 13. POS Workspace Responsive Architecture & Cashier UX Standards (Indonesian Retail Benchmark)

Modul register transaksi kasir (`POSWorkspace.tsx`) dirancang untuk operasional toko retail & F&B intensitas tinggi dengan standar benchmarking POS Indonesia (Moka POS, Pawoon, Majoo, Square).

### 13.1 Split-Screen Layout & Anti-Clipping Minimum Widths
- **Breakpoint Split-Screen:** Diaktifkan mulai layar medium/tablet (`md:` $\ge 768\text{px}$). Katalog produk di sisi kiri (`flex-1 min-w-0`), keranjang struk di sisi kanan.
- **Lebar Panel Keranjang:** Ditetapkan minimal `w-[320px] - w-[340px]` pada breakpoint `md:` (skala `md:w-[330px] lg:w-[360px] xl:w-[390px] 2xl:w-[420px]`) dipadukan dengan `overflow-hidden` dan `min-w-0`.
- **Rasional Anti-Clipping:** Mata uang Rupiah umumnya berjumlah 6–7 digit (`Rp 993.000` / `Rp 1.500.000`). Lebar di bawah 320px berisiko terpotong (*clipped*) ketika kasir memiliki item dengan kuantitas multi-digit, tombol `Hold`, dan tombol checkout berbobot penuh.

### 13.2 Adaptive Multi-Column Catalog Density (Zero Wasted Screen Space)
- Grid kartu produk wajib adaptif mengikuti lebar viewport:
  `grid grid-cols-2 sm:grid-cols-2 md:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-5 3xl:grid-cols-6 gap-3 sm:gap-3.5`
- **Mencegah Masalah "Layar Penuh Sisa Ruang":** Pada monitor widescreen desktop/PC kasir (1080p/1440p), grid 5–6 kolom memastikan kartu produk berukuran rapat, proporsional, dan tidak melar berlebihan, sehingga kasir dapat memindai 15–24 produk sekaligus tanpa scroll berlebih.

### 13.3 Lean Bill Summary & Separation of Concerns (Diskon Item vs Diskon Global)
- **Baris TOTAL Duplikat Dihapus:** Menghilangkan baris teks `TOTAL` statis. Grand total diintegrasikan langsung ke dalam tombol checkout: `[ Bayar • Rp 993.000 → ]`.
- **Pemisahan Mutlak Diskon Global:**
  - `🏷️ Diskon Global` murni membaca `globalDiscountAmount > 0` (input dari modal diskon pesanan), bukan total akumulasi item discount. Jika belum ada diskon global, tombol hijau `[+ Diskon Global]` tetap tersedia.
  - Potongan diskon per-item tidak dimunculkan sebagai baris tersendiri di ringkasan footer agar tidak memenuhi ruang vertikal; cukup ditampilkan pada baris item dengan tanda harga coret (*strikethrough*).
- **Tampilan `Sub-Total` Keranjang (`netSubtotal`):** Karena diskon per-item sudah langsung diterapkan pada masing-masing baris item (*strikethrough*) dan tidak dimunculkan sebagai baris terpisah di footer, baris `Sub-Total ({totalItemCount} item)` di footer keranjang wajib menampilkan `netSubtotal = Math.max(0, subtotal - itemDiscountTotal)` agar sinkron dengan total harga bersih item di keranjang. Sementara itu, payload checkout `/api/pos/order` dan data struk tetap menggunakan gross `subtotal`, `discount_amount` (`itemDiscountTotal + globalDiscountAmount`), dan `grand_total` untuk menjaga konsistensi buku besar dan struk.

### 13.4 Primary Action UX Psychology (High-Contrast Royal Blue)
- **Tombol Bayar Utama:** Menggunakan **Solid Royal Blue (`bg-blue-600 hover:bg-blue-700 active:bg-blue-800 text-white`)** dengan kontras chip nominal `bg-blue-800/50`.
- **Psikologi UX Kasir:** Warna biru tegas adalah standar industri (Moka POS `#2B6CB0` & Square POS) yang melambangkan transaksi finansial resmi, dapat dibaca jelas dari sudut pandang kasir miring (*glanceable*), dan tidak membuat mata lelah dibandingkan warna pink/magenta/pastel informal.
- **Indikator Shift Belum Buka:** Jika shift belum dibuka, tombol otomatis berubah menjadi kuning/amber peringatan (`bg-amber-600`) dengan teks `Buka Shift Dulu 🔑`.

### 13.5 Item Auto-Wrap & Full-Width Multiline Notes
- Nama produk yang panjang menggunakan `line-clamp-2 break-words` agar varian dan harga kanan tidak pernah terdorong keluar layar.
- Catatan khusus item (`item.note`) dipajang sebagai balok terpisah full-width di bawah harga dengan `break-words whitespace-normal` agar instruksi dapur/gudang panjang tidak terpotong elipsis (`...`).

---

## 14. POS Price Floor Guard & Manager Override Architecture (World-Class Retail Benchmark)

Modul proteksi batas harga (*Price Floor Guard*) dirancang mengacu pada standar POS kelas dunia (Odoo POS, Microsoft Dynamics 365 Commerce, Oracle Micros Simphony, SAP Point of Sale) untuk melindungi margin bisnis dan mencegah penjualan di bawah modal (HPP) tanpa persetujuan berwenang.

### 14.1 Zero-Knowledge Cashier Principle (Kerahasiaan Angka HPP)
- **Aturan Kerahasiaan:** Kasir **DILARANG KERAS** melihat nominal angka HPP (*cost price*) atau angka harga minimum di antarmuka kasir.
- **Implementasi UX:**
  - Evaluasi $P_{\text{net}} < \text{HPP}$ dihitung secara boolean di memori komponen kasir.
  - Saat pelanggaran terjadi, antarmuka hanya menampilkan indikator minimal:
    `⚠️ Harga di bawah batas minimum`
  - Tombol simpan dinonaktifkan atau digantikan tombol `🔐 Minta Otorisasi`.
  - Nominal HPP tetap tersembunyi dari pandangan kasir maupun pelanggan di meja kasir.

### 14.2 Dual-Tier Hierarchy: Global Enforcement vs Per-Product
- **Global Toggle (`global_enabled`):**
  - Jika aktif: seluruh katalog produk otomatis terkunci batas HPP-nya tanpa pengecualian.
  - Pada modal edit produk, saklar `prevent_below_hpp` terkunci aktif (*disabled with notice*).
- **Per-Product Toggle (`products.prevent_below_hpp`):**
  - Jika pengaturan global nonaktif: proteksi hanya berlaku untuk produk-produk yang saklarnya diaktifkan secara manual.
- **Dual-Write Resilience:**
  - Konfigurasi disimpan ke tabel `price_guard_settings` dan di-mirror ke tabel `integrations` (`platform_name = 'pos_price_guard'`) dengan *in-memory cache* (TTL 60 detik) untuk menjamin operasional kasir tetap berjalan instan (0ms).

### 14.3 Flexible Authorization Checklist Matrix
Bentuk otorisasi ditentukan oleh checklist mandiri di Pengaturan POS (`/settings/pos`):

| `require_approver_pin` | `require_reason` | Perilaku Antarmuka Kasir | Status Sistem |
| :---: | :---: | :--- | :--- |
| **OFF** | **OFF** | **Hard Block:** Tombol Simpan disabled. Kasir mutlak dilarang menjual di bawah HPP. | Blokir Total |
| **ON** | **OFF** | **PIN Only:** Kasir memilih nama Approver dan memasukkan 6 digit PIN. | Otorisasi Cepat |
| **OFF** | **ON** | **Reason Only:** Kasir memasukkan alasan teks bebas (tersimpan ke audit trail). | Self-Attestation |
| **ON** | **ON** | **Dual Factor:** Kasir wajib memilih Approver, memasukkan PIN, dan mengisi alasan. | Proteksi Maksimal |

### 14.4 Personal 6-Digit Approver PIN & Rate-Limited Lockout
- **Model PIN Personal:** PIN bersifat pribadi per approver (Owner selalu berstatus approver; staf dapat ditunjuk sebagai approver melalui Pengaturan POS atau izin `can_approve_pos`).
- **Kriptografi:** PIN 6 digit di-hash menggunakan algoritma `scrypt` berkekuatan tinggi dengan garam kriptografis (*salt*) unik per baris di tabel `pos_approver_pins`.
- **Proteksi Brute-Force (Lockout):** Jika PIN salah 5 kali berturut-turut, akun approver terkunci selama 5 menit (`locked_until`).
- **Self-Service PIN:** Approver mengatur/memperbarui PIN-nya sendiri melalui menu **PIN Otorisasi POS Saya** di Pengaturan Staf (`/settings/staff`) dengan verifikasi kata sandi akun untuk mencegah pembajakan sesi. Owner/Admin memiliki wewenang untuk me-reset PIN staf jika lupa.

### 14.5 Omnichannel Global Discount Gating
- Diskon global keranjang belanja memiliki saklar independen (`require_global_discount_auth`, default OFF).
- Jika diaktifkan, penerapan diskon global keranjang (persen maupun nominal) wajib melewati alur otorisasi manajer sebelum diterapkan dan sebelum pesanan dapat dibayar.

### 14.6 Pure Append-Only Audit Trail (`price_override_logs`)
Setiap kali otorisasi disetujui (baik item harga satuan maupun diskon global):
- Dicatat permanen ke tabel `public.price_override_logs` mencakup:
  - `business_id`, `shift_id`, `requested_by` (kasir), `approved_by` (approver)
  - `trigger` (`'line_price'` / `'global_discount'`), `product_id`, `qty`, `requested_net_price`, `cost_snapshot`
  - `reason` (alasan teks bebas) dan `created_at`
- **Keamanan RLS:** Tabel ini dilindungi RLS ketat; hanya Owner dan Admin yang dapat melihat riwayat log untuk audit internal, sedangkan kasir hanya dapat meng-insert rekaman log saat otorisasi berhasil.

### 14.7 Server-Side Enforcement (HTTP 422 Unprocessable Entity)
- Validasi tidak hanya mengandalkan JavaScript di browser klien kasir.
- Endpoint `POST /api/pos/order` memvalidasi ulang seluruh baris pesanan terhadap HPP dan status otorisasi di database. Jika terdapat item di bawah HPP yang belum diotorisasi atau token otorisasi tidak valid, transaksi ditolak dengan HTTP 422.

### 14.8 Atomic Auto-Apply & Auto-Dismiss UX Standard (Zero Drop State)
- **Komitmen Atomik Instan (Atomic Auto-Commit):**
  Saat otorisasi manajer/approver berhasil divalidasi (PIN valid):
  1. Payload otorisasi (`authRecord`) didaftarkan ke state otorisasi (`authorizations.set(...)`).
  2. Nilai diskon baru (`discountType` & `discountValue` atau harga bersih item) **wajib langsung di-commit secara atomik ke state keranjang belanja** di dalam `onSuccessCallback`.
  3. Modal otorisasi DAN modal pengeditan langsung tertutup bersamaan (*auto-dismiss*), mengembalikan kasir langsung ke layar kasir utama dengan nilai diskon yang sudah terpasang rapi di keranjang (0 redundant click). Dilarang keras menutup modal tanpa meng-commit state nilai diskon.
- **Wajib Otorisasi Ulang Saat Nilai Diubah (Re-Authorization on Modification):**
  - **Diskon Global:** Jika kasir membuka kembali modal diskon global dan mengubah nilai atau tipe potongan (`isValueChanged === true`), status otorisasi lama otomatis menjadi tidak valid (`isApproved = false`). Tombol berubah menjadi `🔐 Minta Otorisasi Diskon` dan manajer wajib mengotorisasi ulang nilai diskon yang baru.
  - **Item Keranjang:** Jika kasir membuka kembali modal edit item dan menurunkan harga bersih lebih rendah daripada harga yang diotorisasi sebelumnya (`netUnitPrice < previousApprovedPrice`), status otorisasi otomatis batal dan wajib meminta otorisasi baru.
  - **Penghapusan Diskon:** Jika kasir menghapus diskon (nilai = 0 atau tombol Hapus), diskon dibatalkan dan rekaman otorisasi terkait dihapus dari memori keranjang tanpa memerlukan PIN.

---

## 15. POS Held Orders Lifecycle, Anti-Duplication Upsert & Auto-Cleanup Standard

Dalam operasional ritel & kasir yang sibuk, pelanggan sering kali menunda pembayaran sementara untuk mengambil barang tambahan (*Hold Order*). Sistem POS ShapeUp CRM menerapkan standar baku untuk mengelola siklus hidup pesanan tertahan (*Held Orders*) agar tercegah dari duplikasi dan data yatim (*orphan drafts*):

### 15.1 In-Place Upsert Anti-Duplikasi (Zero Duplication)
- **Pelacakan Status Aktif (`activeHoldId`):**
  - Ketika kasir me-resume pesanan tertahan dari modal draf via `handleResumeHoldOrder(h)`, sistem wajib menyimpan `h.id` ke dalam React state `activeHoldId`.
  - Di atas keranjang belanja ditampilkan indikator visual yang jelas (`📥 Mengedit Draft Hold`) dan tombol aksi utama berubah label menjadi **"Update Hold"** (dengan aksen warna amber).
- **In-Place Update di Database (`pos_held_orders`):**
  - Saat kasir menekan tombol "Update Hold", endpoint `POST /api/pos/hold` memeriksa keberadaan parameter `hold_id`.
  - Jika `hold_id` valid, endpoint mengeksekusi perintah SQL `.update(...)` pada baris yang sama (bukan membuat baris baru).
  - Kolom timestamp `created_at` diperbarui ke waktu sekarang (`now()`) agar draf yang baru saja diupdate otomatis naik ke urutan teratas pada daftar draf kasir.
  - Di sisi antarmuka, state lokal `heldOrders` menggantikan entri lama secara *in-place*, sehingga jumlah transaksi tertahan tetap konsisten (1 draf) tanpa duplikasi ganda.

### 15.2 Auto-Cleanup Saat Transaksi Selesai (Zero Orphan Records)
- Ketika kasir menyelesaikan pembayaran atas keranjang yang berasal dari draf hold (`activeHoldId !== null`):
  - Sistem langsung mengosongkan keranjang dan menampilkan struk pembayaran (0ms latency bagi kasir & pembeli).
  - Secara bersamaan, sistem memicu pembersihan draf di latar belakang (*Optimistic Fire-and-Forget*):
    `POST /api/pos/hold` dengan body `{ action: 'delete', hold_id: completedHoldId }`.
  - Draf tersebut otomatis terhapus dari tabel `pos_held_orders` dan hilang dari modal draf kasir, mencegah draf basi yang sudah lunas dibuka kembali secara tidak sengaja.

### 15.3 Isolasi Multi-Tenant Kebal RLS (`dbClient = supabaseAdmin || supabase`)
- Untuk mencegah draf gagal tersimpan/ter-update akibat latensi sinkronisasi kolom `profiles.active_business_id` pada akun staf kasir, endpoint `/api/pos/hold` menggunakan `dbClient = supabaseAdmin || supabase`.
- Operasi database selalu diproteksi secara ketat dengan filter ganda `.eq('id', hold_id).eq('business_id', businessId)`. Integritas *multi-tenant* tetap terisolasi 100% dan proses *upsert* dijamin kebal kegagalan otentikasi sesi.

### 15.4 Parallel Initial Loading (0ms Latency Overhead)
- Saat antarmuka POS pertama kali dimuat (`POSWorkspace.tsx`), pemanggilan `GET /api/pos/hold` disatukan ke dalam `Promise.all` bersama katalog produk, kategori, dan bagan akun.
- Kasir yang melakukan *refresh browser* atau membuka sesi kasir baru akan langsung melihat jumlah draf aktif tanpa latensi jaringan tambahan.

---

## 16. Odoo-Style High-Throughput Cashier Payment Screen & Ergonomic Keypad Engine

Untuk mentransformasi antarmuka pembayaran kasir dari form input statis menjadi mesin transaksi berkecepatan tinggi (*high-throughput terminal*) dengan target waktu penyelesaian (*Average Handling Time* / AHT) $< 4$ detik, sistem menerapkan arsitektur Odoo-style payment engine terpadu:

### 16.1 Left Keypad & Right Canvas Layout (Odoo Terminal Architecture)
- **Rasio Layar 38% Kiri : 62% Kanan:**
  - **Panel Kiri (38% - Action & Control Pad):**
    - Baris Saklar Toggle Metode Pembayaran (`handleToggleTender`).
    - Kartu info pelanggan riil (`customerName`, `customerPhone`).
    - Tombol cepat Split Bill (`[ ✂ Split Tagihan ]`).
    - Keypad numerik sentuh 4-kolom berukuran besar ($\ge 54\text{px}$) dengan digit `1–9`, tombol cepat pecahan uang `+10k`, `+20k`, `+50k`, tombol `0`, `000`, dan `⌫ Backspace`.
    - Footer aksi: Tombol `Batal (Esc)` dan tombol utama `Validate (Enter / Spasi)` berlatar ungu khas Odoo (`#714B67`).
  - **Kolom Kanan (62% - Display Canvas):**
    - Display Grand Total Tagihan raksasa berwarna hijau emerald kontras tinggi di bagian paling atas.
    - Banner mode Split Bill aktif (dengan tombol Ubah & Reset jika aktif).
    - Status Dua Arah (Sisa Tagihan vs Kembalian).
    - Daftar Baris Pembayaran Aktif Datar (*Flat Seamless List*) tanpa kotak berlapis.
    - Footer rincian: Total Terbayar dan Status Pelunasan (`LUNAS`, `BELUM LUNAS`, `LEBIH`).
- **100dvh Zero-Scroll:** Seluruh antarmuka terkunci pada tinggi viewport perangkat tanpa scrollbar halaman luar.

### 16.2 Toggle On/Off Tender Switch (Panel Kiri) vs Right-Canvas Focus Activation
- **Panel Kiri (Saklar Switch On/Off):**
  - Mengklik chip metode pembayaran di panel kiri berfungsi murni sebagai **Toggle Saklar**:
    - **Saat MATI (Belum dipilih):** Tombol berlatar putih dengan badge `+ Nyalakan`. Mengkliknya akan **MENYALAKAN** metode tersebut (menambahkan baris baru ke daftar pembayaran dan mengalokasikan sisa tagihan).
    - **Saat NYALA (Sudah ada):** Tombol berlatar hijau emerald dengan badge `● Nyala` dan nominalnya. Mengklik kembali tombol ini akan **MEMATIKAN / MENGHAPUS** baris pembayaran tersebut dari daftar pembayaran.
- **Kolom Kanan (Aktivasi Fokus Edit Numpad):**
  - Pemilihan baris yang sedang diedit angkanya oleh numpad dilakukan dengan **mengklik baris pembayaran di kolom kanan** (`onClick={() => { setActiveLineId(line.id); setIsFirstTouch(true); }}`).
  - Baris yang sedang terfokus memiliki badge emerald `● Diedit` dan efek highlight visual (`ring-2 ring-emerald-500/20`) sehingga kasir tahu persis pengetikan numpad akan mengubah baris mana.

### 16.3 Numpad Cash Input & Overpayment Retention (Anti-Reset Standard)
- **Pertahankan Nominal Riil Input Kasir (`cashReceived`):**
  - Ketika kasir menginput nominal uang tunai yang melebihi tagihan (misal: sisa tagihan Rp 184.390, kasir mengetik lembaran uang Rp 200.000 atau Rp 9.000.000):
    - Pada baris Tunai di kolom kanan dan badge panel kiri, angka yang ditampilkan **TETAP NOMINAL RIIL** yang diinput kasir (`formatIDR(line.cashReceived)`), **DILARANG KERAS** di-clamp/reset ke total tagihan di UI agar kasir tidak bingung.
    - Porsi penutupan tagihan dicatat di `line.amount` (Rp 184.390), dan kelebihan pembayaran otomatis dialirkan ke kartu **Kembalian (Change)**.
- **Perlindungan Multi-Tender (Zero Unintentional Zeroing):**
  - Pada transaksi split 2 metode (misal: Transfer Rp 50.000 + Tunai sisa Rp 50.000), jika kasir mengetik uang tunai melebihi sisa tagihan (misal Rp 100.000):
    - Metode Transfer yang Rp 50.000 **TIDAK BOLEH di-nol-kan**.
    - Baris Tunai mengalokasikan Rp 50.000 untuk menutup sisa tagihan, menerima uang tunai Rp 100.000, dan menghasilkan kembalian Rp 50.000.

### 16.4 Flat Seamless List & Zero-Scrollbox Architecture
- **Eliminasi "Box di Dalam Box":**
  - Menghapus pembungkus border 2px tebal per baris (`rounded-2xl border-2`).
  - Baris pembayaran disusun dalam format list datar (*flat list*) dengan pembatas halus (`divide-y divide-slate-100`) yang menyatu elegan dengan canvas box utama.
- **Zero-Scrollbox Utility:**
  - Mengganti `max-h-72` kaku dengan `flex-1` agar memanfaatkan tinggi penuh viewport.
  - Menerapkan utilitas peredam scrollbar lintas-browser: `[scrollbar-width:none] [-ms-overflow-style:none] [&::-webkit-scrollbar]:hidden`.
  - Bilah abu-abu vertikal (scroll box) hilang 100%, namun kasir tetap dapat men-scroll dengan mulus jika baris transaksi sangat banyak.

### 16.5 First-Touch Auto-Replace & Auto-Redistribution
- **Auto-Replace on First Touch (`paymentKeypadCalculator.ts`):** Saat kasir memilih atau berpindah ke suatu baris pembayaran yang sudah memiliki nilai prefilled, sentuhan pertama pada tombol angka numpad langsung **menimpa (*overwrite*)** nilai lama. Sentuhan berikutnya beralih ke mode *append*.
- **Auto-Redistribution on Delete:** Ketika kasir mematikan/menghapus baris tender:
  - Jika tersisa 1 baris, baris tersebut otomatis memperluas alokasinya kembali ke nilai tagihan penuh.
  - Jika tersisa beberapa baris, sisa nominal yang bebas otomatis didistribusikan ke baris aktif.

### 16.6 Dedicated Receipt Modal (`isReceiptDetailsOpen`)
- Tombol `🧾 Rincian Pesanan (X)` diletakkan di navbar atas.
- Mengklik tombol ini membuka modal pop-up dialog berlatar blur yang menampilkan seluruh menu, varian, dan harga secara terpisah. Jika daftar belanjaan sangat panjang, daftar dapat di-scroll di dalam pop-up tanpa merusak tata letak layar utama pembayaran kasir.

### 16.7 Headless Global Keyboard Shortcuts
- Numpad 0–9 memasukkan digit angka.
- Backspace menghapus digit terakhir; Delete / C mereset ke 0; Escape menutup modal (jika nilai 0).
- Enter atau Spasi mengeksekusi validasi transaksi.
- Pintasan `Alt + 1..n` mengoperasikan saklar Toggle metode pembayaran secara instan tanpa menggunakan mouse.

---

## 17. Enterprise POS Returns, Granular Exchanges & Contra-Revenue Accounting Engine

Untuk menghadirkan alur retur, tukar guling (exchange), dan penerbitan nota kredit (*Credit Note*) kelas enterprise setara Square, Shopify POS, dan Lightspeed Retail, sistem menerapkan mesin retur terdesentralisasi berbasis event sourcing dengan integritas akuntansi *contra-revenue*:

```
                               ┌─────────────────────────────────────────────────────────────┐
                               │                    PELANGGAN RETUR / TUKAR                  │
                               └──────────────────────────────┬──────────────────────────────┘
                                                              │
                                            [ Validasi Kebijakan Toko & Sisa Qty ]
                                            [ Manager PIN Gate jika Melebihi Batas ]
                                                              ▼
                               ┌─────────────────────────────────────────────────────────────┐
                               │       Kalkulasi Kuotasi Retur Adil (Prorated Discount)      │
                               │           Gross Price - Line Discount - Order Prorated      │
                               └──────────────────────────────┬──────────────────────────────┘
                                                              │
                    ┌─────────────────────────────────────────┴─────────────────────────────────────────┐
                    ▼                                                                                   ▼
      [ DISPOSISI BARANG FISIK ]                                                          [ SETTLEMENT RESOLUTION ]
  ┌───────────────────────────────────┐                                               ┌───────────────────────────────────┐
  │ • Restock (Rak Display / Main)    │                                               │ • Refund Kas (Laci / Bank)        │
  │ • Karantina (Inspeksi Mutu)       │                                               │ • Store Credit (Buku Besar Saldo) │
  │ • Buang / Rusak (Beban Kerugian)  │                                               │ • Tukar Barang (Exchange Catalog) │
  └─────────────────┬─────────────────┘                                               └─────────────────┬─────────────────┘
                    │                                                                                   │
                    ▼                                                                                   ▼
      [ Mutasi Stok (stock_moves) ]                                                       [ Journal Entries (Contra-Rev) ]
      - status: done, bucket sesuai                                                       - Dr. 401100 Potongan & Retur
      - trigger perbarui rak/varian                                                       - Cr. 101xxx / 203xxx (Refund)
                                                                                          - Dr. 104000 Persediaan / Cr. HPP
```

### 17.1 Granular Partial Returns & Single Source of Truth (`pos_returns`, `pos_return_items`)
- **Pemisahan dari Void Nota Penuh:**
  - Pembatalan nota penuh (*order void/refund*) membatalkan seluruh pesanan sekaligus.
  - Retur granular memungkinkan pengembalian **sebagian item** ($1$ dari $5$ item), kuantitas parsial ($2$ dari $10$ pcs), serta alasan retur independen per baris.
- **Append-Only Event Sourcing:**
  - Setiap transaksi retur menghasilkan header `pos_returns` baru dengan penomoran unik format `RET-YYMMDD-XXXX` (atau Credit Note `CN-YYMMDD-XXXX`).
  - Rincian item yang diretur dicatat dalam `pos_return_items` yang mengunci harga satuan asli, diskon prorata, nominal bersih yang dikembalikan, kuantitas retur, kondisi barang (*disposition*), dan alasan retur.
  - Sisa kuantitas barang yang dapat diretur (`returnable_qty`) dihitung dinamis melalui view `v_pos_returnable_items` (`original_qty - SUM(returned_qty)`). Item yang kuantitas retur kumulatifnya sudah mencapai kuantitas beli awal otomatis terkunci (*disabled*).

### 17.2 Triad Disposisi Fisik Barang (`restock`, `quarantine`, `discard`)
Setiap baris barang yang diretur wajib ditentukan disposisi fisiknya:
1. **Restock (`restock` $\rightarrow$ Rak Toko / Gudang Utama):**
   - Barang dalam kondisi prima dan layak jual kembali.
   - Menginsert mutasi `stock_moves` dengan `bucket = 'main'`, `type = 'receipt'`, `status = 'done'`.
   - Trigger database `sync_product_stock_from_moves` otomatis menambah stok fisik rak pajangan (`products.stock_quantity` dan `product_variants.stock_quantity`).
2. **Karantina (`quarantine` $\rightarrow$ Gudang Karantina & Mutu):**
   - Barang membutuhkan inspeksi mutu lebih lanjut atau klaim garansi vendor.
   - Menginsert mutasi `stock_moves` dengan `bucket = 'quarantine'`, `type = 'receipt'`, `status = 'done'`.
   - Stok karantina dicatat terisolasi tanpa mencemari stok siap jual di rak toko utama.
3. **Pemusnahan / Rusak Total (`discard` $\rightarrow$ Beban Kerusakan):**
   - Barang rusak parah, kedaluwarsa, atau pecah dan tidak dapat dijual lagi.
   - Tidak menambah stok rak display. Nilai HPP barang langsung diakui sebagai beban kerugian barang rusak/kedaluwarsa.

### 17.3 Matematika Diskon Prorata Adil (*Fair Prorated Refund Mathematics*)
Untuk mencegah pengembalian dana yang melebihi jumlah uang yang dibayarkan pelanggan saat pembelian awal dengan diskon global/kupon, harga bersih pengembalian per unit dihitung secara matematis via `lib/pos/returns/engine.ts`:

$$\text{Line Gross} = \text{Unit Price} \times \text{Item Qty}$$
$$\text{Line Discount} = \text{Item Discount}$$
$$\text{Order Prorated Discount} = \text{Global Discount} \times \left( \frac{\text{Line Gross} - \text{Line Discount}}{\sum (\text{Line Gross} - \text{Line Discount})} \right)$$
$$\text{Net Return Per Unit} = \frac{(\text{Line Gross} - \text{Line Discount}) - \text{Order Prorated Discount}}{\text{Item Qty}}$$

Kasir dan pelanggan dijamin menerima nominal pengembalian yang 100% adil dan presisi hingga pembulatan rupiah terdekat tanpa risiko kebocoran kas toko.

### 17.4 Biaya Restocking & Pengecualian Cacat (*Restocking Fee & Defective Waiver*)
- Kebijakan toko (`pos_return_policies`) dapat menerapkan biaya penanganan (*restocking fee*) berupa persentase (misal $10\%$) atau nominal tetap.
- **Defective Waiver:** Jika alasan retur pelanggan adalah barang rusak/cacat pabrik (`reason === 'defective'`), sistem secara otomatis **menghapuskan biaya restocking ($0\%$)** sebagai bentuk perlindungan hak konsumen.
- Biaya restocking diakui sebagai pendapatan lain-lain toko (`403000 Pendapatan Lain-lain` atau `401100 Potongan Retur`).

### 17.5 Tukar Guling (Granular Exchanges) & Anti-Unsecured Debt Standard
- Pelanggan dapat menukar barang lama dengan barang pengganti dari katalog toko secara langsung dalam 1 sesi modal.
- **Net Balance Formulation:**
  $$\text{Net Balance} = \text{Total Replacement Items Value} - \text{Total Refund Value}$$
- **Aturan Selisih:**
  1. **Tukar Tambah / Nilai Naik ($\text{Net Balance} > 0$):**
     Pelanggan wajib membayar selisih kekurangan di kasir saat itu juga. Transaksi mewajibkan input baris tender pembayaran tunai/non-tunai yang valid. **DILARANG KERAS** membiarkan nota tertutup dalam status piutang tanpa jaminan (*unsecured debt*).
  2. **Tukar Turun / Nilai Turun ($\text{Net Balance} < 0$):**
     Sisa kelebihan dana dikembalikan kepada pelanggan melalui pengembalian kas (Laci/Bank) atau diterbitkan sebagai Saldo Kredit Toko (*Store Credit*).
  3. **Tukar Pas ($\text{Net Balance} = 0$):**
     Transaksi selesai tanpa pertukaran dana. Mutasi stok barang lama masuk dan barang baru keluar dicatat secara berpasangan.

### 17.6 Buku Besar Saldo Kredit Toko (*Store Credit Ledger*)
- Jika pelanggan memilih pengembalian dana berupa Saldo Kredit Toko (*Store Credit* / Nota Kredit Gantung):
  - Sistem membuatkan atau mengaitkan ke akun saldo pelanggan di `customer_store_credits` (`customer_id`, `balance`).
  - Mutasi penambahan saldo dicatat di `store_credit_ledger` (`entry_type = 'credit'`, `amount`, `source_type = 'pos_return'`).
  - Secara akuntansi, dicatat sebagai Liabilitas Deposit Pelanggan (`203000 Uang Muka / Deposit Pelanggan` Cr).
- **Penebusan Saldo Aman:** Saat saldo kredit digunakan kembali pada transaksi belanja berikutnya, fungsi penebusan mengunci baris pelanggan dengan PostgreSQL `FOR UPDATE` untuk mencegah *race condition* dan pembelanjaan ganda (*double spending*).

### 17.7 Standar Jurnal Akuntansi Kontra-Pendapatan (*Contra-Revenue Accounting Identity*)
Pengembalian barang retur **DILARANG KERAS** membalikkan (*overwrite*) atau mengedit transaksi penjualan awal `401000`. Sesuai Standar Akuntansi Keuangan (SAK/GAAP):
- **Jurnal Retur Penjualan (Header Retur):**
  - **Debit:** `401100 Potongan & Retur Penjualan` (Akun Kontra-Pendapatan) $\rightarrow$ Sebesar nilai bersih barang yang diretur.
  - **Debit/Kredit:** `103000 Piutang Usaha` $\rightarrow$ Menyeimbangkan pembalikan piutang jika pesanan awal belum lunas.
  - **Kredit:** `101000 Kas Laci` / `101200 Bank` (jika refund kas) ATAU `203000 Deposit Pelanggan` (jika Store Credit).
  - **Kredit:** `403000 Pendapatan Restocking Fee` (jika ada potongan biaya penanganan).
- **Jurnal Pemulihan Persediaan & HPP (Stok Layak Jual):**
  - Untuk barang yang direstock ke rak toko (`bucket = 'main'`):
    - **Debit:** `104000 Persediaan Barang Dagang` $\rightarrow$ Sebesar HPP asli barang.
    - **Kredit:** `500000 Beban Pokok Penjualan (HPP)` $\rightarrow$ Sebesar HPP asli barang.

### 17.8 Otorisasi Manager PIN Gate (`pos_approver_pins`) & Policy Engine
- Konfigurasi kebijakan toko (`pos_return_policies`) tersimpan per unit bisnis (`window_days`, `require_receipt`, `manager_pin_required_for_defective`, `restocking_fee_percent`, dll).
- Jika transaksi retur melanggar batas (misal: melewati batas hari retur, retur item non-returnable, atau retur bernilai di atas plafon kasir), sistem memunculkan pop-up otorisasi manajer secara modular (`ManagerPinModal.tsx`).
- Otorisasi divalidasi ke tabel `pos_approver_pins` yang terenkripsi dan terlindung dari serangan *brute force* (lockout otomatis setelah 5 kegagalan).

### 17.9 Skema Varian PostgreSQL: Standar Kolom `name` (Anti-Crash 42703)
- Pada tabel `product_variants` di Supabase/PostgreSQL, kolom nama varian adalah **`name`** (bukan `title`).
- Memanggil `select('..., product_variants(id, title, ...)')` menyebabkan *fatal database error* `PostgreSQL 42703 (column product_variants_1.title does not exist)`.
- **Standar Wajib:** Kueri relasi varian wajib memanggil `product_variants(id, name, price, stock_quantity)` dengan fallback JavaScript `v.name || v.title`.

### 17.10 Zero-Latency UI Extraction & Seamless Stepper Experience
- **Instant Client-Side Extraction:**
  Saat modal retur dibuka (`POSReturnModal.tsx`), komponen **TIDAK MENUNGGU** roundtrip server untuk menampilkan daftar produk. Sistem mengekstrak `order.items_json` secara sinkronus pada saat *mount* (`computeReturnableLines`), sehingga antarmuka kasir terbuka dalam **0ms** tanpa blank screen.
- **Whole-Row Click Target & Checkbox Integration:**
  Setiap baris barang belanjaan dapat diklik di seluruh area baris untuk mengaktifkan/menonaktifkan seleksi retur, dilengkapi tombol stepper kuantitas yang intuitif.
- **Thermal Credit Note Auto-Print:**
  Setelah retur disetujui, kasir dapat langsung mencetak Nota Kredit (Credit Note) berformat ESC/POS atau HTML via printer thermal Bluetooth / Desktop.

---

## 18. POS Hub to Workspace Instant Transition & Speculative Prefetching Architecture

Untuk mengeliminasi latensi perpindahan dari halaman manajemen sesi kasir (`POSHub.tsx`) menuju ruang kerja kasir (`POSWorkspace.tsx`) dari $1.200\text{ms} - 3.500\text{ms}$ menjadi $< 16\text{ms}$ (instant 1-frame), sistem menerapkan arsitektur **5-Pillar Zero-Latency POS Transition** yang setara standar **Square POS, Shopify POS, Toast, dan Odoo 17/18**:

### 18.1 Shared Session State Handoff (`POSContainer.tsx`)
- Objek sesi kasir (`activeShift`), Bagan Akun Kas & Bank (`accounts`), nomor laci register (`posRegisters`), serta nama kasir (`cashierName`) diangkat (*lifted state*) pada `POSContainer.tsx`.
- Saat tombol **"Buka Register Kasir"** ditekan, state tersebut diteruskan langsung ke `POSWorkspace.tsx` melalui `preloadedSession`.
- **Dilarang Keras:** Memaksa `POSWorkspace` melakukan *cold-mount fetch* ulang terhadap data shift dan akun yang sudah dimuat oleh `POSHub`.
- Ketika kasir menekan tombol kembali ke Hub, state sesi kasir mutakhir dikembalikan secara simetris sehingga `POSHub` tidak kehilangan konteks sesi.

### 18.2 3-Tier Reactive POS Catalog Store (`lib/posCatalogStore.ts`)
Mengadopsi pola sukses direktori pelanggan dengan 3 tingkatan penyimpanan:
1. **L1 RAM Cache:** Memori volatile JavaScript per `businessId` untuk akses $0\text{ms}$ saat kasir berpindah layar atau bolak-balik antara kasir dan hub.
2. **L2 `sessionStorage`:** Persistensi instan saat browser di-refresh (`su_pos_cat_v1_${businessId}`) dengan mekanisme *quota guard* (stripping deskripsi panjang untuk dataset $> 500$ baris).
3. **BroadcastChannel Cross-Tab Sync:** Sinkronisasi mutasi katalog dan pengurangan stok fisik (`shapeup_pos_catalog_sync_v1`) lintas tab browser.

### 18.3 Speculative Idle Prefetching di `POSHub.tsx`
- Memanfaatkan *think-time* kasir saat berada di Hub (misal: melihat saldo kas laci, mengecek Z-report, atau membuka shift baru) untuk menjalankan `prefetchPosCatalog(supabase, businessId)` di latar belakang.
- **True Idle Scheduling:** Wajib dijadwalkan via `requestIdleCallback` (dengan fallback `setTimeout 1500ms`) agar unduhan katalog tidak bersaing memperebutkan koneksi HTTP atau CPU selama render awal POS Hub.
- Saat kasir menekan tombol menuju transaksi, seluruh data produk dan kategori telah selesai diunduh dan ter-hydrate $100\%$ di RAM L1.

### 18.4 Instant App-Shell & Zero Black-Screen Standard
- **Larangan Full-Screen Blocking Spinner:** Dilarang menggunakan pola `if (loadingInit) return <FullScreenSpinner />` yang menampilkan layar hitam penuh dan merusak memori kerja (*working memory*) kasir.
- Seluruh antarmuka kasir (Navbar atas, Input pencarian, Tab Kategori, Panel Keranjang, dan Keypad) wajib tampil instan dalam $< 16\text{ms}$ (1 frame @ 60Hz).
- Jika katalog sedang dimuat pada kunjungan perdana (*cold boot*), sistem merender *skeleton grid* beranimasi halus murni di area kartu produk tanpa memblokir interaksi keranjang dan kontrol lainnya.
- **Deferred Secondary Hydration:** Fitur sekunder (`unpaidOrdersCount`, `heldOrders`, `loyaltySettings`, `priceGuardSettings`, `customer_metrics`) dijalankan di latar belakang secara *non-blocking*.

### 18.5 DOM Windowing pada Grid & List Produk (`VISIBLE_BATCH = 60`)
- Berdasarkan prinsip efisiensi `high-cardinality-data`: pencarian teks dan filter kategori tetap memindai $100\%$ populasi produk di memori RAM, namun elemen JSX yang di-mount ke DOM dibatasi pada **60 item pertama** (`visibleProducts`).
- Guliran kasir (*scrolling*) memicu penambahan batch secara otomatis (`visibleProductCount += 60`), mencegah pembekuan *main thread* (*Long Animation Frame*) pada katalog dengan ribuan produk.

### 18.6 Optimistic Local Stock Mutation & Self-Healing Fallback
- **Optimistic Local Stock:** Sesaat setelah checkout kasir sukses, sistem langsung mengurangi saldo fisik produk dan varian terkait di `posCatalogStore` secara lokal ($0\text{ms}$), sehingga kartu produk langsung menampilkan sisa stok terbaru tanpa menunggu respon server.
- **Self-Healing Fallback:** Jika kueri *chunked range* mengalami kendala jaringan atau kegagalan skema, sistem secara otomatis mengeksekusi *emergency legacy fallback* (kueri langsung tanpa varian) dan menyajikan tombol **"🔄 Muat Ulang Katalog"** pada antarmuka kasir jika katalog kosong.

### 18.7 Unified POS Hub Dashboard Single-Roundtrip Bundle (`mode=hub`) & L2 SWR Cache
- **Single-Roundtrip Consolidation:** Endpoint `GET /api/pos/shifts?mode=hub` menggabungkan data Shift Aktif, Riwayat Shift, Live Monitoring Multi-Kasir, Bagan Akun Aset, dan POS Registers dalam 1 respons terpadu. Seluruh mutasi `order_payments` dan `pos_shift_movements` dikalkulasi dalam 1 kueri batch `calculateShiftMetrics` dengan kueri paralel `Promise.all`.
- **In-Memory Role Cache:** Verifikasi hak akses admin/staf (`checkShiftUserRole`) dicache selama 30 detik untuk menghindari kueri redundant ke tabel `businesses` dan `business_staff`.
- **L2 SWR Cache di POS Hub (`businessId + userId` Bound & Offline-Safe):** State POS Hub disimpan di `sessionStorage` dengan mirror ringan ke `localStorage` menggunakan kunci `su_pos_hub_v2_${businessId}` dan wajib menyertakan `userId` pemilik sesi. `readHubCache(businessId, userId)` wajib menolak (`return null`) jika `parsed.userId !== userId` agar data shift/monitoring Owner tidak pernah bocor ke Staf pada perangkat bersama. TTL 5 menit (`HUB_CACHE_TTL`) hanya diabaikan saat `navigator.onLine === false` sehingga kasir tetap bisa mengakses shift aktif setelah *cold offline restart*, sementara `handleSwitchBusiness` dan `handleLogout` otomatis menghapus prefix `su_pos_` di kedua storage.
- **Resilient Dual Fallback Architecture:** Jika endpoint `mode=hub` mengalami gangguan jaringan atau mengembalikan status non-ok, klien secara otomatis dan transparan jatuh kembali (*graceful fallback*) ke kueri multi-fetch legacy, menjamin keandalan *Zero Downtime Deployment*.
- **Multi-Tenant RLS Enforcement:** Sesuai Rule #15, kueri data shift, mutasi kas, dan akun dibatasi ketat berdasarkan `business_id` pemanggil. Kasir staf dibatasi secara ketat hanya dapat melihat sesi miliknya sendiri dan diblokir dari pemantauan kasir lain.

---

## 19. POS Payment Settlement, Full-Screen Completion Stage & Mobile Kiosk Armor

Sesuai standar operasional industri (Square POS, Toast, Shopify POS) dan teori rekayasa perangkat lunak *Finite State Machine* (David Harel, 1987), fase akhir checkout kasir di ShapeUp CRM mengadopsi arsitektur **Dedicated Full-Screen Completion Stage** yang menggantikan *modal dialog ephemeral*:

### 19.1 FSM Lifecycle: Transisi State Deterministik
Alur checkout kasir berpindah secara deterministik antar *Stage View*:
$$\text{CATALOG / CART} \longrightarrow \text{PAYMENT TENDER} \longrightarrow \text{SETTLEMENT / CHANGE DUE} \longrightarrow \text{NEW SALE}$$
- Mengeliminasi *context leak* dan *z-index stacking issues* yang sering terjadi saat modal pop-up mengapung di atas halaman keranjang yang sudah di-reset.
- Menjamin kepemilikan konteks visual 100%: seluruh fokus layar dialokasikan untuk verifikasi uang kembalian dan pencetakan struk.

### 19.2 Dedicated Full-Screen Completion View (`PaymentSuccessView.tsx`) & Color Harmony
- **Harmonisasi Warna POS Workspace:** Tampilan layar sukses menggunakan latar belakang `bg-slate-100`, navbar atas `bg-slate-900 text-white`, kartu rincian putih solid `bg-white border border-slate-200`, dan footer aksi bawah `bg-white border-t border-slate-200`, selaras 100% dengan antarmuka kerja kasir [`POSWorkspace.tsx`](file:///home/faiz-jazuli/shapeup-crm/app/pos/components/POSWorkspace.tsx) dan modal pembayaran [`CashPaymentModal.tsx`](file:///home/faiz-jazuli/shapeup-crm/app/pos/components/CashPaymentModal.tsx).
- **Hero Centerpiece:** Menampilkan nominal **Uang Kembalian (*Change Due*)** dalam ukuran ekstra besar (`text-6xl` hingga `text-7xl font-mono font-black text-slate-950`) di tengah kartu putih untuk meminimalkan potensi kasir salah menyerahkan uang fisik.
- **Badge Uang Pas:** Menampilkan badge solid `✓ Uang Pas / Tidak Ada Kembalian` berwarna hijau (`bg-emerald-100 text-emerald-800 border-emerald-300`) jika nominal kembalian bernilai 0.
- **Rincian Finansial Bersih:** Kartu ringkasan terpusat menampilkan Total Tagihan, Uang Diterima, Metode Pembayaran, dan Nama Pelanggan dengan tipografi solid tanpa efek transparansi yang mengaburkan.

### 19.3 Mobile Kiosk Armor (`overscroll-behavior: none`)
- **Masalah Asal:** Pada perangkat mobile/tablet (Chrome, Safari, WebView), gestur mengusap ke bawah saat berada di posisi paling atas (`scrollTop === 0`) memicu fitur bawaan *Pull-To-Refresh*, me-reload halaman `/pos`, dan menghancurkan seluruh state in-memory kasir.
- **Solusi Standar:** Kontainer kerja kasir (`POSWorkspace.tsx`) dan layar sukses (`PaymentSuccessView.tsx`) **WAJIB** dikunci dengan properti CSS:
  ```css
  overscroll-behavior: none;
  touch-action: pan-y;
  ```
  Gestur usap ke bawah tidak akan pernah memicu *reload* browser sehingga data kembalian dan transaksi aman dari kehilangan state.

### 19.4 Smart Back Interceptor (Anti-Onboarding Redirection)
- **Masalah Asal:** Root layout `app/layout.tsx` menggunakan `useMobileBackToHome()` yang secara default me-redirect event `popstate` ke `/onboarding`. Jika modal sukses tidak terdaftar di stack, menekan tombol *Back* ponsel atau gestur *swipe-back* melempar kasir keluar dari POS ke onboarding.
- **Solusi Standar:** Komponen `PaymentSuccessView` **WAJIB** mendaftarkan diri ke `useModalBackHandler(isOpen, onClose)`.
  - Ketika kasir menekan tombol *Back* fisik perangkat, swipe-back, atau tombol kembali di browser, sinyal `popstate` dicegat secara lokal.
  - Event langsung mengeksekusi `onClose()` (membuka kasir bersih untuk transaksi baru).
  - Kasir tidak pernah terlempar keluar dari sistem kasir.

### 19.5 Dynamic Action State Machine (Hick-Hyman Law)
Mengatasi paradoks tombol dan meminimalkan beban kognitif kasir (*Hick-Hyman Law*):
1. **Fase 1: Belum Dicetak (`hasPrinted = false`)**
   - Kiri: `[ Void ]` (pembatalan darurat jika salah ketik).
   - Tengah: `[ Lewati Struk ]` (untuk pelanggan yang tidak membutuhkan struk fisik).
   - Kanan: `[ 🖨️ Cetak Struk (Enter) ]` (tombol primer biru menyala).
2. **Fase 2: Selesai Dicetak (`hasPrinted = true`)**
   - Kiri: `[ Void ]`.
   - Tengah: `[ 🖨️ Cetak Ulang ]` (mencetak ulang salinan struk).
   - Kanan: **`[ + Transaksi Baru (Enter ↵) ]`** (tombol primer hijau emerald raksasa, mengarahkan kasir langsung ke antrean berikutnya).
3. **Pintasan Keyboard Terpadu:**
   - Tombol `Enter`: otomatis mencetak struk jika belum dicetak; otomatis membuka transaksi baru jika struk sudah dicetak.
   - Tombol `Escape`: langsung membuka transaksi baru.
4. **Stabilitas State `hasPrinted` (Anti-Reset):**
   - `useEffect` inisialisasi layar sukses (baca setting, reset `hasPrinted`, Auto-Print) **WAJIB** hanya bergantung pada `[isOpen, receipt]`. **DILARANG** memasukkan `handlePrint` (atau state yang berubah saat mencetak seperti `isPrinting`) ke dependency, karena setiap selesai cetak identitas `handlePrint` berubah → effect jalan ulang → `hasPrinted` ter-reset ke `false` (tombol kembali menjadi "Cetak Struk") dan Auto-Print tercetak berulang.
   - Panggil `handlePrint` via `handlePrintRef.current`, gunakan `isPrintingRef` sebagai guard sinkronus, dan `autoPrintedReceiptRef` agar Auto-Print hanya terjadi **sekali per struk**.
   - Jika `print()` mengembalikan `needsBluetoothReconnect: true`, tampilkan tombol **"🔄 Sambungkan Ulang Printer & Cetak"** (gesture eksplisit kasir → `requestAndConnectBluetoothPrinter()` → cetak).

### 19.6 Session Storage Snapshot & Transient State Recovery
- Setiap kali transaksi berhasil diselesaikan, ringkasan transaksi disimpan ke `sessionStorage`:
  ```typescript
  sessionStorage.setItem('su_last_pos_completed_order', JSON.stringify({
    orderNumber: receipt.orderNumber,
    grandTotal: receipt.grandTotal,
    changeAmount: receipt.changeAmount,
    customerName: receipt.customerName,
    paymentMethod: receipt.paymentMethod,
    timestamp: Date.now()
  }))
  ```
- Melindungi data jika browser kasir tertutup secara tidak sengaja oleh pengguna atau sistem operasi Android.

### 19.7 Legacy Device Compatibility Standard (Zero-Gradient & Solid Opaque Colors)
Untuk menjamin aplikasi POS berjalan mulus tanpa lag di perangkat keras berspesifikasi rendah (tablet Android 7–9, peramban WebView lawas, mesin POS berbasis Android entry-level):
1. **Dilarang Menggunakan Linear / Radial Gradients (`bg-gradient-to-*`):**
   - GPU lawas (Mali-400/450, Adreno 300/400/500 series) sering mengalami cacat visual (*color banding*), lag *compositing*, atau bahkan menghasilkan layar hitam saat merender gradien kompleks.
   - Diganti dengan warna latar belakang solid murni (`bg-white` untuk kartu dan `bg-slate-100` untuk kontainer layar penuh).
2. **Dilarang Menggunakan `backdrop-blur-*` (`backdrop-filter`):**
   - Efek blur latar belakang tidak didukung pada peramban Chromium sebelum versi 76 dan mengonsumsi daya komputasi GPU yang sangat masif, memicu pembekuan antarmuka (*UI freeze*).
   - Diganti dengan elemen solid 100% *opaque* (`bg-slate-900` untuk navbar, `bg-white` untuk footer).
3. **Dilarang Menggunakan Overlay Transparan Kompleks & Filter `drop-shadow-*`:**
   - Menghindari tumpukan lapisan transparan (`via-transparent`, `bg-emerald-500/5`) dan filter drop-shadow yang membebani memori render.
   - Menggunakan bayangan ringan standar (`shadow-xs`) dan border CSS murni (`border border-slate-200`) yang diakselerasi secara universal oleh seluruh peramban modern maupun warisan.

---

## 20. Atomic POS Order Numbering & Dual-Layer Architecture Standard

### 20.1 Format Kanonikal Nomor Nota POS
Dilarang keras menggunakan epoch timestamp terpotong (`Date.now().slice(-8)`) yang menghasilkan nomor acak tak terbaca. Format baku nomor nota kasir POS adalah:
$$\text{POS}-\text{YYYYMMDD}-\text{XXXX}$$
- **`POS`:** Prefiks dokumen penjualan kasir.
- **`YYYYMMDD`:** Tanggal kalender sipil lokal unit bisnis (misal `20261106` untuk 6 November 2026).
- **`XXXX`:** Nomor urut harian atomik yang ter-reset otomatis setiap hari (dimulai dari `0001` hingga `9999` atau lebih).

### 20.2 Pencegahan Race Condition Multi-Kasir (Zero-Tolerance Collision)
- **Tabel Counter Terisolasi (`public.business_counters`):**
  Menggunakan skema partisi komposit `(business_id, counter_type, period_date)`.
- **Atomic UPSERT Row Lock (< 0.2ms):**
  Nomor urut dihasilkan via kernel PostgreSQL menggunakan statement:
  ```sql
  INSERT INTO public.business_counters (business_id, counter_type, period_date, last_val)
  VALUES (p_business_id, 'pos_order', v_today, 1)
  ON CONFLICT (business_id, counter_type, period_date)
  DO UPDATE SET last_val = business_counters.last_val + 1, updated_at = NOW()
  RETURNING last_val;
  ```
  Kernel PostgreSQL otomatis mengunci baris counter secara eksklusif. Transaksi paralel dari kasir lain akan mengantre di tingkat memori engine dan dijamin mendapatkan nomor urut monotonik yang presisi tanpa bentrok.

### 20.3 Arsitektur Dual-Layer (Nomor Antrean Ringkas vs Nomor Nota Dokumen)
- **Nomor Nota Dokumen (`orders.order_number`):** `POS-YYYYMMDD-0001` (Kunci hukum, audit fiskal perpajakan DJP, dan referensi Buku Besar Akuntansi).
- **Nomor Antrean Ringkas (`queue_number`):** Angka urut harian ringkas (`#1`, `#2`, `#42...`) yang mudah dipanggil kasir, barista, atau staf dapur.
- **Konfigurasi Default:**
  - Nomor antrean harian ringkas **NONAKTIF (OFF)** secara default.
  - Pemilik toko / manajer dapat mengaktifkannya kapan saja melalui modal **Pengaturan Struk Kasir** (`ReceiptSettingsModal` toggle: `Cetak Nomor Antrean Ringkas (#001)`).
- **Keterangan Kasir & Register di Struk:**
  Nama kasir (`cashierName`) dan register laci kasir dicetak jelas di blok metadata struk belanja tepat di bawah nomor nota dan tanggal transaksi.

### 20.4 0ms Instant Optimistic Action with Background Reconciliation (Zero Checkout Delay)
- **Zero-Blocking Policy:** Kasir **DILARANG KERAS** diblokir oleh `await fetch('/api/pos/order')` saat menekan tombol *"Bayar"* yang menimbulkan jeda (*processing delay* 300–800ms).
- **Client-Side Optimistic Date-Based Generator (0ms):**
  - Klien menghasilkan nomor nota optimistik tanggal hari ini (`POS-YYYYMMDD-XXXX`) seketika di memori via `getNextOptimisticOrderNumber()`.
  - Keranjang kasir langsung di-reset, modal pembayaran ditutup, dan struk belanja langsung ditampilkan seketika dalam **0 milidetik**.
- **Background Sync & In-Place Seamless Reconciliation:**
  - Permintaan ke server dieksekusi di latar belakang (*fire-and-forget*).
  - Ketika response server tiba, `setLastCreatedOrderId` dan `setReceiptData` merekonsiliasi nomor nota secara mulus *in-place* tanpa kedipan (*zero flicker*).
- **Speculative Counter Pre-Warming:** Saat `POSWorkspace` dimuat, sistem secara otomatis mem-prewarm nilai counter tertinggi hari ini dari Supabase ke `localStorage` di latar belakang secara *non-blocking*.

### 20.5 Rekonsiliasi Nomor Nota Offline / Jaringan Lambat & Jejak Audit POS Hub (Opsi A — Standar Odoo/Square)
- **Dual-Identifier Architecture (Opsi A):**
  - Saat perangkat kasir offline atau koneksi jaringan melebihi batas *timeout* 5 detik, struk kertas pelanggan dicetak menggunakan nomor partisi perangkat anti-bentrok (`POS-YYMMDD-OF<TAG>-<SEQ>`).
  - Ketika pesanan disinkronkan ke server (`/api/pos/order`), database **tetap menetapkan nomor urut sekuensial resmi `POS-YYYYMMDD-XXXX`** pada kolom `orders.order_number` agar urutan buku besar akuntansi harian tetap rapat (*gapless*).
  - Nomor struk awal (`POS-YYMMDD-OF<TAG>-<SEQ>`) disimpan permanen di `orders.raw_source_data` pada atribut `reconciled_from_number`, `printed_order_number`, `is_order_number_replaced: true`, `replacement_reason` (`'slow_network_timeout' | 'offline_mode' | 'offline_sync' | 'legacy_reconciled'`), `offline_created_at`, dan `reconciled_at`.
- **Single-Flight Lock & Idempotent Metadata Merge (Kompatibel Penuh dengan Klien yang Belum Refresh):**
  - Endpoint `POST /api/pos/order` menggunakan *in-memory single-flight lock* (`inFlightCheckoutAttempts`) per `client_attempt_id`.
  - Jika request pertama pada jaringan lambat (> 5 detik) masih berjalan atau baru saja selesai di server sementara kasir sudah mencetak nomor `OF...`, maka ketika `flushOfflineOrderQueue` mengirim ulang transaksi dengan `client_attempt_id` yang sama, **Idempotency Guard** melakukan *Idempotent Metadata Merge* untuk meng-update `reconciled_from_number` ke baris `orders` yang sudah ada (tanpa menduplikasi pesanan).
  - Klien lawas yang belum di-refresh (baik yang mengirim format `POS-\d{8}` maupun antrean offline tanpa `offline_fallback_reason`) tetap ditangani secara transparan dengan menyimpan `legacy_order_number` dan `reconciled_from_number`.
- **Auto-Flush di POSWorkspace & POSHub:**
  - Selain saat event `online` dan setelah timeout 3.5 detik di `posCheckoutService.ts`, komponen `POSHub.tsx` juga memanggil `flushOfflineOrderQueue(activeBusiness.id)` saat dibuka sehingga kasir yang langsung beralih ke POS Hub atau me-refresh halaman langsung tersinkronisasi.
- **Transparansi Visual & Pencarian Dua Arah di POS Hub (`orderNumberHelper.ts`):**
  - `ShiftDetailModal.tsx`, `OrderHistoryModal.tsx` (termasuk tab filter `🔄 No. Nota Diganti / Offline`), `POSOrderDetailModal.tsx`, dan `OrderDetailModal.tsx` menampilkan badge **`🔄 Diganti dari: #POS-YYMMDD-OF...`** beserta alasan pergantiannya, serta mendukung pencarian dua arah (`matchesPosOrderNumberSearch`) menggunakan nomor resmi server maupun nomor struk kertas awal.
  - Cetakan ulang struk thermal (`receiptDataBuilder.ts` & `printerAdapter.ts`) otomatis menyertakan baris **`Ref Struk: POS-YYMMDD-OF...`** tepat di bawah `No. Invoice:`.

---

## 21. POS Modal Architecture & Sub-Modal LIFO Back Navigation Standards

Setiap dialog, drawer, atau pop-up di dalam antarmuka POS (baik pada `POSHub`, `POSWorkspace`, maupun `CashPaymentModal`) **WAJIB** mematuhi protokol LIFO (*Last-In, First-Out*) navigasi tombol Back perangkat / browser.

### 21.1 Aturan Penutupan Berjenjang (Strict LIFO Hierarchy)
- **Tingkat 1 (Layar Induk):** Tekan Back di `POSWorkspace` kembali ke `POSHub`. Tekan Back di `POSHub` (pada tablet/ponsel layar sentuh) kembali ke `/onboarding`.
- **Tingkat 2 (Modal Utama):** Modal utama (`CashPaymentModal`, `ShiftModal`, `HoldModal`, `ReceiptPreviewModal`, `POSOrderDetailModal`, `AddCustomerModal`, dsb.) **WAJIB** menggunakan `FullScreenModal` atau mendaftarkan `useModalBackHandler(isOpen, onClose)`.
- **Tingkat 3 (Sub-Modal / Inner Dialog Pop-Up):**
  Setiap pop-up sekunder di dalam modal utama (seperti: Keypad Numpad *New amount* di pembayaran, pop-up *Split Bill*, pop-up *Rincian Pesanan*, *Drawer Keranjang Mobile*, atau *Dropdown Pemilih Pelanggan*):
  - **WAJIB** mendaftarkan `useModalBackHandler(isSubModalOpen, () => setIsSubModalOpen(false))` pada level komponen terkait.
  - **DILARANG KERAS** membiarkan dialog anak hanya berupa markup conditional `isOpen && <div className="fixed inset-0...">` tanpa listener back handler!
  - **Perilaku Tombol Back:** Saat sub-modal aktif dan kasir menekan Back di Android / tablet / browser, sistem **HANYA** menutup sub-modal tersebut. Modal utama di bawahnya **WAJIB TETAP TERBUKA** dan tidak boleh tertutup atau melompat rute ke onboarding.

### 21.2 Checklist Audit Modal POS Baru
Sebelum menyelesaikan pembuatan fitur baru di modul POS, jalankan checklist:
1. Apakah ada komponen yang me-render overlay dialog (`fixed inset-0` atau drawer mengambang)?
2. Apakah modal tersebut dibungkus `FullScreenModal`? Jika tidak (komponen kustom), apakah sudah ada baris `useModalBackHandler(isOpen, onClose)`?
3. Apakah modal tersebut memiliki dialog anak / sub-modal (seperti konfirmasi void, PIN authorizer, keypad amount)? Jika ya, apakah dialog anak tersebut sudah memiliki `useModalBackHandler(isSubOpen, closeSub)` masing-masing?
4. Uji simulasi: Buka Layar Kasir $\rightarrow$ Buka Pembayaran $\rightarrow$ Buka Edit Nominal $\rightarrow$ Tekan Back $\rightarrow$ *Hasil:* Hanya Edit Nominal yang tutup, Pembayaran tetap aktif. Tekan Back lagi $\rightarrow$ *Hasil:* Pembayaran tutup, Kasir tetap aktif. Tekan Back lagi $\rightarrow$ *Hasil:* Kembali ke POS Hub.

---

## 22. Kitchen Production Ticket (Nota Dapur & Bar) Architecture Standards

Fitur cetak nota dapur (*Kitchen Bill / Production Chit*) dirancang mengikuti kaidah rekayasa perangkat lunak kelas dunia (Toast POS, Square for Restaurants, Lightspeed Restaurant, Odoo Restaurant):

### 22.1 Pemisahan Bounded Context (DDD: Evans, 2003)
- **Financial Context (`ReceiptData`):** Menyimpan faktur, pajak, diskon, metode tender, kembalian, dan jejak buku besar untuk konsumen.
- **Production Context (`KitchenTicketData`):** Perintah kerja fisik untuk stasiun juru masak dan barista. **WAJIB** menerapkan prinsip **Zero Financial Clutter** (tanpa harga satuan, subtotal, diskon, pajak, atau total tagihan) guna memangkas beban kognitif visual koki hingga 60%.

### 22.2 Ergonomi Visual & Poka-Yoke (Pencegahan Kesalahan Masak)
1. **Nomor Meja & Antrean Raksasa:** Menampilkan nomor meja (`MEJA 08`, `TABLE 3`) dan nomor antrean (`#042`) dalam ukuran font *Double-Height & Double-Width* agar terbaca jelas dari jarak 1,5–2 meter di stasiun kompor/bar.
2. **Kuantitas & Modifikasi Tebal:** Kuantitas pesanan dicetak tebal (` 2x AYAM BAKAR TALIWANG`). Seluruh opsi pengubah (*modifiers*) dicetak berindentasi dengan penanda penegas tebal (` * PEDAS LEVEL 5 (EXTRA)`).
3. **Catatan Meja Eksplisit:** Catatan global meja/pesanan dibungkus dalam blok pemisah bertanda khusus `>> ... <<`.

### 22.3 Multi-Station Routing Otomatis (Dapur Makanan vs Bar Minuman)
- Sistem memisahkan item ke stasiun produksi yang relevan secara otomatis:
  - Stasiun `'bar'` (*Bar & Minuman*): Kategori/produk minuman, kopi, teh, jus, dessert es.
  - Stasiun `'kitchen'` (*Dapur Utama*): Kategori/produk makanan, lauk, nasi, snack panas.
- Pengguna dapat menyesuaikan pemetaan stasiun untuk setiap kategori menu di menu pengaturan struk POS.
- Pada format gabungan (*single station*), sistem menyatukan seluruh item dalam satu nota dapur komprehensif.

### 22.4 Alur Operasional Hibrida (Hybrid Execution)
1. **Model Makan Dulu, Bayar Nanti (Table Service / Held Orders):**
   - Kasir/waiter dapat mencetak nota dapur langsung dari keranjang sebelum membayar (`🍳 Dapur`).
   - Kasir dapat mencetak ulang nota dapur untuk pesanan meja yang sedang ditahan (`HoldModal.tsx`).
   - **Auto-Print on Hold:** Jika diaktifkan di pengaturan, nota dapur otomatis terkirim dan dicetak seketika saat kasir menekan tombol *Hold* tanpa perlu menekan tombol cetak dapur lagi.
2. **Model Bayar Dulu, Baru Masak (Fast Food / Upfront Cashier):**
   - Pada layar sukses pembayaran (`PaymentSuccessView.tsx`), tersedia tombol cetak nota dapur terpisah.
   - **Auto-Print on Payment:** Jika diaktifkan di pengaturan, nota dapur langsung dicetak otomatis ke printer dapur seketika setelah kasir menyelesaikan transaksi pembayaran tanpa perlu sentuhan tombol tambahan.
3. **Riwayat Detail Pesanan:** Staf dapat mencetak ulang nota dapur untuk pesanan lampau dari modal detail pesanan (`POSOrderDetailModal.tsx`).

### 22.5 Sinyal Perangkat Keras Printer (Buzzer & Auto-Cut)
- Pada transmisi printer ESC/POS fisik:
  - **Hardware Buzzer / Beeper:** Mengirimkan sinyal alarm akustik (`0x1B, 0x42, 0x02, 0x02`) agar koki langsung waspada saat pesanan baru keluar dari printer.
  - **Auto-Cut Paper:** Mengirimkan komando pemotong kertas otomatis (`0x1D, 0x56, 0x41, 0x03`) dengan feed 3 baris.

### 22.6 Zero-Clutter Retail Fashion Mode & Existing Customer Defaults
- **Isolasi Alur Retail Fashion (Zero Visual Clutter):**
  Untuk mencegah kebingungan kasir toko baju/retail, sistem menerapkan resolver mode POS (`resolvePosMode(activeBusiness)`).
  Jika `pos_mode === 'retail'` (atau industri retail/fashion), seluruh tombol nota dapur (`enableProductionTickets = false`) disembunyikan 100% dari:
  1. Header Keranjang Kasir (`POSWorkspace.tsx`)
  2. Dialog Tahan Pesanan (`HoldModal.tsx`)
  3. Layar Sukses Pembayaran (`PaymentSuccessView.tsx`)
  4. Rincian Detail Transaksi (`POSOrderDetailModal.tsx`)
- **Nilai Baku Pelanggan Existing (Default):**
  - Seluruh toko/bisnis yang sudah terdaftar diatur ke mode **`'retail'`** secara baku.
  - Daftar stasiun kustom di database **dibiarkan kosong (*empty list*)** secara baku.
  - Toko kuliner (F&B) dapat beralih ke mode F&B kapan saja melalui menu pengaturan struk POS atau dialog stasiun produksi.

---

## 23. Database-Driven Custom Production Stations & Relational Category Routing (Open-Closed Principle)

Untuk mendukung fleksibilitas operasional bisnis skala besar tanpa mengubah (*hardcode*) modul kasir utama setiap kali ada stasiun baru, sistem menerapkan arsitektur *Headless Category Routing*:

### 23.1 Skema Basis Data 3NF (`pos_production_stations` & `categories`)
1. **Tabel Stasiun Produksi (`pos_production_stations`):**
   - Menyimpan entitas stasiun fisik/logis per unit bisnis: `id`, `business_id`, `name`, `code`, `icon`, `paper_size` (`'58mm'` | `'80mm'`), `is_active`, `sort_order`.
   - Terisolasi dengan kebijakan RLS multi-tenant union (`owner_id UNION business_staff OR active_business_id`).
2. **Relasi Kategori ke Stasiun (`categories.production_station_id`):**
   - Kolom foreign key `categories.production_station_id REFERENCES pos_production_stations(id) ON DELETE SET NULL`.
   - Mengadopsi prinsip normalisasi 3NF: Produk tidak perlu menyimpan stasiun secara berulang; cukup kategori produk yang mengindikasikan stasiun tujuan.

### 23.2 Headless Routing Service (`productionRoutingService.ts`)
- Fungsi terisolasi `routeItemsToProductionStations(items, stations, categories)` memproses item pesanan:
  - Mengelompokkan item ke `station_id` yang sesuai.
  - Item tanpa pemetaan stasiun (seperti produk pakaian, tas, aksesoris) otomatis diabaikan (*excluded*) dari pencetakan tiket masak sehingga tidak memboroskan kertas printer.
- Modul ini berdiri sendiri (*decoupled*) dan dapat dikonsumsi oleh POS Worker, UI kasir, KDS (*Kitchen Display System*), maupun API background job tanpa merusak modul existing.

---

## 24. Thermal Receipt Logo Processing & Dual-Pipeline Hardware Parity Standard

Untuk menjamin cetak logo kasir berkualitas tinggi, tajam, dan tidak menyebabkan kegagalan memori printer termal Bluetooth/USB, sistem menerapkan standar pengolahan citra monokrom:

### 24.1 Client-Side Floyd-Steinberg Monochrome Dithering
- **Masalah Citra Asli:** Gambar RGB/grayscale warna jika langsung dicetak ke printer termal 203 DPI akan menjadi kotak hitam pekat (*black box*) atau pudar karena printer termal hanya memiliki 1 bit kedalaman warna (panas vs dingin).
- **Algoritma Binarisasi (`@/lib/pos/imageDither.ts`):**
  - **Sanitasi Alpha Channel:** Piksel transparan (alpha $< 128$) otomatis diubah menjadi putih murni ($255$) agar logo PNG dengan latar transparan tidak berubah menjadi hitam pekat.
  - **Luminositas Standar:** $Y = 0.299R + 0.587G + 0.114B$.
  - **Floyd-Steinberg Error Diffusion:** Menyebarkan kuantisasi error ke tetangga 2D ($7/16$ kanan, $3/16$ bawah-kiri, $5/16$ bawah, $1/16$ bawah-kanan) menghasilkan tekstur biner tajam tanpa artefak kasar.
  - **Kompensasi Lebar & 8-Bit Alignment:**
    - 58mm: target lebar maksimum 320 dot ($40\text{ byte}$).
    - 80mm: target lebar maksimum 480 dot ($60\text{ byte}$).
    - Tinggi: maksimum 140 dot.
    - Lebar piksel **WAJIB** merupakan kelipatan 8 (`Math.floor(width / 8) * 8`) agar data raster bita ESC/POS pas sempurna tanpa pergeseran dot matriks.

### 24.2 Dual-Pipeline Hardware Execution
- **Jalur HTML / Browser Print (`generateReceiptHtml`):**
  - Menyematkan elemen logo `<img src="${receipt.logoBase64 || receipt.logoUrl}" style="max-width: 65%; max-height: 60px; filter: grayscale(100%) contrast(120%);" />` rata tengah di atas nama toko.
- **Jalur Direct Web Bluetooth ESC/POS (`encodeReceiptToEscPos`):**
  - Mengirimkan instruksi biner baku raster bit image:
    `GS v 0 0 xL xH yL yH [data...]` (Kode hex: `0x1D, 0x76, 0x30, 0x00, xL, xH, yL, yH`).
  - Didahului oleh instruksi perataan tengah `writeRaw(0x1B, 0x61, 0x01)` dan diakhiri dengan *line feed* `writeRaw(0x0A)`.

### 24.3 Hybrid Cloud Sync & Zero-Latency Local Raster Cache
1. **Cloud Master:** File asli diunggah ke Supabase Storage (`attachments/{business_id}/...`) dan dicatat di `public.businesses.logo_url`.
2. **Local Raster Cache:** Komponen kasir menyimpan versi binarisasi monokrom (`logoBase64`) dan bita raster ESC/POS (`logoEscPosData`) di `RECEIPT_SETTINGS_STORAGE_KEY`.
3. **Pencetakan Instan 0ms (Offline-Safe):** Kasir tidak pernah menunggu unduhan gambar dari internet saat menekan tombol cetak. Jika kasir offline, logo tetap tercetak sempurna dari cache lokal.
4. **Lazy Dither Fallback:** Saat kasir membuka profil bisnis di perangkat baru yang hanya memiliki `logo_url` dari cloud, modal pengaturan struk secara otomatis mendownload dan merasterisasi logo di latar belakang tanpa tindakan manual dari pengguna.

---

## 25. Tri-Mode Hardware Printer Architecture & Native Android RFCOMM/SPP Bridge

Untuk mengatasi batasan Web Bluetooth API (pembatasan daya peramban Chrome saat layar terkunci dan timeout sleep firmware printer BLE murah), sistem menerapkan arsitektur *Tri-Mode Hardware Parity*:

### 25.1 Mode 1: Native Android SPP Bridge (`window.AndroidPrinter`)
- **Deteksi Cepat:** `isAndroidApp()` memeriksa keberadaan objek `window.AndroidPrinter`.
- **Protokol:** Menggunakan Bluetooth Classic Serial Port Profile (SPP / RFCOMM) via UUID `00001101-0000-1000-8000-00805F9B34FB`.
- **Keunggulan:**
  - Koneksi dikelola kernel OS Android, bukan sandbox browser. Tidak pernah putus meski layar mati atau tablet sleep berjam-jam.
  - Zero Re-Pairing: Menggunakan MAC Address perangkat yang sudah dipasangkan di menu Bluetooth tablet (`bondedDevices`). Tidak perlu pop-up izin peramban lagi selamanya.
  - Pengiriman biner ESC/POS berbasis Base64 via Java/Kotlin `BluetoothSocket.outputStream.write()`.

### 25.2 Mode 2: Proactive Reactive Web Bluetooth (Browser / PWA)
- **Komponen Indikator Melayang (`POSBluetoothStatusBar.tsx`):**
  - Hanya aktif jika kasir mengonfigurasi koneksi Bluetooth (`connectionType === 'bluetooth'` atau `hasPairedBluetoothPrinter() === true`).
  - Posisi aman melayang di sudut atas (`top-15 right-3`), tidak menutupi keranjang belanja atau tombol checkout.
  - Memandu kasir secara proaktif saat masuk POS pertama kali jika printer dalam keadaan mati/terputus.
- **Modal Reconnect Khusus (`POSBluetoothQuickReconnectModal.tsx`):**
  - Ramping, touch-friendly untuk tablet kasir.
  - Menyediakan tombol sambung ulang cepat (gesture resmi Chrome), scan printer baru, tes cetak instan, dan tombol darurat alihkan ke cetak sistem.
- **Event-Driven Subscriptions:** Fungsi `subscribeBluetoothStatus()` dan `notifyBluetoothStatusChange()` memperbarui antarmuka secara instan saat terjadi event `gattserverdisconnected` atau koneksi baru.

### 25.3 Mode 3: Printer Sistem Komputer (Desktop USB / Iframe)
- Menggunakan hidden iframe terisolasi untuk PC kasir dengan kabel USB atau driver RawBT eksternal.

### 25.4 Standar Anti-Potong Struk Panjang (4 KB Hardware RX Buffer Flow Control & Heartbeat Mutex)
Printer thermal Bluetooth portabel 58mm/80mm umumnya hanya memiliki **4 KB (`4.096 bytes`) hardware RX buffer**, sedangkan kecepatan motor mekanik pemanas kertas hanya ~600–800 bytes/detik:
1. **Logo-Text Split & Printhead Drain Pause (`findEscPosLogoSplitOffset`):**
   - Blok bitmap logo raster (`GS v 0` / `0x1D, 0x76, 0x30`) memakan `2.800–3.200 bytes` dan membutuhkan waktu pembakaran fisik paling lama.
   - `sendBluetoothRawBytes()` wajib memisahkan segmen logo di awal stream, mengirimkannya terlebih dahulu, lalu menahan pengiriman teks selama **`400ms–450ms`** hingga printhead selesai membakar logo dan buffer 4 KB kembali kosong.
2. **Adaptive Chunked Pacing & Periodic Buffer Drain (`sendBleSegmentFlowControlled`):**
   - **PWA Web Bluetooth (BLE):** Potongan `64 bytes`, jeda `25ms` untuk `1.024 bytes` pertama (agar struk pendek tetap instan), jeda `40ms` setelahnya, ditambah **jeda pengurasan buffer `220ms` setiap kelipatan `1.024 bytes`**, serta retry per-chunk (`writeBleChunkWithRetry`, 3x percobaan) jika GATT Android sibuk.
   - **Native Android SPP (`window.AndroidPrinter` & `PrinterBridge.kt`):** Pengiriman dipecah per `1.024 bytes` dengan jeda `140ms` di JS, dan ditulis ke `BluetoothSocket.outputStream` per `512 bytes` + `flush()` + `Thread.sleep(35)` di Kotlin.
3. **BLE Heartbeat Mutex (`isPrintingBle`):**
   - `startBluetoothHeartbeat()` wajib memeriksa `if (isPrintingBle || isConnectingGatt) return` sebelum mengirim ping `DLE EOT 1` (`0x10, 0x04, 0x01`), dan blok `catch`-nya dilarang menghapus `activeWriteCharacteristic = null` saat `isPrintingBle` aktif.

### 25.5 Auto-Routing Native Android APK & Stabilitas State `PaymentSuccessView`
1. **Bypass Silent No-Op `window.print()` di Android WebView:**
   - Karena Android `WebView` tidak mendukung `window.print()`, saat `isAndroidApp()` bernilai `true`:
     - `getStoredReceiptSettings()` selalu meresolusi `connectionType` ke `'bluetooth'` (kecuali `'pdf'`).
     - `getPrinterAdapter()`, `BrowserSystemPrinterAdapter.print()`, `printSingleKitchenTicket()`, dan `testPrintStationTicket()` otomatis mengarahkan cetakan ke `WebBluetoothPrinterAdapter` / `sendBluetoothRawBytes()`.
2. **Persistensi Otomatis `connectionType: 'bluetooth'`:**
   - Fungsi `selectAndroidPairedPrinter()`, `requestAndConnectBluetoothPrinter()`, `getActiveBluetoothDeviceName()`, dan `getActiveBluetoothDeviceId()` wajib memanggil `persistBluetoothConnectionType()` agar `shapeup_pos_receipt_settings` sinkron menyimpan `connectionType: 'bluetooth'`.
3. **Isolasi Dependency Array di `PaymentSuccessView.tsx`:**
   - `useEffect` inisialisasi di `PaymentSuccessView.tsx` wajib memanggil `handlePrintRef.current` dan `handlePrintKitchenRef.current` tanpa memasukkan `handlePrint` atau `handlePrintKitchen` ke dependency array (`[isOpen, receipt, posMode.enableProductionTickets]`), sehingga perubahan dropdown metode cetak atau ukuran kertas tidak pernah me-reset state.

---

## 26. Moka POS Compatibility, F&B Sales Type Multi-Pricing (`price_tiers`), Master Modifier Templates & Variant Cost Inheritance

Untuk mendukung migrasi instan dari **Moka POS** sekaligus menjaga standar arsitektur **Square POS & Odoo ERP** tanpa membebani tampilan halaman produk:

### 26.1 4-Tab Workstation Modal & 9-Column Compact Product Table
1. **Tabel Utama `/products` Tetap 9 Kolom:**
   - Tidak boleh menambah kolom tabel baru untuk harga Dine-In/Take-Away atau daftar varian yang membuat tabel sempit.
   - Varian dan modifier ditampilkan sebagai badge ringkas di bawah nama produk (`🏷️ N Varian`, `✨ Modifier`), sedangkan rentang harga varian (`Rp Min – Rp Max`) dan badge `🍽️/🛍️ Multi-Harga` ditampilkan di bawah kolom Harga Jual.
2. **Modal Produk 4-Tab (`ProductModal.tsx`):**
   - **Tab 1 (`📦 Info & Harga Utama`):** Info dasar, toggle opsional Multi-Harga Layanan (`dine_in`, `take_away`), dan `min_stock_alert`.
   - **Tab 2 (`🏷️ Varian SKU`):** Baris varian diskret beserta generator matriks; input harga Dine-In/Take-Away per varian hanya tampil jika toggle Multi-Harga aktif.
   - **Tab 3 (`✨ Modifier / Topping`):** Pengaturan grup modifier (`group_name`), nama pilihan (`option_name`), harga ekstra (`price_extra`), HPP ekstra (`cost_price`), serta tombol **1-Klik Salin Template Modifier** dari produk lain di bisnis yang sama.
   - **Tab 4 (`🧪 Resep & BOM HPP`):** Kalkulator bahan baku untuk HPP variabel.

### 26.2 F&B-Only Sales Type Switcher & Smart Price Coalesce (`resolvePosItemPrice`)
- Pemilih layanan `🍽️ Dine In | 🛍️ Take Away | 📌 Umum` di keranjang `POSWorkspace.tsx` **HANYA** ditampilkan jika `posMode.mode === 'fnb'`. Untuk mode Retail atau Custom Print, pemilih ini disembunyikan dan `salesType` otomatis menggunakan `'basic'`.
- Fungsi `resolvePosItemPrice(item, salesType, fallbackBasePrice)` di `@/lib/posCatalogStore.ts` menerapkan *Smart Price Coalesce*:
  1. Jika `salesType === 'dine_in'` dan `price_tiers.dine_in > 0` $\rightarrow$ gunakan `dine_in`.
  2. Jika `salesType === 'take_away'` dan `price_tiers.take_away > 0` $\rightarrow$ gunakan `take_away`.
  3. Fallback berurutan: `price` dasar $\rightarrow$ `price_tiers.dine_in` $\rightarrow$ `price_tiers.take_away` $\rightarrow$ `fallbackBasePrice` $\rightarrow$ `0`.

### 26.3 Pewarisan HPP Varian (Variant Cost Price Inheritance)
- Setiap varian di `product_variants` memiliki kolom `cost_price`.
- Apabila `v.cost_price` bernilai `0` atau dikosongkan, sistem **WAJIB** mewarisi `cost_price` dari produk induk (`Number(v.cost_price) > 0 ? Number(v.cost_price) : Number(parent.cost_price || 0)`).
- Aturan ini berlaku konsisten di 5 titik: penyimpanan `ProductModal.tsx`, import massal `/api/products/bulk`, konfirmasi `VariantSelectorModal.tsx`, evaluasi Price Guard `POSWorkspace.tsx`, serta combobox produk di `/purchases` dan `/orders/invoices`.

---

## 27. Multi-Unit Parametric Paper Width Engine, Epson LX-310 Anti-Dither & Adaptive Dual-Speed BLE Pacing

Untuk mendukung heterogenitas printer kasir di lapangan (mulai dari printer Bluetooth saku `44mm`/`58mm`, printer thermal `80mm`/`104mm`, printer dot-matrix roll `76mm` TM-U220, hingga printer 9-pin Impact Continuous Form **Epson LX-310** `9.5"` dan `4.75"`) dengan tetap menjamin **100% Backward Compatibility** bagi user lama:

### 27.1 Mesin Normalisasi Dimensi Multi-Satuan (`resolvePaperDimensions` di `lib/pos/printerAdapter.ts`)
1. **Dukungan 5 Jenis Satuan Input (`PaperWidthUnit = 'mm' | 'cm' | 'in' | 'px' | 'chars'`):**
   - Pengguna dapat memilih ukuran preset (`'58mm'`, `'76mm'`, `'80mm'`, `'104mm'`, `'120mm'`, `'241mm'`, `'A4'`) atau memilih **`⚙️ Custom Lebar Kertas`** dengan satuan pilihan:
     - **`mm` (Milimeter)**: Basis kanonik internal ($1\text{ mm} = 1\text{ mm}$).
     - **`cm` (Sentimeter)**: $W_{\text{mm}} = W_{\text{cm}} \times 10$.
     - **`in` (Inci)**: $W_{\text{mm}} = W_{\text{in}} \times 25.4$.
     - **`px` (Piksel / Dots @ 203.2 DPI)**: $W_{\text{mm}} = W_{\text{px}} / 8$.
     - **`chars` (Kolom Karakter Font A $12\times 24$)**: $W_{\text{printable\_mm}} = (N_{\text{chars}} \times 12) / 8 = 1.5 \times N_{\text{chars}}$.
2. **Token Serialisasi Kanonik (`custom:<inputValue>:<unit>:<printableWidthMm>`):**
   - Ukuran kustom disimpan dalam bentuk string tunggal tervalidasi melalui `buildCustomPaperSizeToken()` dan `sanitizePaperSize()` (contoh: `'custom:7.6:cm:63'`).
   - **Zero Database Migration & Zero Legacy Reconfiguration:** Kolom `paper_size` pada `pos_printer_devices`, `pos_production_stations`, dan `localStorage` (`shapeup_pos_receipt_settings`) tetap kompatibel 100%. Nilai `'58mm'`, `'80mm'`, dan `'A4'` milik user lama dieksekusi melalui *Exact Fast-Path* tanpa perubahan satu piksel pun.
3. **Kompensasi Area Cetak Efektif Manual (*Anti-Right-Edge Clipping*):**
   - Menyediakan opsi *"Atur Area Cetak Efektif / Margin Tepi Manual"* (`customPrintableInputMm`) untuk mengatasi printer thermal yang memotong 1–3 digit angka di tepi kanan kertas tanpa mengubah ukuran kertas `@page`.

### 27.2 Preset Khusus Epson LX-310 Continuous Form, Standar Posisi Samping (`Left-Origin`) & Mode *Pure Black Anti-Dither*
1. **Tiga Preset Standar Kertas NCR Continuous Form Ukuran Setengah (`120mm`, `140mm`, & `241mm`):**
   - **`120mm` (`Epson LX-310 NCR 4.75" / 12cm Bagi 2 Vertikal Posisi Samping`)**: Untuk kertas NCR `9.5"` yang dibelah dua memanjang, lebar fisik `120.7 mm` (`4.75 inch`) dengan area cetak efektif `100 mm` (`42 kolom`).
   - **`140mm` (`Epson LX-310 Setengah 5.5" / 14cm Posisi Samping`)**: Untuk kertas setengah halaman (`5.5" × 8.5"` atau `9.5" × 5.5"` / A5) yang dipasang berdiri/menyamping di sisi printer, lebar fisik `139.7 mm` (`5.5 inch`) dengan area cetak efektif `120 mm` (`52 kolom`).
   - **`241mm` (`Epson LX-310 Faktur Setengah 9.5" × 5.5"`)**: Lebar fisik `241.3 mm` (`9.5 inch` termasuk lubang *tractor sprocket* kiri-kanan), area cetak efektif `203 mm` (`8.0 inch` / `80 kolom`), padding vertikal ringkas (`4mm 5mm`) untuk mendukung kertas *Half-Page Faktur* (`9.5" × 5.5"`).
2. **Standar Industri SaaS Posisi Kertas di Samping (`resolveEffectivePaperAlignment` — Default `Left-Origin` & Windows GDI Anti-Centering):**
   - Karena sensor fisik pendeteksi kertas (*Paper-Out Sensor*) dan titik `0` mistar traktor Epson LX-310 berada di **sisi kiri**, seluruh preset LX-310 (`120mm`, `140mm`, `241mm`) secara otomatis (*mode `'auto'`*) menggunakan perataan **`'left'` (`margin: 0 auto 0 ${offsetMm}mm`)**, sedangkan printer roll thermal (`58mm`, `76mm`, `80mm`, `104mm`) tetap menggunakan **`'center'` (`margin: 0 auto`)**.
   - **Windows GDI / Chromium Anti-Centering (`@page { size: auto; margin: 0; }`):** Ketika mencetak pada kertas LX-310 (`isDotMatrixContinuous === true`) dengan posisi samping (`'left'` atau `'right'`), deklarasi `@page` wajib menggunakan `size: auto; margin: 0;` (bukan `120.7mm auto` atau `139.7mm auto`) sementara `.receipt-container` mengunci lebar ketat (`100mm` / `120mm` / `203mm`). Hal ini mencegah Windows Print Spooler menaruh kanvas virtual sempit di tengah-tengah kereta cetak `9.5"` ketika driver Windows kasir masih menggunakan ukuran default `Letter / A4 / Fanfold`.
   - Tersedia kontrol override manual (`auto | left | center | right`), `paperOffsetMm` (`0–80 mm`, geser margin samping melewati lubang traktor), dan `paperTopOffsetMm` (`0–80 mm`, geser margin atas) di `ReceiptSettingsModal.tsx`.
   - **Kompensasi *Hardware Unprintable Top Margin* Epson LX-310 (`4.2mm` GDI Clipping Zone) Saat Cetak Tanpa Logo:** Driver Windows GDI Epson LX-310 memotong piksel pada area `Y = 0.0mm .. 4.2mm` di bawah garis perforasi sobekan atas. Seluruh preset Dot-Matrix / LX-310 (`76mm`, `120mm`, `140mm`, `241mm`, dan custom `isDotMatrixContinuous`) menerapkan *top padding* `5.5mm – 6mm`, dan `generateReceiptHtml()` menegakkan *Hardware Top-Margin Anti-Clip Guard* (`padding-top: 5.5mm–6mm` ketika `!hasVisibleLogo && !isFullPageSheet`, di mana `isFullPageSheet = dims.isPageSheet && !dims.isDotMatrixContinuous` agar kertas A4/lembaran penuh tetap mempertahankan padding `12mm–15mm`), sehingga baris pertama nama toko tidak pernah terpotong separuh di atas tanpa mempengaruhi jalur Bluetooth ESC/POS.
3. **Tata Letak Tabel 1-Baris Kompak (*Compact Half-Page Density*) & *Pure Black Anti-Dither* (`isAntiDither`):**
   - Pada kertas LX-310 (`isDotMatrixContinuous && printableWidthMm >= 95`), daftar barang dirender dalam format tabel 1-baris kompak (`ITEM / BARANG | QTY x HARGA | SUBTOTAL`) dengan `line-height: 1.25` dan `divider` rapat (`3px 0`) agar 1 lembar setengah halaman (`tinggi 5.5 inch / 14 cm`) mampu memuat 12–18 item belanjaan.
   - Saat `dims.isDotMatrixContinuous || dims.rawPaperSize === '76mm' || Math.abs(dims.widthMm - 76) < 1.5` aktif, sistem memaksa seluruh teks sekunder menjadi **Hitam Pekat 100% (`#000000`)** dan latar kotak catatan menjadi **Putih Bersih (`#ffffff`)** dengan border hitam tegas.
   - **Isolasi Flag `isDotMatrixContinuous` vs Printer Roll `76mm`:** Flag `isDotMatrixContinuous` **HANYA** boleh aktif untuk ukuran continuous form traktor LX-310 (`120.7mm`, `139.7mm`, `241.3mm`), **DILARANG** diaktifkan pada ukuran roll `76mm` (baik preset `'76mm'` maupun custom `7.6 cm`) agar printer roll `76mm` tetap mendapatkan **42 kolom** di jalur Bluetooth dan tidak terkena fallback 32 kolom.

### 27.3 Proteksi Kolom Bluetooth ESC/POS & Adaptive Dual-Speed Anti-Potong (`resolveBluetoothEscPosColumns` & `sendBleSegmentFlowControlled`)
1. **Dukungan Penuh Roll Thermal di Bluetooth & Isolasi Kertas Meja Komputer:**
   - Fungsi `resolveBluetoothEscPosColumns(paperSize)` mendukung seluruh rentang printer thermal Bluetooth: `44mm` (`24 kolom`), `58mm` (`32 kolom`), `76mm` (`42 kolom`), `80mm` (`48 kolom`), hingga `104mm/112mm` (`64–69 kolom`), serta lebar logo proporsional kelipatan 8 dot (`320` / `480` / `576 dots`). Rumus `computeDefaultPrintableWidthMm()` untuk roll kustom `66mm <= w <= 130mm` wajib mempertahankan kompensasi `w - 8`.
   - Jika `paperSize` disetel ke kertas meja komputer (`A4`, `241mm` LX-310, `140mm` LX-310, `120mm` LX-310, atau $> 115\text{mm}$), jalur Bluetooth otomatis melakukan *safe fallback* ke `32 kolom` dan logo `320 dots` agar payload Bluetooth tidak membengkak dengan ribuan byte spasi kosong.
2. **Adaptive Dual-Speed BLE Pacing (Cepat untuk Struk Pendek + 100% Anti-Potong untuk Struk Panjang):**
   - **Fast Burst Mode (Struk Normal $\le 1.280\text{ bytes}$ tanpa Logo):** Karena total payload berada jauh di bawah kapasitas RAM Buffer `4 KB` (`4.096 bytes`) printer thermal mini, paket `64 bytes` dikirim dengan jeda cepat **`10ms`** di PWA BLE (dan `0ms` *single-shot* 1KB di APK Android).
   - **Motor-Matched Anti-Clip Mode (Struk Panjang $> 1.280\text{ bytes}$ / 15–100+ Item atau Setelah Bitmap Logo):** Begitu struk melebihi `1.28 KB` atau mengikuti blok logo padat (`findEscPosLogoSplitOffset`), pengiriman otomatis menerapkan jeda pembakaran logo **`400ms–450ms`**, ritme motor **`40ms` per `64 bytes`**, serta **jeda pengurasan buffer `220ms` setiap `1.024 bytes`** (`140ms` di APK Android), menjamin struk sepanjang apa pun tidak pernah terpotong.
3. **Paralelisasi Pre-Checkout `/api/pos/order` & Lazy HTML Preview:**
   - Di `/api/pos/order`, 6 kueri validasi awal (`pos_shifts`, `products`, `product_variants`, `priceGuardSettings`, `resolveGuestCustomerId`, dan `businesses.timezone`) dieksekusi paralel dalam 1 `Promise.all()`.
   - Di `PaymentSuccessView.tsx`, `generateReceiptHtml()` hanya dievaluasi secara *lazy* jika kasir membuka drawer pratinjau (`showThermalPreview === true`), menjaga *main thread* tetap 0ms saat mengirim data ke printer Bluetooth.

---

## 28. Fast POS Barcode/SKU Scanning (0ms Exact-SKU + Hands-Free Listener) & Strict Cart Stock Guard

### 28.1 Larangan Auto-Add saat Ketik Manual & Standar `Enter` Exact-SKU 0ms (`lib/pos/posScanAndStock.ts`)
- **Anti-Pattern `filteredProducts.length === 1`:** Sistem **DILARANG KERAS** memasukkan item ke keranjang secara otomatis hanya karena hasil pencarian teks/ketik manual menyisakan 1 produk (berisiko *prefix collision* antar SKU seperti `SRJ10` vs `SRJ1023`, *ghost item* saat kasir mengecek harga/stok, serta konflik dengan *Hybrid Server Search*).
- **Exact-SKU Match Sinkronus (`0ms`) pada `Enter`:**
  - Fungsi `findExactSkuMatch(products, rawQuery)` di `@/lib/pos/posScanAndStock.ts` mencocokkan SKU produk utama (`product.sku`) dan SKU varian (`product_variants[].sku`) secara sinkronus di memori RAM (*bypass* debounce 250ms) saat event `Enter` diterima di kolom pencarian kasir.
  - Auto-add hanya berjalan jika hasil kecocokan SKU eksak bernilai unik (`status === 'single'`), lalu langsung membersihkan `searchQuery` & `debouncedSearch` dan mempertahankan fokus input. Jika `status === 'multiple'`, sistem membunyikan error beep dan meminta kasir memilih manual.
  - Apabila input yang di-`Enter` menyerupai nomor nota (`pos-...` atau `/^#?\d{4,}$/`) dan tidak cocok dengan SKU mana pun, handler berhenti agar banner *Layanan Nota* tetap tampil.
- **Direct Variant SKU Resolution:** Jika barcode yang di-scan cocok dengan SKU milik salah satu varian (`matchedVariant !== null`) dan produk tidak memiliki modifier wajib (`required`), sistem langsung menambahkan varian spesifik tersebut via `handleAddVariantItem` tanpa memunculkan `VariantSelectorModal`.
- **Global Hands-Free HID Barcode Scanner Listener (`POSWorkspace.tsx`):**
  - Listener `window.addEventListener('keydown', ...)` menangkap input karakter beruntun dari hardware scanner (jeda antar tombol `< 65ms`, panjang `>= 3`, diakhiri `Enter` dalam `< 120ms`) agar kasir dapat memindai barang beruntun tanpa klik kolom search.
  - Listener **WAJIB** nonaktif otomatis apabila ada modal yang terbuka (`isAnyModalOpen`), tab aktif bukan `'catalog'`, atau fokus berada di elemen `<input>`, `<textarea>`, `<select>`, maupun `contentEditable`.
- **Non-Blocking Micro-Feedback:**
  - `playPosBeep('success' | 'error')` menggunakan Web Audio API (`AudioContext` yang di-cache di level modul dan dibungkus `try/catch` agar aman di iOS/Safari/WebView).
  - Toast floating non-blokir (`scanToast`, auto-clear 2.4 detik) menampilkan konfirmasi `+1 Produk` atau alasan penolakan. Jika SKU tidak ditemukan pada input manual `Enter`, `searchInputRef.current?.select()` dijalankan agar scan berikutnya menimpa teks lama tanpa tergabung.

### 28.2 Strict Cart Stock Guard (Frontend & Backend Aggregated Validation)
- **Single Source of Truth (`lib/pos/posScanAndStock.ts`):**
  - Seluruh kalkulasi batas stok dipusatkan pada `getRemainingAllowedQty(cart, product, selectedVariant, excludeIndex)`, `getCartProductQty`, `getCartVariantQty`, dan `isPerVariantStockActive`.
  - **Scope Ketat `stock_type === 'tracked'`:** Pembatasan stok **HANYA** berlaku untuk produk dengan `stock_type === 'tracked'` (produk non-tracked, jasa, F&B, dan item keypad `custom-*` tetap `null`/tanpa batas).
  - **Fallback Stok Varian ke Induk (`isPerVariantStockActive`):** Stok per-varian hanya dipakai apabila varian/saudaranya memiliki nilai stok numerik aktif (`> 0`); jika tidak, validasi otomatis menggunakan `product.stock_quantity` agar produk yang dikelola di stok induk tidak terbaca `0`.
- **Enforced Across All Cart & Checkout Paths:**
  1. `handleProductTap` & `handleAddVariantItem` di `POSWorkspace.tsx` (menolak tap/scan jika sisa stok `< 1` atau `< addQty`).
  2. `handleUpdateQty` di `POSWorkspace.tsx` (tombol `+` di keranjang mengecek total akumulasi seluruh baris produk/varian yang sama).
  3. `CartItemEditModal.tsx` (prop `maxQuantity`, badge `Maks. stok`, clamping input & disable tombol `+`).
  4. `VariantSelectorModal.tsx` (props `existingProductQtyInCart` & `existingVariantQtyMap`, badge `Sisa stok tersedia`, clamping stepper `+`, serta disable tombol `+ Tambahkan ke Cart` saat sisa `<= 0`).
  5. `validateCartGuards()` di `POSWorkspace.tsx` (validasi pra-pembayaran sebelum membuka `CashPaymentModal`, melindungi transaksi *Hold Order* yang di-resume ketika stok di gudang sudah berkurang).
  6. `POST /api/pos/order` (`app/api/pos/order/route.ts`): mengagregasi total permintaan per `item.id` lintas seluruh baris keranjang (`requestedQtyByProduct`) sebelum membandingkan dengan `dbProd.stock_quantity`.

### 28.3 Stale-Cache Fallbacks (0ms Impact on Normal Scans)
- **O(1) Fresh Catalog Lookup (`productByIdMap` & `resolveFreshProductAndVariant`):** Validasi stok di keranjang, modal edit item, dan pra-checkout selalu mengambil data stok terbaru dari katalog RAM aktif, bukan snapshot lama di item keranjang atau Hold Order.
- **Silent Background Stock Revalidation (`triggerSilentStockRevalidate`):** Saat Stock Guard menolak penambahan karena stok lokal habis/mentok dan perangkat online, sistem menjalankan `searchProductsServer` secara non-blocking di latar belakang (cooldown 10 detik per produk) agar restok terbaru di server otomatis masuk ke L1/L2 cache tanpa reload halaman.
- **Online Server Fallback on Scan Miss:** Pada `handleBarcodeOrSkuSubmit`, pemeriksaan lokal tetap berjalan `0ms` terlebih dahulu. Hanya jika lokal `'none'`, online, tanpa spasi, dan panjang `>= 3`, sistem memanggil `searchProductsServer(trimmed)` lalu meneruskan `preferIncomingProduct = true` ke `applyExactSkuMatch` agar data segar dari server tidak tertimpa oleh closure `productByIdMap` sebelum render berikutnya.

---

## 29. Unified Layanan Nota Modal, Targeted Row Patching & World-Class Settlement Receipt

### 29.1 Single Unified Modal Instance (`POSContainer.tsx`) & Stack Preservation
- **Single Source of Truth Modal (`POSContainer.tsx`):** `OrderHistoryModal` dan `POSOrderDetailModal` dirender **satu kali saja** di level `POSContainer.tsx` dan dibagikan ke `POSHub.tsx` maupun `POSWorkspace.tsx` melalui prop `onOpenOrderHistory` dan `onOpenOrderDetail`. `POSWorkspace` hanya mempertahankan fallback lokal bila dipanggil di luar `POSContainer` (rute legacy `/orders/pos`).
- **Keep Parent List Open (`OrderHistoryModal` di bawah `POSOrderDetailModal`):** Memilih nota di `OrderHistoryModal` **DILARANG** menutup `OrderHistoryModal` (`setIsOrderHistoryOpen(false)` dihapus). Dengan begitu, saat kasir menutup `POSOrderDetailModal` (tombol Tutup atau Back HP/APK), layar kembali mulus ke daftar **Layanan Nota** (LIFO back-stack via `useModalBackHandler`).
- **Business-Switch Guard:** Saat `activeBusiness?.id` berubah di `POSContainer.tsx`, `isOrderHistoryOpen`, `selectedOrderForDetail`, `preloadedSession`, dan `lastPatchedOrder` wajib langsung di-reset.
- **Targeted In-Place Row Patching (`patchedOrder`):** Setelah pelunasan, void pembayaran, atau refund di `POSOrderDetailModal`, daftar di `OrderHistoryModal` **TIDAK** melakukan *full-list refetch*. Modal hanya menerima `patchedOrder` dan mem-patch 1 baris terkait di memori + `sessionStorage` dalam **0ms** (posisi scroll & filter tetap terjaga). Khusus retur/tukar barang (`_needsSingleRowRefresh: true`), hanya 1 baris nota tersebut yang diambil ulang via `.eq('id', targetId).maybeSingle()`.

### 29.2 Payment Breakdown (`paymentLines`) & Settlement Receipt Standard
- **Anti-Bug `Math.max` & Pembayaran Terakhir (`lib/pos/receiptDataBuilder.ts`):**
  - `buildReceiptDataFromOrder` wajib menyaring baris aktif di `order_payments` (mengecualikan yang sudah di-`void`) dan membangun `paymentLines` lengkap dengan **nama akun COA** (`account.name` dari join `accounts!payment_method_account_id`, dengan batch fallback `.from('accounts').in(...)`) serta tanggal singkat `DD/MM` bila pembayaran lebih dari 1 baris atau mode ringkas.
  - `Tunai Diterima` & `Kembalian` hanya ditampilkan jika pembayaran tunai tunggal atau `changeAmount > 0`. Untuk checkout gabungan piutang lama (*FIFO Waterfall*), `options.cashReceived` & `options.changeAmount` agregat wajib dipertahankan agar kembalian tidak tertimpa `change_amount: 0` dari slice waterfall.
- **Bukti Pelunasan Ringkas + Switcher 1-Klik (`ReceiptPreviewModal.tsx` & `POSOrderDetailModal.tsx`):**
  - Setelah pelunasan (`handleConfirmPayRemaining`) berhasil, sistem langsung membuka `ReceiptPreviewModal` dalam mode **`Bukti Pelunasan (Ringkas)`** (`hideItemsSection: true`, `receiptTitle: 'BUKTI PELUNASAN PIUTANG' | 'BUKTI PEMBAYARAN CICILAN'`) lengkap dengan tombol switcher 1-klik (`receiptModeToggle`) untuk beralih ke **`Nota Lengkap (Dengan Item)`**.
  - **Resilient Fallback:** Bila `fetchPayments` sesaat gagal/kosong setelah pelunasan sukses, sistem mensintesis baris fallback dari `paymentResult.payments` + `payments` sebelumnya.
- **Blok Piutang Nota Lain (`otherUnpaidOrders` — Paritas HTML & ESC/POS):**
  - `OrderHistoryModal.tsx` wajib menyertakan `customer_id` dalam query `orders` & mapping outbox.
  - `POSOrderDetailModal.tsx` dan `POSHub.tsx` (`handleDirectPrintOrder`) mengambil piutang nota lain via `/api/pos/customer-receivables` (otomatis mengecualikan Walk-in/Guest dan nota aktif) dengan guard `isUuid()` agar nota offline (`offline-...`) tidak memicu error UUID PostgreSQL.
  - Di `printerAdapter.ts` (`generateReceiptHtml` & `encodeReceiptToEscPos`), blok **`INFO PIUTANG PELANGGAN`** menampilkan hingga **5 `#order_number` nota lain** beserta nominal sisanya, meringkas sisanya sebagai `+N nota lainnya`, lalu menutup dengan **`TOTAL SISA PIUTANG`** (tetap mematuhi standar *zero-bold / anti-bleed*).

---

## 30. Pembatalan Lokal Nota Gagal Sinkron, Siklus Retur Penuh (*Full Return*), & Tombol Void/Refund Kontekstual

### 30.1 Soft-Cancellation Outbox Lokal untuk Nota Gagal Sinkron (Zero Hard-Delete)
- **Status `'cancelled'` pada Durable Outbox (`lib/pos/posOutboxDb.ts`):**
  - `PosOutboxStatus` mencakup `'cancelled'` disertai metadata opsional `cancelledAt` dan `cancelReason` pada `PosOutboxRecord`.
  - `getOutboxCountsSync` dan `getOutboxMirrorRecordsSync` wajib mengecualikan status `'cancelled'` agar badge jumlah gagal/pending dan banner peringatan di `POSHub`, `POSWorkspace`, serta `OrderHistoryModal` langsung bersih setelah dibatalkan.
  - `pruneOldSyncedOutboxRecords` hanya menghapus record berstatus `'synced'`, sehingga record lokal berstatus `'cancelled'` tetap tersimpan permanen di IndexedDB dan mirror `localStorage` sebagai jejak audit lokal.
- **Transisi Terkunci di `lib/pos/posCheckoutService.ts`:**
  - Fungsi `cancelFailedOutboxOrder(attemptId, businessId, reason?)` **HANYA** boleh mengubah record dengan `cur.status === 'failed'` menjadi `'cancelled'` (dilarang membatalkan `pending`, `syncing`, atau `synced`), menghapus callback sinkronisasi tertunda (`onSyncedCallbacks.delete(attemptId)`), dan memicu `emitOutboxChanged`.
  - `getOutboxOrders` menyertakan `'cancelled'` untuk ditampilkan di riwayat nota lokal, sementara `flushOfflineOrderQueue` hanya menarik `['pending', 'syncing', 'failed']` agar nota batal lokal tidak pernah dikirim ulang ke `/api/pos/order`.
- **UI & Filter Riwayat Nota (`OrderHistoryModal.tsx`):**
  - Baris `outboxStatus === 'failed'` menampilkan tombol **`Batalkan`** di samping **`Coba Ulang`** (desktop & mobile) dengan dialog konfirmasi yang menjelaskan bahwa nota belum masuk server/stok/jurnal dan tetap disimpan berstatus **Dibatalkan (Lokal)**.
  - Baris `outboxStatus === 'cancelled'` dirender dengan badge `🚫 Dibatalkan (Lokal)`, dikecualikan dari `writeOrderHistoryCache` (`!o.isPendingOfflineSync && !o.outboxStatus`), tidak memanggil `onSelectOrder` (tidak punya UUID server), dan dikecualikan dari tab `Belum Lunas` maupun `Lunas`.

### 30.2 Status Order pada Retur Penuh, Pembalikan HPP `unit_cost`, & Tombol Batal Kontekstual
- **Pembalikan HPP `unit_cost` untuk Produk `tracked` (`lib/pos/returns/returnsService.ts`):**
  - `quoteReturnService` wajib mengambil data `products` (`stock_type`, `cost_price`) untuk **seluruh produk pada `returnableLines` MAUPUN `exchangeItems`** (bukan hanya saat ada barang tukar), mengisi `trackedProductIds` untuk setiap produk bertipe `stock_type === 'tracked'`, dan melengkapi `line.unitCost` dari `products.cost_price` bila `line.unitCost <= 0`. Tanpa ini, retur murni (tanpa tukar barang) akan menghasilkan `unitCost = 0` dan melewatkan jurnal pembalik `Dr 102000 Persediaan Barang / Cr 501000 HPP`.
- **Transisi `status = 'cancelled'` pada Retur Penuh Tanpa Tukar Barang (`executeReturnService`):**
  - Ketika `quote.isFull && !quote.hasExchange && quote.newGrandTotal <= 0.01`, `executeReturnService` wajib menyetel `status = 'cancelled'` dan `payment_status = 'unpaid'` (bila `amount_paid <= 0.01`) secara konsisten di payload RPC `process_pos_return_v1`, fallback Node utama, maupun fallback kolom standar.
  - Untuk retur sebagian (`!quote.isFull`) atau tukar barang (`quote.hasExchange`), `orders.status` tetap dipertahankan (`'completed'`).
- **Tombol `Batalkan (Void)` / `Batalkan & Refund` di `POSOrderDetailModal.tsx` & Guard `return_status === 'full'`:**
  - Footer `POSOrderDetailModal.tsx` menampilkan tombol kontekstual **`Batalkan (Void)`** (jika `amountPaid <= 0.01`, misal setelah void pembayaran manual) atau **`Batalkan & Refund`** (jika `amountPaid > 0.01`) di samping `↩️ Retur / Tukar Barang` ketika `isCompleted && !isCancelled && currentOrder?.return_status !== 'full'`.
  - Ketika `status === 'cancelled'` atau `return_status === 'full' && grand_total <= 0.01`, komponen `POSOrderDetailModal.tsx`, `OrderHistoryModal.tsx`, dan `OrderDetailModal.tsx` wajib:
    1. Menampilkan status `Diretur Penuh` / `Dibatalkan` (bukan `Lunas` / `Selesai` / `Tagihan telah lunas sepenuhnya`).
    2. Menyembunyikan tombol `Retur / Tukar Barang`, `Ajukan Retur / RMA`, banner pelunasan, dan tombol `Refund` tabel, serta mengecualikan baris tersebut dari tab `Belum Lunas` dan `Lunas`.

---

## 31. Konfirmasi Hapus Transaksi Ditahan (Hold POS) Anti-Salah Sentuh

- **Zero 1-Tap Hard Delete (`app/pos/components/HoldModal.tsx`):**
  - Tombol hapus (`🗑️`) pada daftar *Transaksi Ditahan* **DILARANG** langsung mengeksekusi penghapusan permanen ke `pos_held_orders`.
  - Klik `🗑️` wajib membuka dialog konfirmasi in-app (`confirmDeleteOrder`) yang menampilkan ringkasan draft (`#HLD-...`, nama pelanggan, jumlah item, catatan bila ada, jam ditahan via `formatDisplayDate`, dan total nilai `Rp ...`) serta tombol sentuh `min-h-[44px]` (**Batal** dan **Ya, Hapus Draft**).
- **Pemisah Visual Anti *Fat-Finger*:**
  - Tombol cetak (`🍳` / `🖨️`) dan tombol hapus (`🗑️`) wajib dipisahkan secara visual dengan pembatas vertikal (`w-px h-6 bg-gray-200 mx-1`) dan area sentuh minimum `36x36px` (`min-w-[36px] min-h-[36px]`) untuk mencegah salah tekan di layar sentuh tablet.
- **Kepatuhan `mobile-modal-ux` (Nested LIFO & Unconditional Hooks):**
  - Dialog konfirmasi bersarang wajib mendaftarkan `useModalBackHandler(Boolean(confirmDeleteOrder), ...)` secara terpisah (diblokir saat mutasi `deletingId` sedang berjalan) sehingga tombol Back perangkat hanya menutup konfirmasi tanpa menutup modal daftar *Transaksi Ditahan*.
  - Seluruh hooks (`useModalBackHandler`, `useState`, `useEffect`, `useMemo`) wajib dideklarasikan sebelum `if (!isOpen) return null`, disertai pembersihan state `confirmDeleteOrder` & `deleteError` saat `!isOpen`.
- **Server-Validated Delete (`app/pos/components/POSWorkspace.tsx`):**
  - `handleDeleteHoldOrder` wajib mengirim header `x-business-id` (jika tersedia), memverifikasi `res.ok` pada `POST /api/pos/hold` (`action: 'delete'`), melempar error ke UI dialog konfirmasi bila gagal, dan hanya menghapus item dari state `heldOrders` / `activeHoldId` setelah server mengonfirmasi penghapusan berhasil.

---

## 32. Unifikasi Retur POS ke Pusat RMA (`/products/rma`), Potong Piutang Nota Lain, & Saldo Kredit 1-Klik

- **Isolasi Shift & Multi-Unit Bisnis pada Retur POS:**
  - `POSContainer.tsx` meneruskan `currentShiftId={preloadedSession?.activeShift?.id || null}` ke `POSOrderDetailModal.tsx` dan diteruskan ke `POSReturnModal.tsx` agar refund tunai memotong *Expected Cash* shift kasir yang aktif.
  - `app/api/pos/returns/route.ts` wajib memanggil `getApiContext({ req, requestedBusinessId })`, dan `POSReturnModal.tsx` wajib menyertakan `business_id` serta header `x-business-id` pada seluruh request `quote` dan `execute`.
  - `POSReturnModal.tsx` menggunakan *One-Time Transition Guard* (`prevIsOpenRef` + `prevOrderIdRef`, sesuai Aturan 1.7 / `AGENTS.md` Rule 18) sehingga input catatan/nominal kasir tidak ter-reset saat parent melakukan render ulang.
- **Proteksi Pelanggan Tamu (*Walk-in / Guest Guard*) untuk Store Credit & Potong Nota Lain:**
  - `quoteReturnService` dan `executeReturnService` (`lib/pos/returns/returnsService.ts`) mengecek nama pelanggan (`umum`, `pelanggan umum`, `walk-in`, `guest`) untuk menghasilkan `isGuestCustomer`. Pelanggan tamu dilarang menerima Saldo Kredit (`store_credit`) maupun memotong piutang nota lain (`apply_other_invoice`), dan tombol terkait disembunyikan di `POSReturnModal.tsx` maupun `POSOrderDetailModal.tsx`.
- **Potong Piutang Nota Lain (`apply_other_invoice`) dari Kasir POS:**
  - `RefundMethod` (`lib/pos/returns/types.ts`) dan `buildRefundLines()` (`lib/pos/returns/engine.ts`) mendukung `apply_other_invoice` (menerbitkan `202000 Saldo Kredit Pelanggan` terlebih dahulu, lalu `executeReturnService` memanggil `recordOrderPayment` dengan `paymentMethod: 'store_credit'` ke `targetOrderId`).
  - Deskripsi jurnal pelunasan nota tujuan wajib menggunakan **`Alokasi Saldo Kredit dari Nota #...`** (tanpa kata `'Retur'`, `'Refund'`, atau `'Pembatalan'`) agar kompatibel dengan `get_ledger_balances` *Cash Basis*.
  - `POSOrderDetailModal.tsx` meneruskan `appliedToOrder.id` via `onOrderUpdated` agar baris nota tujuan ikut ter-refresh di `OrderHistoryModal`.
- **Saldo Kredit Pelanggan 1-Klik di Layanan Nota POS (`POSOrderDetailModal.tsx`):**
  - Untuk nota POS `completed` yang masih memiliki sisa tagihan (`outstanding > 0.01`) milik pelanggan terdaftar dengan saldo `customer_store_credits.balance > 0`, `POSOrderDetailModal.tsx` menampilkan banner **Saldo Kredit Pelanggan Tersedia** dengan tombol **`⚡ Gunakan Saldo Kredit (Potong Tagihan Ini)`** yang memanggil `POST /api/pos/order/pay` (`payment_method: 'store_credit'`).
  - Setelah `handleVoidPayment` membatalkan pembayaran `store_credit`, modal wajib memanggil ulang `fetchStoreCreditBalance` agar banner langsung terbarui.
- **Unifikasi Tampilan di Pusat Retur & RMA (`/products/rma` & `GET /api/rma`):**
  - `GET /api/rma` menggabungkan `rma_requests` dan `pos_returns` (via `normalizePosReturnToRmaRecord` berlabel `channel: 'pos'`, `fulfillment_stage: 'inspected'`, `settlement_stage: 'settled'`), dengan fallback aman untuk `pos_returns` lama yang belum memiliki `settlement_json.requested_method` maupun bila tabel `pos_returns` belum tersedia.

---

## 33. End-to-End Keyboard-First POS `Enter` Flow & Print Iframe Focus Recovery

Untuk mendukung alur kasir *keyboard-first* penuh tanpa sentuh mouse maupun regresi fitur kasir eksisting:
$$\text{POSWorkspace (Keranjang)} \xrightarrow{\text{Enter / NumpadEnter}} \text{CashPaymentModal (Validate)} \xrightarrow{\text{Enter / NumpadEnter}} \text{PaymentSuccessView (Cetak)} \xrightarrow{\text{Enter / NumpadEnter}} \text{POSWorkspace (Transaksi Baru)}$$

### 33.1 Tahap 1: Keranjang ke Pembayaran (`POSContainer.tsx` & `POSWorkspace.tsx`)
- **Single Entrypoint `handleOpenPayment()`:** Tombol **Bayar** dan shortcut `Enter` / `NumpadEnter` wajib memanggil fungsi tunggal `handleOpenPayment()` yang menegakkan **Strict Session Gating** (`!activeShift` $\rightarrow$ `ShiftModal`), **`validateCartGuards()`** (Stock Guard + Price Guard HPP), serta `warmUpBluetoothPrinter()`.
- **Prioritas Mutlak Barcode/SKU & Cooldown `350ms`:**
  - Pada `searchInputRef`, apabila `searchQuery.trim().length > 0`, tombol `Enter` **wajib** tetap mengeksekusi `handleBarcodeOrSkuSubmit(searchQuery, 'input_enter')` untuk scan SKU exact `0ms` atau pencarian nomor nota (`POS-...`). Pembukaan pembayaran hanya berjalan saat `searchQuery.trim() === ''`.
  - Pada listener global `window` (`keydown`), burst scanner HID (`activeTab === 'catalog' && buffer.length >= 3 && now - lastKeyTime < 120`) diproses terlebih dahulu.
  - `lastBarcodeSubmitAtRef` mencatat waktu submit barcode/SKU; `Enter` pembayaran **diblokir selama `350ms`** pasca-scan untuk menahan scanner yang mengirim suffix ganda (`CR+LF`).
- **Isolasi Modal & Dropdown (`hasExternalModalOpen` + DOM Guard):**
  - `POSContainer.tsx` wajib meneruskan `hasExternalModalOpen={isOrderHistoryOpen || Boolean(selectedOrderForDetail)}` ke `POSWorkspace.tsx`.
  - `isAnyModalOpen` mencakup `isCustomerDropdownOpen` dan `Boolean(hasExternalModalOpen)`, ditambah guard DOM `!document.querySelector('[role="dialog"], .su-modal-dialog')` agar shortcut `Enter` tidak pernah menembus modal portal di atas layar.
- **Keamanan Fokus, Tab Keypad & Anti-Clipping Tablet:**
  - Nonaktif saat `e.repeat`, modifier (`Ctrl`/`Meta`/`Alt`/`Shift`), `isSearchingServer`, `checkingOut`, fokus pada `<input>`/`<textarea>`/`<select>`/`contentEditable`, atau tab `keypad` dengan nominal `> 0`.
  - Memanggil `e.preventDefault()` dan `.blur()` elemen tombol aktif (`Hold`, `Kosongkan`, kategori, `+`/`-`) sebelum membuka pembayaran agar tombol tidak ikut terklik ulang.
  - Tombol **Bayar** dilarang ditambah teks/badge ekstra (`Enter ↵`) demi menjaga standar *anti-clipping* panel keranjang tablet (Bab `pos-workspace-responsive-ux`).

### 33.2 Tahap 2: Pembayaran ke Validasi (`CashPaymentModal.tsx`)
- **Zero Stale Closure (`handleConfirmRef` & `handleToggleTenderRef`):** Listener `keydown` memanggil `handleConfirmRef.current()` dan `handleToggleTenderRef.current()` yang selalu disinkronkan di setiap render agar shortcut `Enter` dan `Alt+1..9` tidak pernah membaca closure lama.
- **Guard Re-Entrancy, Key Repeat & Cross-Stage Grace Window (`250ms`):**
  - `handleConfirm` menolak re-entrancy secara sinkronus via `if (isSubmitting || isSubmittingRef.current) return`.
  - Listener mengabaikan `e.repeat`, mendukung `e.key === 'Enter' || e.code === 'NumpadEnter'`, memanggil `e.preventDefault()` sebelum pengecekan waktu agar tombol terfokus tidak memicu klik ganda, serta menahan `Enter` / `Space` selama **`250ms`** sejak modal terbuka (`openedAtRef`) agar ketukan `Enter` dari `POSWorkspace` tidak langsung mengonfirmasi pembayaran.
- **Reset Sub-Modal di `prevIsOpenRef` & Dukungan `Enter` di Kolom `No. Ref`:**
  - Reset `isSplitBillOpen`, `isReceiptDetailsOpen`, `isAmountModalOpen`, `modalTargetLine`, `openedAtRef`, `isSubmittingRef`, serta `.blur()` input halaman belakang **wajib** dieksekusi hanya di dalam guard transisi pembukaan satu kali (`if (!isTransitionToOpen) return`) agar invarian `prevIsOpenRef` tetap utuh.
  - Pada input teks di luar modal edit nominal (seperti kolom `No. Ref / Approval`), pengetikan karakter (`0-9`, huruf, `Backspace`, `C`, `Space`) tetap berjalan normal, sedangkan `Enter` (setelah grace `250ms`) langsung mem-blur input dan memvalidasi pembayaran.

### 33.3 Tahap 3: Pemulihan Fokus Print Iframe & Kembali ke Workspace (`printerAdapter.ts` & `PaymentSuccessView.tsx`)
- **Akar Masalah Fokus Print Iframe:** Memanggil `iframe.contentWindow.focus(); iframe.contentWindow.print()` pada `#pos-thermal-print-iframe` (`lib/pos/printerAdapter.ts`) memindahkan fokus keyboard ke `<iframe>` tersembunyi sehingga event `keydown` tidak lagi diterima oleh `window` utama setelah cetak selesai.
- **Restore Focus di `lib/pos/printerAdapter.ts`:**
  - `printReceiptViaIframe()` dan `testPrintStationTicket()` wajib menjalankan `restoreParentFocus` (`iframe?.blur(); window.focus()`) melalui event `afterprint` (`{ once: true }`), pemanggilan langsung pasca-`print()`, dan fallback `setTimeout(..., 150)` tanpa menyentuh `generateReceiptHtml()`, ESC/POS, BLE 4KB flow control, maupun Android SPP bridge.
- **Focus Recovery & Stabilitas `PaymentSuccessView.tsx`:**
  - `restoreCompletionFocus()` mem-blur elemen `HTMLIFrameElement` yang aktif, memanggil `window.focus()`, dan mengarahkan fokus ke `newSaleBtnRef` (saat `hasPrinted === true`) atau `containerRef` (`tabIndex={-1}`). Dipanggil di `finally` pada `handlePrint()`, saat modal terbuka, dan melalui listener `window` `focus`.
  - Listener keyboard memakai `onCloseRef`, `hasPrintedRef`, `isVoidingRef`, dan `handlePrintRef`, mendukung `NumpadEnter`, mengabaikan `e.repeat` serta `isVoidingRef || isPrintingRef`, memanggil `e.preventDefault()` di awal cabang `Enter`, dan menerapkan *grace window* `250ms` setelah buka (`openedAtRef`) maupun setelah cetak (`printedAtRef`).
  - **Invarian Wajib:** Dependency array `useEffect` inisialisasi/auto-print (`[isOpen, receipt, checkoutKey, isSyncingOrderNumber, posMode.enableProductionTickets]`) **dilarang keras diubah** agar `hasPrinted` tidak ter-reset dan auto-print tidak terpicu dua kali; seluruh hook/ref tetap dideklarasikan sebelum early return (`Unconditional Hooks Invariant`).

---

## 34. Multi-Station Printer Routing & Moka/Zoho Printer Settings

- **Sinkronisasi Cache Stasiun & Peta Kategori (`syncProductionStationCache`):**
  - Setiap kali data `/api/pos/stations` dimuat (di `POSWorkspace`, `ReceiptSettingsModal`, `POSPrinterProductionManager`), sistem **wajib** menyinkronkan `shapeup_pos_stations` sekaligus `shapeup_pos_cat_map` (`category_id -> station_id`) ke `localStorage`. Tanpa `shapeup_pos_cat_map`, `buildKitchenTicketsFromItems()` akan jatuh ke fallback statis tanpa target printer stasiun.
- **Multi-Transport Station Dispatcher (`lib/pos/kitchenPrinterDispatcher.ts`):**
  - `printSingleKitchenTicket()` wajib me-resolve `DevicePrinterEntry` lokal via `resolveLocalPrinterForTicket(ticket)` sebelum memilih transport:
    - `lan` → kirim ESC/POS via `printViaLocalAgent({ lanIp, lanPort })`
    - `bluetooth` → kirim via `sendBluetoothRawBytes(payload, targetDeviceId, targetDeviceName)` (mendukung multi-perangkat `bluetoothPool` & Android SPP)
    - `system` → kirim ke `agentPrinterName` via Local Print Agent bila tersedia, atau fallback ke `printKitchenTicketViaIframe`.
    - `same_as_cashier` → tetap menjaga perilaku 1 printer eksisting tanpa perubahan.
- **Pelestarian Pengaturan Eksisting:** Kunci penyimpanan `shapeup_pos_receipt_settings`, `shapeup_pos_kitchen_settings`, `shapeup_pos_bt_id`, `shapeup_pos_bt_name`, dan `shapeup_pos_device_printers_v1_<deviceId>` **dilarang diubah atau di-reset** agar pengguna lama tetap langsung bisa mencetak.
- **Unified Mode POS & Anti-Kebocoran Tiket Dapur:** Mode POS (`Ritel` vs `F&B`) dikelola langsung di dalam `ReceiptSettingsModal` (`PrinterListTab`) tanpa modal bersarang terpisah, menyinkronkan `x-business-id` dan event `shapeup:pos-mode-changed`. `PaymentSuccessView` wajib mem-blok `handlePrintKitchen` saat `!posMode.enableProductionTickets` dan hanya meneruskan `receipt.orderNote` (bukan `receipt.note` / `footerNote`), serta `extractTableNumber()` wajib memakai word boundary `\b`.
- Untuk detail lengkap, baca [knowledge multi-station printer routing](../../knowledge/pos-multi-station-printer-routing.md).

---

## 35. Arsitektur Theme / Template POS Baru & Blueprint `F&B QuickBoard (BETA)`

- **Isolated Beta Shell (Dilarang Duplikasi `POSWorkspace.tsx`):**
  - Theme kasir baru **wajib** dibuat sebagai modul UI terpisah (contoh: `app/pos/fnb-beta/`), dirender via `POSContainer.tsx` (`currentView: 'hub' | 'workspace' | 'fnb_beta'`) agar tetap berbagi `preloadedSession`, 1 instance tunggal `OrderHistoryModal` & `POSOrderDetailModal`, LIFO `useModalBackHandler`, dan guard *business-switch* (`fnb_beta → hub`).
  - `POSHub.tsx` tetap mempertahankan **1 tombol `Buka Register Kasir`** (routing otomatis di `POSContainer.tsx`), sementara pemilihan mode (**Ritel & Fashion** | **Resto, Kafe & F&B** | **F&B QuickBoard BETA**) ditampilkan sejajar di `ReceiptSettingsModal.tsx` (**Mode Operasional POS**).
- **Zero Impact Pengguna Lama & Zero Migration:**
  - Default `getFnbTemplate(businessId)` **wajib** `'classic'` (key `shapeup_pos_fnb_template_${businessId}` agar tidak ter-purge saat pindah bisnis).
  - Layout QuickBoard disimpan di tabel `integrations` (`platform_name = 'pos_fnb_quickboard'`) dengan cache local-first berawalan `su_pos_` (`su_pos_quickboard_v1_${businessId}`), warna solid opaque (tanpa `bg-gradient-*` / `backdrop-blur-*`), dan mendukung tile `product | category | custom_item`.
  - `PaymentSuccessView` menerima prop opsional `forceFnbMode?: boolean` (default `false`) agar theme F&B otomatis mengaktifkan nota dapur tanpa mengubah pemanggil lama.
- **Anti-Miss Parity Checklist (13 Kontrak Wajib):**
  - Sebelum merilis theme POS baru, **wajib** memverifikasi seluruh 13 kontrak shared engine di dokumen knowledge: `updateLocalStock` (`quantity`), `POST /api/pos/hold` (`action: 'save'`, `total_items`, `grand_total`), `itemsPayload` (`variantId`, `variantName`, `costPrice`, `modifiers`), `CartLine.selectedVariant`, pewarisan HPP varian, Walk-in `'guest'`, `subscribeOutboxChanged(businessId, listener)`, `submitPosCheckout` (`cashierName`, `authorizations`, `isSyncingOrderNumber = false`), fallback `accounts` (`['ASSET', 'EQUITY']`), `VariantSelectorModal` (`onAddToCart`, `existingProductQtyInCart`, `existingVariantQtyMap`), named import `{ FullScreenModal }`, guard `unavailable` + `hasRequiredModifiers` + re-index `authorizations` saat hapus baris, serta `CashPaymentModal` (`mapCartToSplitItems` + `activeRegisterAccountId`).
- **Standar UI/UX QuickBoard & Dual-Mode Tile Editor:**
  - *Height-aware horizontal columns* (`ResizeObserver` sinkron 1:1 dengan CSS `gap-2.5` / header `50px` / padding `28px`), scroll *mouse wheel* vertikal → horizontal di desktop + panah `<`/`>` (tanpa *drag-scroll* di mode operasional; Drag & Drop khusus Mode Edit).
  - *Zero Layout Shift*: badge `cartQty` wajib `absolute top-2.5 right-2.5` (angka murni tanpa `×`, `pr-6` di judul). Kartu `Semua Menu` wajib seragam warna solid dengan `Menu Grup` (badge `HABIS` di kiri atas) dan bar kategori lega (`gap-2.5`, `px-3.5 py-1.5`).
  - *Dual-Mode Tile Modal (`QuickBoardTileModal.tsx`)*: tambah baru langsung *Quick Picker* 1-tap (pilih produk/kategori → simpan & tutup), edit tile eksisting membuka *Inspector* (*live preview*, `Ganti Produk`/`Ganti Kategori`, label, warna, ukuran, hapus).
- Untuk panduan lengkap dan peta file, baca [knowledge POS theme & QuickBoard architecture](../../knowledge/pos-theme-and-quickboard-architecture.md).

---

## 36. Mode `Retail QuickBoard (BETA)` (Minimarket Barcode-First, Shared `posWorkspaceEngine.ts`, & Reload-Persistent URL)

- **Isolated Beta Shell & Zero Migration (`app/pos/retail-quickboard/`):**
  - Dirender lewat `POSContainer.tsx` (`currentView: 'hub' | 'workspace' | 'fnb_beta' | 'retail_quickboard'`) dengan key preferensi `shapeup_pos_retail_template_${businessId}` (`getRetailTemplate` / `setRetailTemplate` di `lib/pos/posMode.ts`, default `'classic'`).
  - Memakai `businesses.pos_mode = 'retail'` eksisting (**0 perubahan database**), kolom `products.sku` / `product_variants.sku` untuk barcode, dan menyembunyikan 100% fitur dapur.
  - Pemilihan mode sejajar di `ReceiptSettingsModal.tsx` (**Ritel & Fashion** | **Retail QuickBoard BETA** | **Resto, Kafe & F&B** | **F&B QuickBoard BETA**).
- **Reload-Persistent URL (`/pos?view=retail_quickboard`) & Cold-Offline Hydration:**
  - Khusus `Retail QuickBoard (BETA)` (mode lama tetap belum disentuh), membuka register menyetel URL `/pos?view=retail_quickboard` via `window.history.replaceState(window.history.state, '', ...)` agar F5 / reload tidak kembali ke `POSHub` dan tetap kompatibel 100% dengan Service Worker (`public/sw.js` strip query params) & LIFO `useModalBackHandler`.
  - Inisialisasi `currentView` wajib `'hub'` saat SSR lalu dipulihkan di `useEffect` mount pertama (anti React 19 Hydration Mismatch), sementara hidrasi L2 cache (`su_pos_hub_v2_${businessId}`, validasi `parsed.userId === userProfile.id`) dipisahkan dari guard satu-kali agar *cold-offline reload* tetap membaca shift aktif begitu `userProfile.id` siap.
- **Shared Headless Workspace Engine (`lib/pos/posWorkspaceEngine.ts`):**
  - Memusatkan logika bisnis reusable ("Sekali Edit, Berubah Semua"): `computePosCartTotals` (§13.3), `applyCartLineWholesale`, `validatePosCartBeforePayment` (agregasi stok induk + per-varian + Price Floor HPP + diskon global), `reIndexItemAuthorizations`, `collectCartAuthorizations`, `openPosShiftRequest`, `closePosShiftRequest`, `fetchPosSessionBootstrap` (dengan `fetchWithTimeout` `AbortController` 8s–12s anti *Lie-Fi*), `fetchCustomerUnpaidReceivables`, dan `buildPriorDebtReceiptFields` (paritas 100% struk FIFO Waterfall & blok `INFO PIUTANG PELANGGAN` §29.2).
- **Minimarket Barcode & Keyboard-First UX (`lib/pos/posScanAndStock.ts`):**
  - Mendukung prefix multiplier `qty*SKU` / `qtyxSKU` (`parseBarcodeQuantityPrefix`, batas `1..9999`) dan lookup `O(1)` (`buildSkuIndexMap` + `findExactSkuFromIndex`, teruji `< 2ms` pada 10.000 SKU).
  - *Table-First Layout* (68% tabel keranjang `RetailCartTable` + 32% panel total raksasa `#F8FAFF` tanpa quick button), *Inline Smart Barcode/Search Bar* ber-Portal Dropdown (`useComboboxNavigation` + DOM Windowing 50 item + `useModalBackHandler` LIFO), modal opsional `RetailPriceCheckModal` (`F6` Cek Harga & `F10` Browse Katalog dengan header `sticky -top-5 z-20` tanpa *nested scrollbox*), shortcut `F2`/`F4`/`F6`/`F8`/`F9`/`F10`/`↑↓`/`+-`/`Del`/`Enter`, serta guard sinkronus `isHoldingRef`, `isCheckingOutRef`, `scanRequestSeqRef`, `focusScanInputOnDesktop`, & clamping numerik defensif.
  - **Capture-Phase `Escape` Guard:** Listener `window.addEventListener('keydown', ..., true)` saat `!isAnyModalOpen` + `stopImmediatePropagation()` di `onKeyDown` input scan memastikan `Esc` hanya menutup dropdown SKU / mengosongkan input scan tanpa menembus ke `useModalBackHandler` (`POSContainer.handleBackToHub`).
  - **ShapeUp Branded Outer Frame (Zoho Crisp 60-30-10) & Responsive Table:** Outer shell memakai [`.su-pos-brand-frame`](file:///home/antigravity/faizalamanda/shapeup-crm/app/globals.css#L237-L249) (`lg:px-1.5 lg:pb-1.5`, default solid `#1D4ED8` untuk PC/WebView lawas, gradasi progresif Blue-to-Sky khusus desktop modern via `data-modern-gpu="1"` + `@supports`, tanpa `bg-gradient-*` / `backdrop-blur-*` di area kerja) + `ShapeUpBrandMark` (`#2563EB` & `#F59E0B`) + *elevated white folder-tab* di desktop (`lg+`). `RetailCartTable` memakai `lg:table` (`SKU` `hidden xl:table-cell`, kolom `Sat.` terpisah agar `pcs` tidak menambah baris, badge hanya saat grosir/otorisasi) dan *Compact Card* proporsional di `< 1024px` (`lg:hidden`, harga inline `/{unit}`).
- Detail lengkap lihat Bab 6 di [knowledge POS theme & QuickBoard architecture](../../knowledge/pos-theme-and-quickboard-architecture.md).



