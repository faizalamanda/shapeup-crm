# Global Inventory Costing & Valuation Engine (`AVERAGE` / `FIFO` / `LIFO`)

## 1. Arsitektur 2-Lapis
1. **PostgreSQL ACID Engine (`20261231100000_global_inventory_costing_engine.sql`):**
   - Tabel: `inventory_cost_layers` (dengan kolom pre-provisioned `lot_number` & `expiry_date`, partial composite index `WHERE qty_remaining > 0`, dan partial unique index `(business_id, stock_move_id)`), `inventory_cost_consumptions` (append-only + `is_shortage`/`shortage_settled_qty`), dan `inventory_valuation_audit_log`.
   - Fungsi inti (`SECURITY DEFINER`, `SET search_path = public`, Multi-Tenant guard):
     - `fn_costing_sync_cached_cost`: menjaga `products.cost_price` / `product_variants.cost_price` sama dengan rata-rata tertimbang sisa layer aktif (sehingga POS catalog & `get_inventory_summary_metrics` tetap 0ms & cocok dengan GL `102000`).
     - `fn_costing_record_in`: menangani WAC (`AVERAGE` dengan `p_qty_already_applied`), pembuatan layer (`FIFO`/`LIFO`), pelunasan stok minus (*shortage*) + kalkulasi `shortage_variance`, dan `last_purchase_cost`.
     - `fn_costing_record_out`: menangani konsumsi layer (`FIFO` ASC / `LIFO` DESC `FOR UPDATE`), prioritas `p_preferred_source_id` (untuk Void/Retur PO), idempotensi `net_consumed = consumed - restored_sales_return` (aman untuk order *cancel → re-activate*), serta pencatatan *shortage* operasional tanpa memblokir kasir.
     - `fn_costing_record_in_batch` & `fn_costing_record_out_batch`: 1-roundtrip batch dengan pengurutan kanonis `(product_id, COALESCE(variant_id, zero_uuid))` anti-deadlock.
     - `fn_costing_get_product_valuation` & `fn_costing_audit_reconcile`: API drill-down & audit integritas GL.
2. **TypeScript Facade (`lib/costing/`):**
   - `types.ts`: `ValuationMethod`, `VALUATION_METHOD_OPTIONS`, `normalizeValuationMethodInput()`, `safeValuationMethod()`.
   - `costingService.ts`: RAM cache 60 detik untuk `getBusinessDefaultValuationMethod()`, `recordCostingIn/Out`, `recordCostingInBatch/OutBatch`, `getProductValuationDetail()`, seluruhnya toleran error unmigrated DB (`42703`, `PGRST204`, `PGRST202`, `42883`).

## 2. Integrasi Lintas Modul
- **Pengaturan & Produk:** `/settings/inventory` (RBAC Owner/Admin, LIFO di *Opsi Lanjutan Non-PSAK*), `ProductModal.tsx` (hydrasi otoritatif via `/api/products/[id]/valuation` + layer `opening`), `app/products/import/page.tsx` + `app/api/products/bulk/route.ts` (kolom opsional `Metode HPP` + batch layer + cleanup saat bulk delete).
- **Pembelian (`20261231110000`):** `create_purchase_transaction_v1`, `receive_purchase_goods_v1`, `void_purchase_v1`, & `lib/purchaseLedger.ts` (agregasi per `(product_id, variant_id)`, auto-jurnal `shortage_variance` ke `501000`/`102000`).
- **Penjualan Semua Kanal:** `lib/orderLedger.ts`, `lib/inventoryHelper.ts`, `lib/hppHelper.ts` (POS, Invoice, Manual, Bulk, WooCommerce, Accurate Online, bahan baku resep `variable`, *split-stage invoice*, dan 0ms `AVERAGE` fast-path).
- **Transaksi Sekunder (`20261231120000`):** `create_purchase_return_v1`, `void_purchase_return_v1`, `process_pos_return_v1`, `process_quarantine_batch_v1`, `process_rma_transition_v1`, `merge_product_to_alias_v1`, `app/api/stock-opname/route.ts`, `app/api/inventory/returns/route.ts`, serta jalur fallback JS RMA & POS Return.
- **Laporan Valuasi (`plugins/inventory-reports/components/ValuationTab.tsx`):** Mode `Buku Besar Aktif` (100% sesuai Neraca `102000`) + `Simulasi Perbandingan` + `FullScreenModal` *Rincian Layer Aktif* on-demand + Export Excel via `downloadWorkbook()`.

## 3. Urutan Migrasi Produksi
1. Pastikan `20261214154500_product_aliases_and_merge_rpc.sql` sudah ter-apply.
2. Apply `20261231100000_global_inventory_costing_engine.sql`
3. Apply `20261231110000_costing_engine_phase2_purchases.sql`
4. Apply `20261231120000_costing_engine_phase3_returns_and_merge.sql`

## 4. Roadmap Pengembangan Masa Depan
- **Opsi 2 (Cut-Off Revaluation Switch):** Tambah 1 RPC `fn_costing_cutoff_switch()` untuk mengubah metode produk aktif di tanggal tutup buku + jurnal selisih revaluasi ke `inventory_valuation_audit_log`.
- **Opsi 3 (Batch/Lot Barcode & FEFO):** Kolom `lot_number` & `expiry_date` sudah siap di `inventory_cost_layers`; cukup tambah pengurutan `expiry_date ASC` di `fn_costing_record_out`.
