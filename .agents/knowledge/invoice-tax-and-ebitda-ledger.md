# Pajak Kustom Invoice, Preset Negara, & Laporan Laba Rugi EBITDA — ShapeUp CRM

Dokumen ini mendefinisikan standar arsitektur **Tahap 1 (Pondasi Pajak & EBITDA)** di ShapeUp CRM yang menggabungkan kemudahan UX ala **Wave Apps** (pajak kustom per bisnis dengan preset default negara) dengan kepatuhan akuntansi **PSAK / IFRS** (*pass-through liabilities*, *withholding tax assets*, dan laporan Laba Rugi Multi-Step ber-EBITDA).

---

## 1. Arsitektur Pajak Kustom & Preset Negara

**Migrasi Database:** [20261204153000_tax_foundation_and_ebitda_coa.sql](file:///home/faiz-jazuli/shapeup-crm/supabase/migrations/20261204153000_tax_foundation_and_ebitda_coa.sql)

1. **Identitas Negara Bisnis & Pajak Order:**
   - `public.businesses.country_code` (`text NOT NULL DEFAULT 'ID'`).
   - `public.orders.tax_total` (`numeric(15,2) NOT NULL DEFAULT 0`).
2. **Katalog Pajak Bisnis (`public.business_taxes`):**
   - Kolom utama: `id`, `business_id`, `name`, `short_code`, `rate` (`CHECK >= 0 AND <= 100`), `tax_type` (`'sales_tax' | 'withholding_tax'`), `is_inclusive_default`, `is_default`, `is_active`, `account_id` (FK opsional ke `accounts.id`), `country_code`, `sort_order`.
   - Indeks: `idx_business_taxes_biz_active (business_id, is_active, sort_order)`.
   - **Keamanan Multi-Tenant RLS:** Policy `FOR ALL TO authenticated` wajib memakai klausul union (`businesses.owner_id = auth.uid()` `UNION` `business_staff.profile_id = auth.uid()` `OR` `profiles.active_business_id = business_id`) pada `USING` dan `WITH CHECK`, disertai `GRANT SELECT, INSERT, UPDATE, DELETE ... TO authenticated, service_role`.
3. **Preset Negara (`COUNTRY_TAX_PRESETS` di [lib/taxEngine.ts](file:///home/faiz-jazuli/shapeup-crm/lib/taxEngine.ts)):**
   - **`ID` (Indonesia — Default):**
     - `PPN 11%` (`sales_tax`, `is_active: true`, default COA `201200`)
     - `PB1 / Pajak Restoran 10%` (`sales_tax`, `is_active: false`, default COA `201200`)
     - `PPh 23 (Jasa) 2%` (`withholding_tax`, `is_active: false`, default COA `105100`)
   - **`SG` (Singapura):** `GST 9%` (`sales_tax`, default COA `201200`).
   - **`MY` (Malaysia):** `SST 8%` (`sales_tax`, default COA `201200`).

---

## 2. Shared Pure Tax Engine (`lib/taxEngine.ts`)

**Lokasi:** [lib/taxEngine.ts](file:///home/faiz-jazuli/shapeup-crm/lib/taxEngine.ts) *(pure TypeScript, tanpa ketergantungan DB/React agar identik di UI, API, dan `orderLedger.ts`)*.

1. **`calculateInvoiceTaxes()` — Zero-Decimal IDR & Zero-Drift Rounding:**
   - Seluruh nilai moneter dibulatkan ke integer IDR (`Math.round`).
   - **Mode `exclusive`:** Pajak ditambahkan di atas Dasar Pengenaan Pajak (`DPP = lineBase`), `grandTotal = netRevenueSubtotal + salesTaxTotal - withholdingTaxTotal + shippingCost + otherFees`.
   - **Mode `inclusive`:** `DPP = Math.round(lineBase / (1 + totalSalesRate / 100))` dan `totalIncTax = lineBase - DPP`. Jika ada lebih dari satu pajak penjualan pada item yang sama, selisih pembulatan 1 rupiah dialokasikan ke pajak dengan tarif terbesar sehingga **`DPP + sum(salesTaxAmounts) === lineBase` secara ketat**.
   - **Withholding Tax (`PPh 23`):** Selalu dihitung dari `DPP` (`Math.round(DPP * rate / 100)`) dan **mengurangi kas/piutang tagihan (`grandTotal`)** tanpa mengurangi nilai pendapatan penjualan (`401000`).
2. **Prinsip Snapshot Immutability (`extractOrderTaxSummary()`):**
   - Setiap faktur menyimpan snapshot tarif saat diterbitkan di `orders.raw_source_data.tax_lines` (`tax_id`, `name`, `short_code`, `rate`, `tax_type`, `is_inclusive`, `taxable_amount`, `tax_amount`, `account_id`) bersama `raw_source_data.total_tax`, `raw_source_data.tax_total`, dan `orders.tax_total` — menjaga kompatibilitas penuh dengan RPC `profit_dashboard_rpc`, `revenue_report_rpc`, dan `orders_report_rpc`.
   - Perubahan tarif atau penonaktifan pajak di `business_taxes` tidak pernah mengubah nilai invoice historis.
3. **Double-Entry Guard (`validateBalancedJournalLines()`):**
   - Memastikan total `debit === credit` dalam integer IDR sebelum posting transaksi ke General Ledger.

---

## 3. Klasifikasi Akuntansi 3 Jenis Pajak & Standar COA

**Lokasi:** [lib/coa.ts](file:///home/faiz-jazuli/shapeup-crm/lib/coa.ts), [lib/accountHelper.ts](file:///home/faiz-jazuli/shapeup-crm/lib/accountHelper.ts), [app/accounting/coa/page.tsx](file:///home/faiz-jazuli/shapeup-crm/app/accounting/coa/page.tsx)

| Kategori Pajak | Contoh | Sifat Akuntansi | Akun COA & `sub_type` | Dampak ke Laba Rugi & EBITDA |
|---|---|---|---|---|
| **Pajak Penjualan (*Pass-Through*)** | PPN 11%, PB1 10% | Kewajiban titipan negara | `201200 Hutang Pajak` (`LIABILITY`, `current_liabilities`) | **Nol (`Rp 0`)** — memisahkan PPN dari omzet agar Revenue & EBITDA akurat. |
| **Pajak Potong B2B (*Withholding*)** | PPh 23 (2%) | Kredit pajak dibayar di muka | `105100 Pajak Dibayar di Muka` (`ASSET`, `current_assets`) | **Nol (`Rp 0`)** — mengurangi Piutang Usaha, bukan pengurang omzet. |
| **Pajak Penghasilan Usaha (*Income Tax*)** | PPh Final UMKM 0,5%, PPh Badan | Beban pajak perusahaan (huruf **"T"** pada EBITDA) | `506000 Beban Pajak Penghasilan` (`EXPENSE`, `income_tax`) | Tampil di bawah **EBT** mengurangi **Laba Bersih**; **TIDAK mengubah EBITDA**. |

- **Beban Bunga (`504000`):** `sub_type` diperbarui dari `'expense'` menjadi `'interest'` agar dipisahkan di bawah **EBIT** (huruf **"I"** pada EBITDA).
- **UI Bagan Akun (`/accounting/coa`):** `SUB_TYPES_MAP.EXPENSE` menyertakan `'interest'` dan `'income_tax'`; `CLASSIFICATION_MAP.LIABILITY` menyertakan grup `tax_payables` (`2012`).
- **Transaksi Cepat (`/accounting/transactions`):** Pemetaan `ppnKeluaranAcc` diluruskan ke `201200` (bukan `202000` yang merupakan *Pendapatan Diterima di Muka / Kredit Pelanggan*) dan `ppnMasukanAcc` memprioritaskan `105100` / `104000`.

---

## 4. Laporan Laba Rugi Multi-Step Ber-EBITDA

**Lokasi:** [app/accounting/profit-loss/page.tsx](file:///home/faiz-jazuli/shapeup-crm/app/accounting/profit-loss/page.tsx)

`computePLReportData()` mengelompokkan setiap akun `REVENUE` dan `EXPENSE` secara **mutually exclusive** (setiap akun tepat masuk ke 1 bucket sehingga `netProfit` selalu identik 1:1 dengan `Laba Tahun Berjalan` di Neraca):

1. **REVENUE:**
   - `otherIncomeList`: `sub_type === 'other_income'` (atau fallback `!sub_type` kode `403*` / nama `lain-lain`).
   - `revenueList` (Pendapatan Usaha): seluruh akun `REVENUE` lainnya.
2. **EXPENSE (urutan prioritas ketat):**
   - `hppList`: `sub_type === 'cogs'` (atau fallback `501*` / `harga pokok` / `hpp`).
   - `depreciationList`: `sub_type === 'depreciation'` (atau fallback `505*` / `penyusutan`/`amortisasi` dengan pengecualian tegas `!code.startsWith('502') && !name.includes('retur')` agar `502100 Beban Kerusakan & Penyusutan Retur` tetap di OpEx).
   - `interestList`: `sub_type === 'interest'` (atau fallback `504*` / `bunga`).
   - `incomeTaxList`: `sub_type === 'income_tax'` (atau fallback `506*` / `pajak penghasilan` / `pph`, sehingga `503800 Beban Pajak, Retribusi & Perizinan` tetap di OpEx).
   - `expenseList` (Beban Operasional / OpEx): seluruh akun `EXPENSE` sisanya.
3. **Rumus Berjenjang:**
   $$\text{Laba Kotor} = \text{Pendapatan Usaha} - \text{HPP}$$
   $$\text{EBITDA} = \text{Laba Kotor} - \text{OpEx}$$
   $$\text{EBIT} = \text{EBITDA} - \text{Penyusutan \& Amortisasi}$$
   $$\text{EBT} = \text{EBIT} + \text{Pendapatan Lain-lain} - \text{Beban Bunga}$$
   $$\text{Laba Bersih (Net Profit)} = \text{EBT} - \text{Beban Pajak Penghasilan}$$

---

## 5. Sinkronisasi Arus Kas Pajak (`get_cash_flow_summary`)

**Migrasi:** [20261204153000_tax_foundation_and_ebitda_coa.sql](file:///home/faiz-jazuli/shapeup-crm/supabase/migrations/20261204153000_tax_foundation_and_ebitda_coa.sql) · **UI:** [app/accounting/cash-flow/page.tsx](file:///home/faiz-jazuli/shapeup-crm/app/accounting/cash-flow/page.tsx)

- **`ops_expenses_q`:** Mengecualikan `COALESCE(a.sub_type, '') <> 'income_tax' AND a.code <> '506000'` agar pembayaran PPh tidak tercatat ganda.
- **`ops_taxes_q` (`ops_outflows_taxes`):** Menangkap mutasi kas pada akun kewajiban lancar (`LIABILITY` dengan `sub_type = 'current_liabilities'` atau `code LIKE '2012%'`) maupun pajak penghasilan (`EXPENSE` `income_tax` / `506000`), baik dari jurnal langsung (`NOT cl.is_subledger_payment`) maupun dari modul Pengeluaran (`expense_payments` yang `category_account_id`-nya menunjuk ke `506000` / `income_tax`).
- **`ops_suppliers_q`:** Mengecualikan `2012%` saat `sub_type IS NULL` agar hutang pajak tidak tercampur ke arus kas pemasok.

---

## 6. Implementasi Tahap 2 — Pengaturan Pajak Custom, Invoice, & Posting Jurnal

1. **Server Tax Helper & Anti-Double-Seed (`lib/taxServerHelper.ts`):**
   - `getOrSeedBusinessTaxes(businessId, supabaseAdmin)` menggunakan L0 memory cache (TTL 60 detik) serta *single-flight deduplication* (`inFlightTaxFetches`) sehingga panggilan paralel saat mount halaman tidak memicu *double-seeding* preset negara.
   - `invalidateBusinessTaxesCache(businessId)` wajib dipanggil di setiap mutasi `POST`, `PATCH`, dan `DELETE` pajak.
   - `resolveValidatedTaxAccountId()` memastikan `account_id` yang dipilih benar-benar milik `business_id` di tabel `accounts`, dengan fallback ke `201200` (`sales_tax`) atau `105100` (`withholding_tax`).
2. **API Manajemen Pajak (`/api/taxes` & `/api/taxes/[id]`):**
   - [app/api/taxes/route.ts](file:///home/faiz-jazuli/shapeup-crm/app/api/taxes/route.ts): `GET` (opsi `?include_accounts=true`), `POST` dengan pencegahan duplikasi nama aktif (HTTP 409) dan *upsert-like recovery* (mengaktifkan kembali + memperbarui baris yang sebelumnya diarsipkan `is_active: false`), serta `PATCH` (`action: 'update_country'`).
   - [app/api/taxes/[id]/route.ts](file:///home/faiz-jazuli/shapeup-crm/app/api/taxes/%5Bid%5D/route.ts): `PATCH` untuk ubah tarif/default/status aktif, dan `DELETE` melakukan *soft archive* (`is_active: false`) secara default agar snapshot invoice historis tetap terjaga.
3. **Antarmuka Pengaturan Pajak & Komponen Invoice:**
   - [app/settings/taxes/page.tsx](file:///home/faiz-jazuli/shapeup-crm/app/settings/taxes/page.tsx) & [components/SettingsLayout.tsx](file:///home/faiz-jazuli/shapeup-crm/components/SettingsLayout.tsx): halaman pengaturan bergaya Wave Apps dengan pemilih negara, badge sifat pajak, toggle default/inklusif, serta accordion opsional *Pengaturan Akuntansi*.
   - [components/InvoiceTaxControls.tsx](file:///home/faiz-jazuli/shapeup-crm/components/InvoiceTaxControls.tsx): komponen *reusable* di `/orders/invoices/new` dan `/orders/invoices/[id]/edit` dengan chip pajak, toggle bahasa manusiawi (*Belum termasuk pajak (+pajak)* vs *Sudah termasuk pajak (inklusif)*), serta *inline quick-create* `+ Buat Pajak Baru`.
   - Form `/orders/invoices/new` menjaga stabilitas input melalui `taxInitializedForBizRef` (hanya menerapkan pajak default sekali per `business_id` agar refresh profil tidak menimpa pilihan pajak pengguna).
   - Halaman detail & cetak [/orders/invoices/[id]](file:///home/faiz-jazuli/shapeup-crm/app/orders/invoices/%5Bid%5D/page.tsx) merender rincian DPP (bila inklusif), baris PPN/PB1, serta potongan PPh 23 menggunakan `extractOrderTaxSummary()`.
4. **API Invoice, Legacy Fallback, & Jurnal `orderLedger.ts`:**
   - [app/api/orders/invoices/route.ts](file:///home/faiz-jazuli/shapeup-crm/app/api/orders/invoices/route.ts) & [app/api/orders/invoices/[id]/route.ts](file:///home/faiz-jazuli/shapeup-crm/app/api/orders/invoices/%5Bid%5D/route.ts): kalkulasi pajak ulang di server (`calculateInvoiceTaxes()`), deteksi `financialsChanged` mencakup signature `tax_mode`/`tax_lines`/`tax_total`, safe JSON parsing di `PUT`, serta retry otomatis tanpa kolom `tax_total` bila skema DB target belum dimigrasi.
   - [lib/orderLedger.ts](file:///home/faiz-jazuli/shapeup-crm/lib/orderLedger.ts): memposting baris Kredit `201200` dan Debit `105100` (atau `account_id` kustom setelah divalidasi terhadap tabel `accounts` milik `businessId` guna mencegah error FK bila akun COA kustom dihapus), mengekstrak `salesTaxTotal` dari `401000` saat *inclusive*, dan mengunci keseimbangan Debit = Kredit via `validateBalancedJournalLines()`.

---

## 7. Implementasi Tahap 3 — Modul Ringkasan & Setoran Pajak (`tax_payments`)

1. **Tabel `public.tax_payments` & Unified View `v_all_payments`:**
   - **Migrasi:** [20261204162000_create_tax_payments_and_unified_view.sql](file:///home/faiz-jazuli/shapeup-crm/supabase/migrations/20261204162000_create_tax_payments_and_unified_view.sql).
   - Tabel *append-only* (`status`: `'active' | 'voided'`, `settlement_mode`: `'cash_payment' | 'accrual_only'`, `tax_category`: `'sales_tax' | 'income_tax'`, `payment_date` bertipe `date`) dengan RLS multi-tenant union standar dan `GRANT` eksplisit.
   - `public.v_all_payments` (`WITH (security_invoker = true)`) menyertakan **Branch 5 (`Tax`)** untuk setoran kas aktif (`amount > 0`) dengan tipe 19 kolom identik Branches 1–4.
2. **Backend API Penyetoran & Void (`/api/accounting/taxes` & `/api/accounting/taxes/[id]/void`):**
   - `GET /api/accounting/taxes`: mengagregasi saldo real-time dari `get_ledger_balances` (*Hutang Pajak `201200`* tanpa mencampur `202000`, *Pajak Dibayar di Muka `105100` + legacy `104000`*, *Pendapatan Usaha Periode*, *Laba Sebelum Pajak / `period_ebt`*, serta *Beban PPh `506000`* tercatat). Menangani tabel belum dimigrasi dengan `migration_pending: true`.
   - `POST /api/accounting/taxes`: menjalankan *zero-orphan pre-check* sebelum memposting jurnal, men-generate nomor dokumen `TAX-YYYYMM-XXX`, mendukung kompensasi/netting kredit pajak (`105100` / legacy `104000`), mode *Bayar Langsung* atau *Akrual*, `skipExistingCheck = true` di `postJournalTransaction()`, dan rollback jurnal otomatis jika insert `tax_payments` gagal.
   - `POST /api/accounting/taxes/[id]/void`: pembatalan *append-only* berdasarkan prinsip *Same-Date Reversal* (PSAK 225) pada `origTx.date`.
3. **Antarmuka Pajak & Skema PPh Fleksibel (`/accounting/taxes`):**
   - [app/accounting/taxes/page.tsx](file:///home/faiz-jazuli/shapeup-crm/app/accounting/taxes/page.tsx), menu `Pajak & Setoran` di [app/layout.tsx](file:///home/faiz-jazuli/shapeup-crm/app/layout.tsx), serta filter & badge `Tax` di [app/accounting/payments/page.tsx](file:///home/faiz-jazuli/shapeup-crm/app/accounting/payments/page.tsx).
   - Kartu ke-3 mendukung 5 pilihan **Skema PPh Usaha** per unit bisnis (tersimpan di `localStorage` ber-namespace `su_tax_regime_${businessId}`): **`none` (Nonaktif / Bebas PPh 0%)**, **`umkm_final` (0,5% Omzet)**, **`corporate_31e` (11% EBT)**, **`corporate_22` (22% EBT)**, dan **`custom_ebt` (Kustom % EBT)**.
   - Modal menggunakan *One-Time Transition Guard* (`prevIsOpenRef`), *body scroll lock*, preview dampak laporan keuangan, dan memanggil `invalidateAccountingReportCache()` setelah mutasi.
   - Saat netting/kompensasi pajak diaktifkan, UI otomatis meneruskan `offset_account_id` milik akun Pajak Dibayar di Muka yang memiliki saldo positif (`104000` legacy atau `105100` baru) sehingga saldo `105100` tidak pernah menjadi minus di Neraca.

---

## 8. Implementasi Tahap 4A — Pajak Pembelian & Tagihan Vendor (`/purchases` & `/expenses`)

1. **Migrasi Database & Perbaikan Arus Kas ([20261207090000_purchase_and_expense_tax_support.sql](file:///home/faiz-jazuli/shapeup-crm/supabase/migrations/20261207090000_purchase_and_expense_tax_support.sql)):**
   - Menambahkan kolom opsional *backward-compatible* ke `public.purchases` (`tax_mode`, `tax_creditable`, `tax_total`, `tax_lines`) dan `public.expenses` (`subtotal`, `tax_mode`, `tax_creditable`, `tax_total`, `tax_lines`) dengan default aman (`exclusive`, `true`, `0`, `'[]'::jsonb`).
   - Memperbarui Semi-Modular ACID RPC (`create_purchase_transaction_v1`, `update_purchase_transaction_v1`, `create_expense_transaction_v1`, `update_expense_transaction_v1`) beserta paritas insert log `expense_payments` saat edit `unpaid` $\rightarrow$ `paid`/`partial`.
   - Memperbaiki `get_cash_flow_summary`: `ops_suppliers_q` memakai `LEFT JOIN LATERAL (... LIMIT 1)` (mencegah duplikasi baris saat pembelian memiliki multi-debit `102000` + `105100`), dan `inv_outflows_q` menyertakan pembayaran aset tetap CAPEX dari `expense_payments`.
2. **Pure Engine & Modular Purchase/Expense Ledger:**
   - [lib/taxEngine.ts](file:///home/faiz-jazuli/shapeup-crm/lib/taxEngine.ts): `calculatePurchaseTaxes()` & `extractPurchaseTaxSummary()` dengan pembulatan IDR nol-desimal dan pemisah `costBaseTotal` (dasar HPP/beban) vs `creditableInputVatTotal` (`105100`) vs `withholdingTaxTotal` (`201200`) vs `grandTotal` (net payable ke pemasok).
   - **Modul Baru [lib/purchaseLedger.ts](file:///home/faiz-jazuli/shapeup-crm/lib/purchaseLedger.ts):** `preparePurchaseLedgerData()` mengonsolidasikan `POST`/`PUT` [app/api/purchases/route.ts](file:///home/faiz-jazuli/shapeup-crm/app/api/purchases/route.ts) — menjamin **WAC HPP & `102000` Persediaan bebas PPN Masukan saat `tax_creditable = true` (PKP)** dan **mengkapitalisasi PPN ke HPP/beban saat `tax_creditable = false` (Non-PKP)**, dengan alokasi selisih 1 rupiah agar `SUM(stock_moves net_cost) === Debit 102000`.
   - [lib/expenseLedger.ts](file:///home/faiz-jazuli/shapeup-crm/lib/expenseLedger.ts): `ensureExpenseAccounts()` kini otomatis menyediakan `105100` (`current_assets`) & `201200` (`current_liabilities`); `prepareExpenseLedgerData()` mendukung compound journal PPN Masukan & PPh Potong Vendor sambil menjaga 0 query ekstra untuk transaksi tanpa pajak (UMKM/Non-PKP).
3. **Hardening Lintas Modul (Jurnal, Neraca, Sync, & Laporan):**
   - [app/accounting/transactions/page.tsx](file:///home/faiz-jazuli/shapeup-crm/app/accounting/transactions/page.tsx): Perbaikan jurnal manual cepat untuk `pph23`/`pph42` pada pengeluaran (`Cr 201200` + pengurangan Kas) dan konsistensi pembulatan inklusif IDR.
   - [app/accounting/balance-sheet/page.tsx](file:///home/faiz-jazuli/shapeup-crm/app/accounting/balance-sheet/page.tsx): Perluasan fallback `sub_type IS NULL` agar kode `104*`/`105*` selalu diklasifikasikan sebagai **Aset Lancar**.
   - [lib/expenseSync.ts](file:///home/faiz-jazuli/shapeup-crm/lib/expenseSync.ts): Pengecualian eksplisit `104*` dan `105*` dalam deteksi kredit kas pada `syncExpenseStatus()`.
   - [app/reports/product-performance/page.tsx](file:///home/faiz-jazuli/shapeup-crm/app/reports/product-performance/page.tsx): Fallback histori HPP pembelian mengecualikan PPN kredit via `extractPurchaseTaxSummary()` + fallback kueri kompatibel kolom lama.
4. **Komponen & UI Progressive Disclosure:**
   - [components/PurchaseTaxControls.tsx](file:///home/faiz-jazuli/shapeup-crm/components/PurchaseTaxControls.tsx) terpasang di [app/purchases/page.tsx](file:///home/faiz-jazuli/shapeup-crm/app/purchases/page.tsx), [app/expenses/new/page.tsx](file:///home/faiz-jazuli/shapeup-crm/app/expenses/new/page.tsx), [app/expenses/edit/[id]/page.tsx](file:///home/faiz-jazuli/shapeup-crm/app/expenses/edit/%5Bid%5D/page.tsx), serta detail modal di [PurchaseDetailModal.tsx](file:///home/faiz-jazuli/shapeup-crm/app/purchases/components/PurchaseDetailModal.tsx) & [ExpenseDetailModal.tsx](file:///home/faiz-jazuli/shapeup-crm/app/expenses/components/ExpenseDetailModal.tsx). Transaksi UMKM tanpa PPN bekerja dengan 0 klik tambahan.

---

## 8B. Implementasi Tahap 4B — Pengaturan Pajak Dual-Akun (Penjualan & Pembelian) & UI UMKM-Friendly

1. **Migrasi Database ([20261212100000_business_taxes_dual_accounts_and_scope.sql](file:///home/faiz-jazuli/shapeup-crm/supabase/migrations/20261212100000_business_taxes_dual_accounts_and_scope.sql)):**
   - Menambahkan `is_pkp` (`boolean NOT NULL DEFAULT false` — Non-PKP default untuk UMKM) dan `default_tax_inclusive` (`boolean NOT NULL DEFAULT false`) pada `public.businesses`.
   - Menambahkan `sales_account_id`, `purchase_account_id`, `applies_to` (`'sales' | 'purchase' | 'both'`), `dpp_ratio` (`numeric(10,6) DEFAULT 1`, mendukung DPP Nilai Lain `11/12` untuk PPN 12% maupun rasio kustom), dan `description` pada `public.business_taxes` beserta *idempotent backfill* dari `account_id` / COA standar (`201200` & `105100`).
2. **Engine, API & Ledger Routing:**
   - [lib/taxEngine.ts](file:///home/faiz-jazuli/shapeup-crm/lib/taxEngine.ts) & [lib/taxServerHelper.ts](file:///home/faiz-jazuli/shapeup-crm/lib/taxServerHelper.ts): `calculateInvoiceTaxes()` memakai `sales_account_id || account_id`; `calculatePurchaseTaxes()` mendukung agregasi per-baris (`items`) maupun agregat (`baseAmount`), meneruskan `purchase_account_id`, menyamakan `0.916667` ke pecahan eksak `11/12` via `normalizeDppRatio()`, mengelompokkan total dasar pengenaan per jenis pajak sebelum pembulatan agar identik 100% dengan Faktur Pajak DJP/Coretax, serta mendistribusikan diskon faktur pro-rata dengan **Largest Remainder (Hamilton) `BigInt`** hanya pada baris `rawLine > 0` agar baris kosong/bonus `Rp 0` tidak pernah merusak `grandTotal`. Tersedia pula `resolvePurchaseItemNetUnitPrice()` sebagai SSOT harga satuan bersih setelah diskon per baris (`items_json[].discount`) untuk retur dan penerimaan parsial.
   - [lib/purchaseLedger.ts](file:///home/faiz-jazuli/shapeup-crm/lib/purchaseLedger.ts) & [lib/expenseLedger.ts](file:///home/faiz-jazuli/shapeup-crm/lib/expenseLedger.ts): Posting jurnal pembelian dan pengeluaran memakai `purchase_account_id` per pajak via `filterValidBusinessAccountIds()` dan pengecekan `debit === credit`; `purchaseLedger.ts` otomatis membaca `businesses.is_pkp` saat `tax_creditable` tidak dikirim eksplisit.
   - [components/InvoiceTaxControls.tsx](file:///home/faiz-jazuli/shapeup-crm/components/InvoiceTaxControls.tsx) & [components/PurchaseTaxControls.tsx](file:///home/faiz-jazuli/shapeup-crm/components/PurchaseTaxControls.tsx) otomatis menyaring tarif pajak sesuai `applies_to` (kecuali pajak yang sudah terpasang pada transaksi historis).
3. **UI Pengaturan Pajak Gaya Pembelian & Form Pembelian Bersih:**
   - [app/settings/taxes/page.tsx](file:///home/faiz-jazuli/shapeup-crm/app/settings/taxes/page.tsx): Kartu Status Pajak Usaha (**Non-PKP Default** vs **PKP**) + opsi default harga inklusif, **0ms L1/L2 Cache** (`su_taxes_settings_v1_${businessId}`) & *Optimistic UI*, layout gaya `/purchases`, Template Cepat UMKM 1-Klik (`PPN 12% DPP 11/12`, `PPN 11%`, `PB1 10%`, `PPh 23 2%`, `PPh 4(2) 10%`), pemilihan DPP custom (`Normal 100%`, `DPP 11/12`, `Custom %`), **Simulasi Hitungan Langsung**, serta panel akun Penjualan & Pembelian yang menyesuaikan status `is_pkp` (saat Non-PKP menampilkan `Gabung ke HPP / Biaya`).
   - **Form Pembelian Bersih & Ramah UMKM ([PurchaseForm.tsx](file:///home/faiz-jazuli/shapeup-crm/app/purchases/components/PurchaseForm.tsx) & [ProductSelectCombobox.tsx](file:///home/faiz-jazuli/shapeup-crm/components/ProductSelectCombobox.tsx)):** Kolom **Diskon (Rp)** & **Pajak** per baris produk (auto-tutup, keyboard `↑/↓/Enter/Esc`, tombol `✕` cepat), baris **DPP** + rincian per pajak di Ringkasan Tagihan tanpa panel pengaturan pajak, kartu baris *Jurnal-style* untuk HP/tablet (`< lg`), nama produk *auto-expanding*, dan input angka berformat ribuan sesuai `businesses.country_code` / `businesses.timezone`.

4. **Penyelarasan Modul Invoice (Tahap 4B + Zero-Latency Zoho/Xero):**
   - `calculateInvoiceTaxes()` ([lib/taxEngine.ts](file:///home/faiz-jazuli/shapeup-crm/lib/taxEngine.ts)) mengagregasi dasar pengenaan per jenis pajak sebelum pembulatan (`exclusiveSalesBuckets` & `withholdingBuckets`), identik 100% dengan `calculatePurchaseTaxes()` & Faktur Pajak DJP/Coretax (`dpp_ratio` `11/12`).
   - `GET /api/orders/invoices?only_accounts=true` & `GET /api/orders/invoices/[id]` mengembalikan `default_tax_inclusive` & `is_pkp` serta mendukung `?slim=1` untuk muat cepat halaman Edit.
   - Form Invoice terpadu ([InvoiceForm.tsx](file:///home/faiz-jazuli/shapeup-crm/app/orders/invoices/components/InvoiceForm.tsx)) + [invoiceCache.ts](file:///home/faiz-jazuli/shapeup-crm/app/orders/invoices/lib/invoiceCache.ts) menghadirkan **0ms Cache Hydration + SWR**, pajak per-baris (`tax_ids`), `FormattedNumberInput`, baris **DPP (11/12)** di form & detail/cetak (`/orders/invoices/[id]`), serta combobox [CustomerSelectCombobox.tsx](file:///home/faiz-jazuli/shapeup-crm/components/CustomerSelectCombobox.tsx) berstandar Zoho/Xero (`useComboboxNavigation` + `createPortal`).
   - Halaman daftar [app/orders/invoices/page.tsx](file:///home/faiz-jazuli/shapeup-crm/app/orders/invoices/page.tsx) memakai **Master-Detail Split View** gaya Zoho Books dengan `ProgressDot` & kolom **Kanal** (seragam dengan `/purchases`), [InvoiceDetailPane.tsx](file:///home/faiz-jazuli/shapeup-crm/app/orders/invoices/components/InvoiceDetailPane.tsx) (`sticky top-[68px] z-20`, `FullScreenModal`, `?selected=<id>` setelah edit, L1 cache `0ms` untuk detail & pembayaran), **corner ribbon** status, dropdown `Status: ... ▾`, `PDF / Print ▾` cetak langsung via *hidden iframe* (A4 & Label 100×150mm), **modal konfirmasi kontekstual** dengan pilihan `restore_bucket` (`quarantine` vs `main`) saat batal faktur `shipped`/`completed`, modal reusable [DocumentLedgerHistoryModal.tsx](file:///home/faiz-jazuli/shapeup-crm/components/accounting/DocumentLedgerHistoryModal.tsx) (`v_stock_moves_ledger` + `historyMemCache` 0ms), serta fallback penuh untuk data faktur historis (`items_json` kosong, `payment_status` null, atau `tax_total` tanpa `tax_lines`).

---

## 9. Roadmap Tahap 4 (Lanjutan) — Ekosistem & Integrasi

> [!IMPORTANT]
> **Pengingat Wajib untuk Sesi Berikutnya (Sisa Tahap 4 — Belum Diimplementasikan):**
> Tahap 1–3 dan Tahap 4A (Pembelian & Pengeluaran/Vendor Bills) sudah selesai. Saat melanjutkan ke sisa Tahap 4, ingatkan pengguna cakupan berikut:
> 1. **Integrasi WooCommerce & Accurate Online:** Ekstraksi pajak WooCommerce (`woo.total_tax`, `woo.tax_lines`, `woo.prices_include_tax`) di [app/api/webhook/woo/process-queue/route.ts](file:///home/faiz-jazuli/shapeup-crm/app/api/webhook/woo/process-queue/route.ts) dan Accurate Online (`tax1Amount..tax4Amount`, `inclusiveTax`) di [lib/integrations/accurate/syncService.ts](file:///home/faiz-jazuli/shapeup-crm/lib/integrations/accurate/syncService.ts) dengan pengaman *opt-in* agar data historis tidak terganggu.
> 2. **Kasir POS & Struk Thermal:** Integrasi tarif pajak bisnis (`PB1 10%`, *Service Charge*) ke checkout POS dan cetak struk thermal.
> 3. **Retur & RMA (`process_rma_transition_v1`):** Penyesuaian proporsi PPN pada Nota Kredit / RMA atas invoice berpajak.

