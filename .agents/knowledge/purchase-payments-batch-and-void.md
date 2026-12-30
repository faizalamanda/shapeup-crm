# Purchase Payments Batch, Partial Void, Return Guards & Non-Modal HCI UX

## 1. Ringkasan Arsitektur & Penempatan Modul
Menu **Pembayaran Pembelian** (`/purchases/payments`) ditempatkan di bawah grup **Produk** (`app/layout.tsx`) tepat di bawah **Pembelian** (`/purchases`).

### Pemisahan Domain & RBAC (Zero Privilege Leak)
- **Khusus `purchase_payments`:** Menu ini **tidak** mencampur pengeluaran operasional (`expense_payments`). Staf pembelian (`manage_purchases`) tetap terisolasi dari `/expenses` dan `/accounting/*`.
- **View Terpadu Lintas Modul:** Seluruh subledger pembayaran (`order_payments`, `purchase_payments`, `expense_payments`, `salary_payments`, `tax_payments`) tetap terpisah secara fisik dan digabung secara virtual oleh `public.v_all_payments` (`WITH (security_invoker = true)`) untuk layar `/accounting/payments`.
- **Pembatasan Void (`lib/permissions.ts`):**
  - Lihat & Catat Pembayaran: `canAccessPath('/purchases/payments', ...)` → Owner/Admin, `manage_purchases`, `manage_bills`, `view_financials_no_salary`.
  - Aksi **Void Pembayaran**: `canVoidPurchasePayment(...)` → khusus **Owner / Admin / `manage_bills` / `view_financials_no_salary`** (diverifikasi di frontend dan server-side di `POST /api/purchases/payments/[id]/void`).

---

## 2. Desain Data: Header Batch + 1-1 Ledger per Faktur (Zero Data Backfill)
Migrasi: `supabase/migrations/20261230100000_purchase_payment_batches_and_void_rpc.sql`

```text
purchase_payment_batches (1 Transfer / Payment ID: PAY-YYYYMM-XXXX)
 ├── purchase_payments (PO-001, Rp 5 jt) ──► transactions (tx_1) [Dr 201000 / Cr Bank]
 ├── purchase_payments (PO-002, Rp 6 jt) ──► transactions (tx_2) [Dr 201000 / Cr Bank]
 └── purchase_payments (PO-003, Rp 2 jt) ──► transactions (tx_3) [Dr 201000 / Cr Bank]
```

**Mengapa Ledger Wajib 1-1 per Faktur (Tidak Boleh Berbagi 1 `transaction_id`):**
1. **`v_purchase_ledger_balances` Parity:** View ini mengagregasi debit akun `201000` per `purchase_id` dari seluruh `transaction_id` yang terhubung ke `purchase_payments`. Berbagi `transaction_id` antar-faktur akan menyebabkan *over-deduction* pada saldo hutang parsial.
2. **Keamanan `void_purchase_v1`:** Saat 1 dokumen PO di-void, `void_purchase_v1` membalik `transaction_id` milik PO tersebut saja. Dengan ledger 1-1, faktur lain dalam batch yang sama tidak ikut terbalik.
3. **Partial Void Bersih:** Membatalkan 1 alokasi faktur (`PO-002`) hanya membalik `tx_2` dan mengubah status header batch menjadi `partial_void` tanpa menyentuh `PO-001` & `PO-003`.
4. **Zero Historical Data Backfill:** Kolom baru di `purchase_payments` (`batch_id`, `payment_number`, `reference_number`) semuanya nullable. Data historis (`batch_id IS NULL`) dan pembayaran satuan dari `RecordPaymentModal` otomatis ditampilkan sebagai `record_type: 'single'` tanpa update baris lama.

---

## 3. ACID RPCs, Concurrency & Interaksi Retur/Refund
Seluruh RPC memakai `SECURITY DEFINER SET search_path = public` + Tenant Guard + **Canonical Lock Ordering** (`supplier_credits` → `purchase_payment_batches` → `purchases ORDER BY id ASC` → `purchase_payments ORDER BY id ASC`) agar deadlock secara matematis mustahil terjadi:

1. **`pay_purchases_batch_v1(payload jsonb)`:**
   - Idempoten melalui unique partial index `uq_purchase_payment_batches_idempotency` pada `(business_id, idempotency_key)` (anti double-submit di jaringan seluler/Lie-Fi).
   - Validasi sisa efektif `grand_total - returned_payable_amount` (anti *overpayment* pasca-retur `reduce_payable`).
   - Mendukung pembayaran Kas/Bank maupun penebusan saldo Kredit Pemasok (`105200`, `is_supplier_credit = true`) secara atomik dengan `supplier_credit_ledger` (`entry_type = 'redeemed'`).
2. **`void_purchase_payment_v1(payload jsonb)`:**
   - Mendukung `payment_id` (void 1 faktur → batch `partial_void`/`void`) maupun `batch_id` (void semua alokasi aktif → batch `void`).
   - **Guard Retur Refund/Kredit Aktif:** Menolak void bila faktur terkait memiliki `purchase_returns` berstatus `posted` dengan `cash_refund_amount + supplier_credit_amount > 0` yang mengakibatkan `new_amount_paid < settled_returns`.
   - **Auto-Restore Kredit Pemasok:** Bila pembayaran berasal dari `is_supplier_credit = true`, saldo `supplier_credits.balance` otomatis dikembalikan dan dicatat di `supplier_credit_ledger` (`entry_type = 'reversed'`).
3. **Koreksi Lintas Modul (Anti-Regresi):**
   - `v_all_payments` Branch 2 menambahkan `WHERE COALESCE(pp.status, 'posted') = 'posted' AND COALESCE(pp.is_supplier_credit, false) = false`.
   - `get_cash_flow_summary` (`ops_suppliers_q`) menambahkan `AND COALESCE(pp.is_supplier_credit, false) = false` (tetap mempertahankan transaksi void agar $\Delta \text{Kas Neraca} \equiv \text{Arus Kas Bersih}$ sesuai PSAK 2 lintas periode).
   - `void_purchase_v1` ikut mengembalikan `supplier_credits` dan menyinkronkan status `purchase_payment_batches` (`partial_void`/`void`).
   - `lib/expenseSync.ts` (`syncPurchaseStatus`) diubah menjadi append-only (menghapus hard `DELETE` pada `purchase_payments`) serta memperhitungkan `write_off_amount` & `returned_payable_amount`.

---

## 4. Performa 0ms, Optimistic Upsert & Non-Modal HCI UX
- **API Fast-Path (`sin1`):** `app/api/purchases/payments/route.ts` & `[id]/void/route.ts` memakai `preferredRegion = 'sin1'`, explicit `business_id`, `v_purchase_ledger_balances` untuk KPI *Total Hutang* & *Jatuh Tempo* (MODE 2), serta `accountMapById` in-memory lookup (menghindari potensi PostgREST `PGRST201` karena `purchase_payments` memiliki 2 FK ke `accounts`).
- **Fast-Path `mode=unpaid_by_vendor` (Zero Heavy View Scan):** Pada `GET /api/purchases/payments?mode=unpaid_by_vendor`, sisa tagihan dihitung langsung dari `grand_total - amount_paid - returned_payable_amount` (100% selaras dengan validasi `pay_purchases_batch_v1`) **tanpa** men-scan `v_purchase_ledger_balances`, memfilter `contacts` langsung per `.eq('legacy_supplier_id', validSupplierId)` saat 1 vendor dipilih, serta menerima parameter opsional `today=YYYY-MM-DD` untuk melewati query tabel `businesses`.
- **TypeScript PostgREST Nested Relation Guard:** Tanpa generated DB types, `@supabase/supabase-js` menginferensi relasi bersarang (`suppliers:supplier_id (...)`, `purchases:purchase_id (...)`) sebagai array `[]` sehingga akses `row.suppliers?.name` gagal saat `next build`. Wajib ketik eksplisit `const rows: any[] = res.data || []` saat deklarasi variabel hasil query relasi bersarang.
- **0ms Cache & Cross-Module Sync (`app/purchases/payments/lib/paymentCache.ts`):**
  - Namespace `su_purchase_payments_v1_*` (otomatis dibersihkan `clearUserScopedLocalStorage()` saat logout/ganti akun).
  - `upsertPaymentBatchInCache()` melakukan view-aware optimistic upsert pada daftar pembayaran **dan** langsung memperbarui `purchaseCache.ts` (`/purchases`), serta mendengar kedua `BroadcastChannel` (`su_purchase_payments_sync_v1` & `su_purchases_sync_v1`).
- **Zoho-Aligned UX, Corner Ribbon & Modal Void:**
  - **Form `/purchases/payments/new`:** Halaman penuh (tanpa modal), Vendor-First (`SupplierSelectCombobox`), **0ms Pre-warming** saat mount (`getCachedUnpaidVendors` + 1x background prefetch `unpaid_by_vendor` ke `unpaidByVendorRef`, `AbortController` + `supplierIdRef`/`businessIdRef` anti-race, dan `hasUserEditedAllocRef` + `onChangeCapture` anti-clobber), *Auto-Alokasi FIFO (Jatuh Tempo Terdekat)*, *Progressive Disclosure* untuk Write-off, dan **Inline Bukti Pembayaran** pasca-simpan (*Visibility of System Status* — siap cetak / salin WA / *Catat Lagi* dengan re-prefetch otomatis).
  - **Konfirmasi Void (`PaymentDetailPane.tsx`):** **Modal Dialog** terpusat via `createPortal` (`z-[1100]` agar tampil di atas `FullScreenModal` `z-[1000]` pada mobile/tablet), dilengkapi `useModalBackHandler` (LIFO), `prevVoidOpenRef` (*one-time transition guard*), Escape key, dan proteksi anti double-submit.
  - **Daftar & Detail (`/purchases/payments` & `/purchases`):** Header halaman menggunakan *Segmented KPI Bar*, header detail memakai *2-Row Zoho Header* (Title Row + Segmented Action Toolbar), dan *Paper Document Sheet* pada keduanya memakai **Zoho Corner Ribbon** untuk status dokumen (selaras dengan `InvoiceDetailPane`). Desktop **Split View** (`sticky top-[68px] z-20`), Mobile/Tablet **1 lapis `FullScreenModal`**.
