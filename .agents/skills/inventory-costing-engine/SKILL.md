---
name: inventory-costing-engine
description: Standar Global Inventory Costing & Valuation Engine (AVERAGE / FIFO / LIFO) di ShapeUp CRM. Wajib dibaca sebelum memodifikasi perhitungan HPP, mutasi stok, pembelian, penjualan, retur, RMA, opname, impor massal, atau laporan valuasi.
---
# Global Inventory Costing & Valuation Engine — ShapeUp CRM

## 1. Aturan Mutlak (Single Module Standard)
1. **Satu Mesin Tunggal:** Semua mutasi stok & HPP **WAJIB** melalui lapisan PostgreSQL (`fn_costing_record_in`, `fn_costing_record_out`, `fn_costing_record_in_batch`, `fn_costing_record_out_batch`) atau TypeScript Facade [`lib/costing/`](../../../lib/costing/index.ts).
2. **Dilarang Menulis Rumus HPP/WAC Manual:** Jangan pernah menghitung ulang `cost_price` atau meng-update `products.cost_price` / `product_variants.cost_price` secara inline di API Route atau RPC baru.
3. **Default Tetap `AVERAGE`:** `businesses.default_valuation_method` dan `products.valuation_method` default `'AVERAGE'` agar 0% regresi bagi bisnis eksisting.
4. **Hard-Lock Setelah Mutasi Pertama:** Trigger `trg_products_lock_valuation_method` melarang perubahan `products.valuation_method` setelah ada `stock_moves` non-cancelled. Produk non-fisik & `hpp_type = 'variable'` dipaksa `'AVERAGE'` (bahan baku fisiknya tetap bebas memilih `FIFO`/`LIFO`).
5. **Isolasi `bucket = 'main'`:** Layer biaya hanya berlaku untuk gudang utama (`bucket = 'main'`, 1:1 dengan akun Neraca `102000`). Mutasi ke `quarantine` (`102100`) tidak membentuk layer sampai QC menerima barang ke `main`.
6. **0ms `AVERAGE` Fast-Path:** Pada jalur penjualan (`lib/inventoryHelper.ts`, `lib/orderLedger.ts`) dan stock opname (`app/api/stock-opname/route.ts`), lewati panggilan RPC layer bila seluruh item memakai `AVERAGE`.

## 2. Daftar Migrasi & Modul Terhubung
- **Fase 1 (Fondasi):** `supabase/migrations/20261231100000_global_inventory_costing_engine.sql` (`inventory_cost_layers`, `inventory_cost_consumptions`, `inventory_valuation_audit_log`, 2 trigger, 6 fungsi `fn_costing_*`, dan `bulk_delete_products` cleanup).
- **Fase 2 (Pembelian & Penjualan Inti):** `supabase/migrations/20261231110000_costing_engine_phase2_purchases.sql` (`create_purchase_transaction_v1`, `receive_purchase_goods_v1`, `void_purchase_v1`) + `lib/purchaseLedger.ts`, `lib/inventoryHelper.ts`, `lib/hppHelper.ts`, `lib/orderLedger.ts`.
- **Fase 3 (Transaksi Sekunder & Laporan):** `supabase/migrations/20261231120000_costing_engine_phase3_returns_and_merge.sql` (`create_purchase_return_v1`, `void_purchase_return_v1`, `process_pos_return_v1`, `process_quarantine_batch_v1`, `process_rma_transition_v1`, `merge_product_to_alias_v1`) + `app/api/stock-opname/route.ts`, `app/api/inventory/returns/route.ts`, `lib/rma/rmaService.ts`, `lib/pos/returns/returnsService.ts`, `plugins/inventory-reports/components/ValuationTab.tsx`.

## 3. Referensi Lengkap
Baca [knowledge inventory-costing-engine](../../knowledge/inventory-costing-engine.md) untuk kontrak fungsi, penanganan stok minus (*shortage variance*), urutan migrasi produksi, dan roadmap Opsi 2 (Cut-Off) & Opsi 3 (Batch/FEFO).
