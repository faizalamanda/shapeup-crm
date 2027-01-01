# B2B Product Alias & Merge-to-Alias Architecture

Dokumen ini mendokumentasikan arsitektur **Pemetaan Produk Multi-Vendor (`product_aliases`)** dan fitur **Merge Produk Lama ke Alias (`merge_product_to_alias_v1`)** di ShapeUp CRM.

---

## 1. Prinsip Arsitektur (Anti-Bocor & Single Internal Truth)

1. **Single Internal Source of Truth (`public.products`):**
   - Stok (`stock_moves`), HPP/WAC (`cost_price`), POS, Invoice, dan Stock Opname **hanya** mengenal produk internal (`Produk A`).
   - Nama/SKU milik vendor (`A1`, `A2`) disimpan di tabel terpisah `public.product_aliases` (dengan `supplier_id` opsional `NULLABLE` dan `variant_id` opsional `NULLABLE`) — tidak pernah masuk sebagai produk jual di POS/Invoice.
2. **Soft-Archive Produk Hasil Merge (`products.archived_at`):**
   - Produk lama yang digabung (`A1`) ditandai `archived_at = now()` (bukan `DELETE` jika sudah memiliki riwayat transaksi agar audit nota lama tetap utuh).
   - Semua query katalog aktif (`fetchAllBusinessProducts` di `lib/chunkedQueryHelper.ts`, `lib/posCatalogStore.ts`, `/api/products/search`, `/api/inventory/reports`, `app/stock-opname/page.tsx`) memfilter `.is('archived_at', null)`.
   - `selectFallback` di `fetchAllBusinessProducts` sengaja tidak memaksa `.is('archived_at', null)` dan `GET /api/products/aliases` menangani `42P01`/`PGRST205` sebagai `[]` agar tetap aman sebelum migrasi dijalankan.
3. **Dual-Display di Pembelian (`PurchaseForm.tsx` & `ProductSelectCombobox.tsx`):**
   - `lib/productAliasHelper.ts` (`buildPurchaseComboboxItems()`) menggabungkan produk internal + alias (prioritas `supplier_id` aktif + alias umum `supplier_id IS NULL`).
   - Saat user memilih `A1`, `purchase_items.description` (`item.name`) tetap tampil **`A1`** untuk vendor/PO, sedangkan `purchase_items.product_id` mengarah ke **`Produk A`** sehingga penerimaan barang dan WAC langsung masuk ke `Produk A`.

---

## 2. Daftar File Implementasi Gelombang 1 (14–15 Des 2026)

- **Migrasi & ACID RPC:** [20261214154500_product_aliases_and_merge_rpc.sql](file:///home/faiz-jazuli/shapeup-crm/supabase/migrations/20261214154500_product_aliases_and_merge_rpc.sql)
  - `public.products.archived_at` + partial index `idx_products_biz_active`.
  - `public.product_aliases` + `uq_product_aliases_unique` + RLS union Owner/Staff.
  - `public.merge_product_to_alias_v1(payload jsonb)`: deterministic locking, *guardrails* (tolak produk asal bervarian, stok minus, atau stok karantina), transfer `stock_moves` *append-only* (`type = 'transfer'`, `source_type = 'product_merge'`), hitung ulang WAC proporsional, pengalihan PO terbuka (`document_status IN ('draft', 'ordered') AND receipt_status <> 'full'`), re-point alias lama tanpa `23505`, dan soft-archive produk asal.
- **Helper & Cache (`0ms`):** [lib/productAliasHelper.ts](file:///home/faiz-jazuli/shapeup-crm/lib/productAliasHelper.ts)
- **API Routes:**
  - [app/api/products/aliases/route.ts](file:///home/faiz-jazuli/shapeup-crm/app/api/products/aliases/route.ts) (`GET` chunked via `fetchAllSupabaseRows`, `POST` idempotent upsert, `DELETE`)
  - [app/api/products/merge-alias/route.ts](file:///home/faiz-jazuli/shapeup-crm/app/api/products/merge-alias/route.ts)
- **UI Produk & Pembelian:**
  - [components/ProductAliasSection.tsx](file:///home/faiz-jazuli/shapeup-crm/components/ProductAliasSection.tsx) & [components/MergeProductAliasModal.tsx](file:///home/faiz-jazuli/shapeup-crm/components/MergeProductAliasModal.tsx) (0ms cache hydration + `useModalBackHandler` + `prevIsOpenRef`)
  - [components/ProductModal.tsx](file:///home/faiz-jazuli/shapeup-crm/components/ProductModal.tsx) (Tab **Alias Pembelian**)
  - [components/ProductSelectCombobox.tsx](file:///home/faiz-jazuli/shapeup-crm/components/ProductSelectCombobox.tsx) & [app/purchases/components/PurchaseForm.tsx](file:///home/faiz-jazuli/shapeup-crm/app/purchases/components/PurchaseForm.tsx)

---

## 3. Pengingat Wajib Sesi Berikutnya (Roadmap Gelombang 2 — Fitur Produk & B2B)

> [!IMPORTANT]
> **WAJIB DIINGATKAN SAAT USER MEMBAHAS FITUR PRODUK / PEMBELIAN B2B:**
> 1. **Pastikan Migrasi Gelombang 1 Sudah Diterapkan:** Verifikasi `20261214154500_product_aliases_and_merge_rpc.sql` sudah dijalankan di Supabase.
> 2. **Checklist Gelombang 2 (Lanjutan Fitur Produk B2B):**
>    - **Konversi Satuan Beli (`conversion_factor` & `vendor_uom`):** Aktifkan pengali konversi otomatis di `PurchaseForm.tsx` dan `receive_purchase_goods_v1` (misal pesan `1 Dus` di PO $\to$ stok internal bertambah `12 Pcs` & WAC dihitung per unit internal).
>    - **Auto-Learn Harga Beli Vendor (`last_unit_price`):** Update otomatis `product_aliases.last_unit_price` setiap kali PO/Pembelian disimpan (`save_purchase_draft_v1` / `create_purchase_transaction_v1`).
>    - **Merge Produk Bervarian (`product_variants`):** Dukung pemetaan varian-ke-varian di `MergeProductAliasModal.tsx` dan `merge_product_to_alias_v1` jika ada produk lama bervarian yang perlu digabung.
>    - **Alias Sisi Pelanggan B2B *(Opsional)*:** `product_customer_bindings` jika pelanggan korporat membutuhkan nama/kode barang versi mereka di Invoice.



---

## Sinkronisasi Global Inventory Costing Engine (Aturan #21)
- Diperbarui di `supabase/migrations/20261231120000_costing_engine_phase3_returns_and_merge.sql`: `merge_product_to_alias_v1` kini merutekan perpindahan stok sumber → target melalui `fn_costing_record_out(..., 'merge')` dan `fn_costing_record_in(..., 'merge', p_qty_already_applied => true)` (mendukung penuh `AVERAGE`, `FIFO`, dan `LIFO`). Lihat `.agents/knowledge/inventory-costing-engine.md`.
