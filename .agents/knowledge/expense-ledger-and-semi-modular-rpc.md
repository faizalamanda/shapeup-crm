# Expense Ledger & Semi-Modular ACID RPC

## Latar Belakang Masalah
Sebelumnya, pembuatan dan pembaruan pengeluaran di `app/api/expenses/route.ts` dan `app/api/expenses/bulk/route.ts` mengalami duplikasi logika serta latensi tinggi saat update (`PUT`):
1. **Sequential DB Roundtrips (8–9x pada `PUT`):** `getAuthUser` → `profiles` → `expenses` → `expense_payments` count → `ensureExpenseAccounts` (tanpa syarat) → `transactions.update` → `journal_lines.delete` → `journal_lines.insert` → `expenses.update`.
2. **Risiko Non-ACID pada `PUT`:** `journal_lines.delete()` dan `journal_lines.insert()` berjalan pada transaksi HTTP terpisah; kegagalan pada `insert` meninggalkan jurnal terhapus.
3. **Frontend Waterfall & Cache Miss (`app/expenses/edit/[id]/page.tsx`):** Melakukan `supabase.auth.getUser()` → `profiles` sebelum mengambil data pengeluaran, tidak memperbarui `localStorage` (`cache_expenses_${businessId}`), dan memanggil `router.refresh()` setelah submit.

## Standar Arsitektur Terkini

### 1. Single Source of Truth di `lib/expenseLedger.ts` & `lib/purchaseLedger.ts`
Seluruh endpoint pengeluaran (`POST /api/expenses`, `PUT /api/expenses`, `POST /api/expenses/bulk`) wajib menggunakan modul `lib/expenseLedger.ts`, dan seluruh endpoint pembelian (`POST /api/purchases`, `PUT /api/purchases`) wajib menggunakan `lib/purchaseLedger.ts`:
- `ensureExpenseAccounts()`: menyediakan akun standar termasuk `105100` (`current_assets`) dan `201200` (`current_liabilities`).
- `prepareExpenseLedgerData(input, businessId, supabase, preloadedHutangAccountId?)`:
  - Sanitasi UUID (`isUuid()`).
  - Validasi nominal, status (`paid` | `unpaid` | `partial`), dan `amount_paid`.
  - Mendukung pajak opsional (`tax_ids`, `tax_mode`, `tax_creditable`) melalui `calculatePurchaseTaxes()` (PPN Masukan `Dr 105100` PKP atau dikapitalisasi ke biaya untuk Non-PKP, serta PPh Potong Vendor `Cr 201200` yang mengurangi net tagihan `expenses.amount`) dan memvalidasi keseimbangan jurnal (`validateBalancedJournalLines()`). Ketika `tax_ids` kosong, 0 query tambahan ke `business_taxes`.
  - Format tanggal transaksi via `formatTransactionDate(date)`.
  - Resolusi akun Hutang Usaha (`201000`) via `ensureExpenseAccounts()` **hanya jika** `numOutstanding > 0` atau `status === 'unpaid'`.
  - Penyusunan array `journal_lines` (Debit kategori + opsional Debit `105100`, Credit opsional `201200`, Credit akun bayar jika `amount_paid > 0`, Credit `201000` jika `outstanding_amount > 0`).
- `preparePurchaseLedgerData(input, businessId, supabase)` (`lib/purchaseLedger.ts`):
  - Mengisolasi basis WAC HPP (`102000` Persediaan & `stock_moves.net_cost`) dari PPN Masukan yang dapat dikreditkan (`105100`), sementara mengkapitalisasi PPN ke HPP/Biaya untuk Non-PKP (`tax_creditable = false`), dengan alokasi pembulatan 1 rupiah sehingga subledger stok sama persis dengan Buku Besar `102000`.
- `createExpenseWithLedger(businessId, input, supabaseAdmin)` → memanggil RPC `create_expense_transaction_v1`.
- `updateExpenseWithLedger(businessId, expenseId, input, supabaseAdmin)` → memanggil RPC `update_expense_transaction_v1`.

### 2. PostgreSQL Semi-Modular ACID RPC (`20261117103500` & `20261207090000`)
- **`create_expense_transaction_v1(payload jsonb)`**, **`update_expense_transaction_v1(payload jsonb)`**, **`create_purchase_transaction_v1(payload jsonb)`**, & **`update_purchase_transaction_v1(payload jsonb)`**:
  - `SECURITY DEFINER` + `SET search_path = public` + Tenant Ownership/Staff Guard (`AGENTS.md` §14).
  - Menyimpan kolom pajak opsional (`subtotal`, `tax_mode`, `tax_creditable`, `tax_total`, `tax_lines`) dengan `COALESCE` fallback agar pemanggil lama tetap kompatibel 100%.
  - `update_expense_transaction_v1` mengunci baris `expenses` dengan `FOR UPDATE`, menolak status `paid` (`EXPENSE_ALREADY_PAID`) atau yang sudah memiliki cicilan di `expense_payments` (`EXPENSE_HAS_PAYMENTS`), memperbarui `transactions` & `expenses`, membangun ulang `journal_lines`, serta menyisipkan baris `expense_payments` awal jika berubah dari `unpaid` menjadi `paid`/`partial`.
  - `get_cash_flow_summary` menggunakan `LEFT JOIN LATERAL (... LIMIT 1)` pada `ops_suppliers_q` agar pembelian berpajak multi-debit tidak terhitung ganda, serta menggabungkan `expense_payments` CAPEX di `inv_outflows_q`.

### 3. API Route & Frontend Standards
- `app/api/expenses/route.ts` dan `app/api/expenses/bulk/route.ts` wajib menggunakan `getApiContext({ req, requestedBusinessId })`, `try...catch` saat `req.json()`, dan `isUuid()` untuk parameter ID.
- `app/expenses/edit/[id]/page.tsx` wajib menggunakan `useUserContext()`, `useAccounts()`, `useSuppliers()` (SWR 0ms), mengambil `/api/expenses?id=...` langsung saat mount, serta melakukan update optimistik pada `localStorage` (`cache_expenses_${activeBizId}`) pasca-`PUT` tanpa `router.refresh()`.


### 4. Purchase Lifecycle 3-Dimensi, Persediaan Dalam Perjalanan (`102200` + `in_transit`), & GL Single Source of Truth (`20261211100000`, `20261211100500`, `20261211133000`)
- **3 Status Independen di `public.purchases`:**
  - `document_status`: `'draft' | 'ordered' | 'void'` (`draft` = 0 jurnal/stok; `ordered` = jurnal `Dr 102200 Persediaan Dalam Perjalanan / Cr 201000 Hutang Usaha` + `stock_moves(bucket='in_transit')`).
  - `receipt_status`: `'none' | 'partial' | 'full'` (dihitung sistem dari `purchase_items.qty_received` vs `quantity`; saat terima barang mereklasifikasi `Dr 102000 / Cr 102200` dan memindahkan `stock_moves` *append-only* `in_transit` → `main`).
  - `payment_status`: `'unpaid' | 'partial' | 'paid'` (dihitung sistem dari `amount_paid` vs `grand_total`).
  - Data lama otomatis dimigrasi ke `ordered` + `full` beserta baris `purchase_items`.
- **Single Source of Truth (`v_purchase_ledger_balances`):** View PostgreSQL (`security_invoker = true`) yang menghitung `gl_payable_balance` (`201000` credit − debit) langsung dari `journal_lines`, dipakai seragam oleh `/api/purchases`, kartu `Total Hutang`, dan `AP Aging` di `/api/accounting/reports`.
- **RPC ACID Tambahan:**
  - `save_purchase_draft_v1(payload jsonb)` — simpan/edit `draft` atau `ordered` tanpa jurnal/stok.
  - `receive_purchase_goods_v1(payload jsonb)` — penerimaan barang sebagian/penuh via `purchase_receipts` & `purchase_receipt_items`, disertai `preparePurchaseReceiptLedgerData()` di `lib/purchaseLedger.ts`, update WAC, dan `stock_moves` (`bucket = 'main'`).
  - `pay_purchase_v1(payload jsonb)` — pembayaran ACID di `POST /api/purchases/[id]/pay` (menggantikan rollback manual `transactions.delete()`).
  - `void_purchase_v1(p_business_id, p_purchase_id, p_reason)` — hapus fisik hanya untuk `draft`; untuk `ordered` wajib posting jurnal pembalik + `stock_moves` kompensasi negatif (append-only).
- **Filter Lintas Modul:** Laporan AP Aging (`app/api/accounting/reports/route.ts`), ringkasan kontak pemasok (`app/api/contacts/[id]/route.ts`), dan laporan produk (`app/reports/product-performance/page.tsx`) wajib memfilter `document_status = 'ordered'` / mengecualikan `draft` dan `void`.

### 5. Referensi Kode COA Default Database (`seed_default_coa_for_business` & `lib/coa.ts`)
- **Asset:** `101000` Kas POS, `101100` Bank Utama, `101200` Bank/QRIS POS, `101300` Kas Kecil, `102000` Persediaan Barang Dagangan, `102100` Persediaan Karantina & Retur (RMA), `102200` Persediaan Dalam Perjalanan (Pembelian `ordered`), `103000` Piutang Usaha, `105000` Beban Dibayar di Muka, `105100` Pajak Dibayar di Muka (PPN Masukan / PPh 23), `120000` Peralatan & Inventaris, `129000` Akumulasi Penyusutan.
- **Liability:** `201000` Hutang Usaha, `201100` Hutang Gaji & Upah, `201200` Hutang Pajak (PPN/PPh), `202000` Pendapatan Diterima di Muka, `210000` Hutang Bank / Pinjaman.
- **Equity:** `301000` Modal Pemilik, `302000` Prive, `303000` Laba Ditahan.
- **Revenue:** `401000` Penjualan POS, `401100` Potongan & Retur Penjualan, `402000` Pendapatan Ongkir, `403000` Pendapatan Lain-lain.
- **Expense:** `501000` HPP, `502000` Penyesuaian Persediaan, `502100` Beban Kerusakan Retur, `503000`–`503900` Beban Operasional, `504000` Bunga & Admin Bank, `505000` Penyusutan, `506000` Beban PPh.
- **Aturan Isolasi Pajak Saat Terima Barang:** `preparePurchaseReceiptLedgerData()` wajib membaca saldo debit aktual `102200` dari `journal_lines` pesanan (bukan dari `grand_total`) agar `105100` PKP tidak masuk ke `102000`/WAC. Seluruh RPC `SECURITY DEFINER` wajib memakai `SET search_path = public`.
- **Optimasi Performa & Cache SWR (`app/purchases/lib/purchaseCache.ts`):**
  - L1 RAM + L2 `sessionStorage` untuk daftar, 4 kartu KPI (`includeSummary=1` dalam 1 request paralel), dan lookup form (`suppliers`, `accounts`, `taxes`).
  - `upsertPurchaseInCache()` bersifat *view-aware* (memindah/menghapus baris dari cache `draft`/`unpaid` saat status berubah) dan mensinkronkan `sessionStorage` agar navigasi kembali dari form ke daftar selalu **0ms** tanpa reload/spinner.
- **Audit-Safe Immutability & Fallback Data Lama:**
  - `PUT /api/purchases` mengecek `oldPurchase.document_status !== 'draft'` (sehingga data lama otomatis terlindungi): dokumen `ordered`/terposting hanya memperbarui metadata non-finansial (`due_date`, `payment_terms`, `supplier_reference`, `notes`, `attachment_url`), sedangkan koreksi barang/harga wajib lewat Void + Duplikat.
