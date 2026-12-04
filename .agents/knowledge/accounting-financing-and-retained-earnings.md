# Akuntansi Pendanaan (Modal & Pinjaman), Auto-Rollover Laba Ditahan & Standar UI Jurnal — ShapeUp CRM

Dokumen ini mendefinisikan standar arsitektur akuntansi ramah UMKM untuk pencatatan **Modal & Pinjaman (`financing`)**, **COA Pinjaman (`210000`) & fallback bisnis lama**, **klasifikasi Aktivitas Pendanaan pada Arus Kas**, **Auto-Rollover Laba Ditahan vs Laba Tahun Berjalan di Neraca**, serta **standar Portal Dropdown pada modal jurnal**.

---

## 1. Transaksi Terkategori Cepat: Tipe `🏦 Modal & Pinjaman` (`financing`)

**Lokasi Implementasi:** [app/accounting/transactions/page.tsx](file:///home/faiz-jazuli/shapeup-crm/app/accounting/transactions/page.tsx)

Selain `expense`, `income`, dan `transfer`, Tab *Transaksi Terkategori (Cepat)* menyediakan kartu ke-4 **`🏦 Modal & Pinjaman`** (`catType === 'financing'`) dengan 4 sub-aksi ramah UMKM:

| Sub-Aksi (`catFinancingSubType`) | Deskripsi | Jurnal Otomatis (`catPreview`) |
| :--- | :--- | :--- |
| `capital_in` (**Setor Modal**) | Kas masuk dari pemilik / investor | `Dr Kas/Bank` · `Cr Ekuitas` (default `301000 Modal Pemilik`) |
| `owner_draw` (**Tarik Modal / Prive**) | Penarikan kas oleh pemilik / dividen | `Dr Ekuitas` (default `302000 Prive` / `303000` untuk dividen) · `Cr Kas/Bank` |
| `loan_in` (**Terima Pinjaman**) | Dana masuk dari bank / pinjaman | `Dr Kas/Bank` · `Cr Kewajiban` (default `210000 Hutang Bank / Pinjaman Usaha`) |
| `loan_repay` (**Bayar Cicilan Hutang**) | Pelunasan pokok (+ bunga opsional) | `Dr Pokok Pinjaman` (+ opsional `Dr Beban Bunga` default `504000`) · `Cr Kas/Bank` |

**Aturan Penting Tab Cepat:**
1. **Tanpa Pajak PSAK:** Blok *Pengaturan Pajak Indonesia (PSAK)* (`PPN 11%`, `PPh 23`, `PPh Final 4(2)`) **WAJIB disembunyikan** untuk `transfer` dan `financing` (hanya aktif untuk `income` dan `expense`).
2. **Anti-Stale Account & Filter Kas/Bank:**
   - Saat berpindah antar tipe (`income`, `expense`, `transfer`, `financing`) atau antar sub-aksi pendanaan, sistem wajib memvalidasi kesesuaian akun tujuan (`isCategoryAccountValidForMode`) dan otomatis mereset ke default yang sesuai (`getDefaultCategoryAccount`) agar akun `EXPENSE`/`REVENUE` sebelumnya tidak terbawa ke `transfer` atau `financing`.
   - Dropdown Kas/Bank (`catPayAccount`) dan akun tujuan *Transfer Bank* menggunakan `filterFn={isCashBankAccount}` dari [lib/coa.ts](file:///home/faiz-jazuli/shapeup-crm/lib/coa.ts) (dengan fallback ke seluruh akun `ASSET` hanya jika bisnis belum memiliki akun yang cocok dengan `isCashBankAccount`).
   - *Transfer Bank* memblokir pengiriman apabila akun asal dan akun tujuan sama (`catPayAccount === catCategoryAccount`).

---

## 2. Standar COA Pinjaman (`210000`) & Fallback 3 Lapis (Bisnis Baru vs Lama)

**Akun Default:**
- Kode: `210000`
- Nama: `Hutang Bank / Pinjaman Usaha`
- Type: `LIABILITY`
- Sub-Type: `non_current_liabilities`

**Mekanisme Lintas Siklus Hidup Bisnis:**
1. **Bisnis Baru:** Terdaftar di `DEFAULT_COA_TEMPLATE` ([lib/coa.ts](file:///home/faiz-jazuli/shapeup-crm/lib/coa.ts)) **dan** fungsi trigger database `public.seed_default_coa_for_business` ([20261202090000_add_financing_loan_coa_and_cash_flow.sql](file:///home/faiz-jazuli/shapeup-crm/supabase/migrations/20261202090000_add_financing_loan_coa_and_cash_flow.sql)) dengan `ON CONFLICT (business_id, code) DO NOTHING`.
2. **Bisnis Lama (3-Layer Zero-Regression Fallback):**
   - **Lapis 1 — Backfill SQL Idempoten:** Migrasi `20261202090000` menyisipkan `210000` ke seluruh baris `public.businesses` via `ON CONFLICT (business_id, code) DO NOTHING` tanpa menimpa akun kustom.
   - **Lapis 2 — UI Graceful Fallback (tahan jika migrasi belum jalan / akun `210000` dihapus):** Dropdown akun pinjaman mengizinkan seluruh akun `LIABILITY` dengan urutan prioritas auto-select: `code === '210000'` $\rightarrow$ `sub_type === 'non_current_liabilities'` / `code.startsWith('21' | '22')` $\rightarrow$ nama mengandung `pinjaman`/`hutang bank` $\rightarrow$ akun `LIABILITY` pertama. Jika belum ada akun pinjaman khusus (`!hasFinancingLoanAccount`), tampilkan tombol 1-klik `+ Buat Akun [210000] Hutang Bank` di bawah dropdown.
   - **Lapis 3 — Pemisahan Tegas dari Hutang Usaha (AP):**
     - `get_ap_ar_summary` hanya menghitung akun `LIABILITY` dengan `sub_type = 'payable'` (`201000` & `201100`), sehingga hutang pinjaman `210000` **tidak mencemari** saldo Hutang Usaha (AP) di Cash Flow Dashboard.
     - Neraca ([app/accounting/balance-sheet/page.tsx](file:///home/faiz-jazuli/shapeup-crm/app/accounting/balance-sheet/page.tsx)) mengelompokkan `sub_type === 'non_current_liabilities'` atau kode `21*`/`22*` ke bagian **Kewajiban Jangka Panjang**.

---

## 3. Klasifikasi Aktivitas Pendanaan di Laporan Arus Kas (`get_cash_flow_summary`)

**Migrasi:** [20261202090000_add_financing_loan_coa_and_cash_flow.sql](file:///home/faiz-jazuli/shapeup-crm/supabase/migrations/20261202090000_add_financing_loan_coa_and_cash_flow.sql)

- CTE `fin_flows_q` pada RPC `public.get_cash_flow_summary` wajib mencakup:
  - `a.type = 'EQUITY'` (Setor Modal, Prive, Dividen), **DAN**
  - `a.type = 'LIABILITY'` pendanaan: `a.sub_type = 'non_current_liabilities'` atau (`a.sub_type IS NULL` dan `a.code LIKE '21%' OR a.code LIKE '22%'`).
- Dengan demikian penerimaan pinjaman (`+amount`) dan pelunasan pokok pinjaman (`-amount`) tercatat resmi di **Aktivitas Pendanaan** tanpa tumpang tindih (*zero overlap*) dengan `ops_suppliers_q` (`payable` / `201%`). Pembayaran **bunga pinjaman** (`504000`, `EXPENSE`, `sub_type = 'interest'`) tetap masuk ke **Aktivitas Operasional** (`ops_expenses_q`) sesuai standar PSAK 2 (*Direct Method*).
- **Pembaruan Migrasi Pajak & EBITDA ([20261204153000_tax_foundation_and_ebitda_coa.sql](file:///home/faiz-jazuli/shapeup-crm/supabase/migrations/20261204153000_tax_foundation_and_ebitda_coa.sql)):** `get_cash_flow_summary` menambahkan CTE `ops_taxes_q` (`ops_outflows_taxes`) untuk menangkap mutasi kas kewajiban lancar pajak (`201200` / `current_liabilities`) dan beban pajak penghasilan (`506000` / `income_tax`, termasuk `expense_payments` berkategori `506000`), sementara `ops_expenses_q` mengecualikan `income_tax` dan `ops_suppliers_q` mengecualikan `2012%` agar tidak terjadi tumpang tindih maupun penghitungan ganda.

---

## 4. Auto-Rollover Laba Ditahan vs Laba Tahun Berjalan di Neraca (`/accounting/balance-sheet`)

**Lokasi:** [app/accounting/balance-sheet/page.tsx](file:///home/faiz-jazuli/shapeup-crm/app/accounting/balance-sheet/page.tsx)

ShapeUp CRM menerapkan **Model Perpetual / Auto-Rollover** (standar Xero, QuickBooks Online, Wave, Mekari Jurnal, Kledo) tanpa memaksa pengguna membuat jurnal penutup fisik (*closing entry*) tiap akhir tahun:

1. **Pengambilan Saldo Paralel:** `loadData` memanggil `fetchLedgerBalances()` secara paralel via `Promise.all`:
   - **Saldo Kumulatif:** `undefined -> asOfDate` (`balances`).
   - **Saldo Tahun Berjalan (YTD):** `${tahun}-01-01 -> asOfDate` (`ytdBalances`).
2. **Rumus Pemisahan Otomatis (`sheetData`):**
   - `totalHistoricalEarnings = historicalRevenue - historicalExpense` (dari `balances`).
   - `currentYearEarnings = ytdRevenue - ytdExpense` (dari `ytdBalances`) $\rightarrow$ ditampilkan sebagai **`Laba Tahun Berjalan (<tahun>)`**.
   - `priorYearEarnings = totalHistoricalEarnings - currentYearEarnings` $\rightarrow$ digabungkan otomatis ke saldo tampilan akun **`303000 Laba Ditahan`** (atau akun `EQUITY` yang namanya mengandung `laba ditahan`) disertai keterangan sub-baris jika `priorYearEarnings !== 0`.
   - **Fallback COA Kustom:** Jika bisnis tidak memiliki akun `303000` / *Laba Ditahan*, sistem menampilkan baris `Laba Ditahan (Akumulasi Tahun Sebelumnya)` agar `totalEquity` tetap identik dan Neraca selalu seimbang (`Aset = Kewajiban + Ekuitas`).
3. **Integritas Ledger `303000`:** Akun `303000` di `journal_lines` hanya mencatat mutasi langsung (Saldo Awal migrasi, pembagian Dividen, atau penyesuaian audit) sehingga laporan Laba Rugi tahun-tahun sebelumnya tetap utuh dan tidak pernah ter-nol-kan.

---

## 5. Standar Portal Dropdown pada Modal Transaksi (`SearchableAccountSelect`)

**Lokasi:** [app/accounting/transactions/page.tsx](file:///home/faiz-jazuli/shapeup-crm/app/accounting/transactions/page.tsx)

- Untuk mencegah menu pilihan akun terpotong batas kontainer di dalam tabel **Jurnal Umum Manual** maupun **Edit Transaksi**:
  - Menu popover `SearchableAccountSelect` **WAJIB** dirender melalui `createPortal(..., document.body)` dengan `position: fixed`, `zIndex: 70`, lebar minimal `280px` yang di-clamp terhadap viewport, auto-flip ke atas apabila ruang bawah `< 280px && rect.top > 280`, serta listener `scroll` (capture phase `true`) dan `resize` selama terbuka.
  - Wrapper tabel grid Jurnal Umum dan Edit Transaksi **DILARANG** memakai `overflow-hidden`; gunakan `rounded-t-xl` pada header dan `rounded-b-xl` pada footer tabel.

