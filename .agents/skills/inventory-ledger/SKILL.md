---
name: inventory-ledger-architecture
description: Arsitektur Ledger Inventori Kelas Dunia menggunakan PostgreSQL View dan Window Functions untuk menghitung running balance. Gunakan skill ini ketika bekerja dengan kalkulasi riwayat stok dan tabel stock_moves.
---

# Inventory Ledger Architecture (World-Class Standard)

This skill documents the standard architecture for querying and displaying inventory stock movements and running balances (system_stock) in ShapeUp CRM.

## Core Principle
- **DO NOT** calculate running balances (`system_stock`) in JavaScript/TypeScript using manual array iterations (neither forward nor backward).
- **DO NOT** store `system_stock` natively in the `stock_moves` table itself, as it causes massive cascade update issues when backdated transactions are inserted.
- **DO USE** PostgreSQL's native Engine capabilities (Window Functions) via the Database View: `v_stock_moves_ledger`.

## The `v_stock_moves_ledger` View
This view acts exactly like the `stock_moves` table, but it includes on-the-fly calculated running balance columns calculated natively by PostgreSQL Window Functions:
```sql
-- 1. Saldo Berjalan Gudang Utama (On-Hand Siap Jual di Rak)
SUM(
  CASE
    WHEN sm.status = 'done' AND sm.bucket = 'main' THEN
      CASE
        WHEN sm.type IN ('receipt', 'refund') THEN sm.qty
        WHEN sm.type = 'delivery' THEN -sm.qty
        WHEN sm.type = 'adjustment' AND (sm.origin_location_id IS NULL OR (sm.destination_location_id IS NOT NULL AND sm.origin_location_id IS NULL)) THEN sm.qty
        WHEN sm.type = 'adjustment' THEN -sm.qty
        WHEN sm.type = 'transfer' AND sm.destination_location_id IS NOT NULL THEN sm.qty
        WHEN sm.type = 'transfer' THEN -sm.qty
        ELSE 0
      END
    ELSE 0
  END
) OVER (PARTITION BY sm.product_id, COALESCE(sm.variant_id, '00000000-0000-0000-0000-000000000000'::uuid) ORDER BY sm.created_at ASC, sm.id ASC ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) as system_stock,

-- 2. Saldo Berjalan Karantina Retur
SUM(
  CASE
    WHEN sm.bucket = 'quarantine' AND sm.status != 'cancelled' THEN
      CASE
        WHEN sm.type = 'receipt' THEN sm.qty
        WHEN sm.type IN ('delivery', 'transfer', 'adjustment') THEN -sm.qty
        ELSE 0
      END
    ELSE 0
  END
) OVER (PARTITION BY sm.product_id, COALESCE(sm.variant_id, '00000000-0000-0000-0000-000000000000'::uuid) ORDER BY sm.created_at ASC, sm.id ASC ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) as quarantine_stock,

-- 3. Saldo Berjalan Dalam Pengiriman (In-Transit)
SUM(
  CASE
    WHEN sm.bucket = 'in_transit' AND sm.status != 'cancelled' THEN
      CASE
        WHEN sm.type = 'delivery' THEN sm.qty
        WHEN sm.type IN ('receipt', 'transfer') THEN -sm.qty
        ELSE 0
      END
    ELSE 0
  END
) OVER (PARTITION BY sm.product_id, COALESCE(sm.variant_id, '00000000-0000-0000-0000-000000000000'::uuid) ORDER BY sm.created_at ASC, sm.id ASC ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW) as in_transit_stock
```
This guarantees that:
1. Only confirmed movements in the main warehouse (`status = 'done' AND bucket = 'main'`) alter the active physical on-hand running balance (`system_stock`), while `quarantine` and `in_transit` moves are strictly isolated into their respective bucket running balances without corrupting active inventory.
2. For products with multiple variations (e.g. Size S, M, L), stock running balances are strictly isolated per-SKU via `variant_id`, while simple products without variants fall back gracefully to the parent composite partition without any schema divergence.

## Usage in API / Frontend
When fetching stock moves for a product:
1. Always query `v_stock_moves_ledger` instead of `stock_moves`.
2. Apply pagination directly via Supabase `.range(offset, offset + limit - 1)`.
3. Apply sorting via `.order('created_at', { ascending: false })` to show the latest moves at the top.
4. Directly return the result. No logic is needed in the Node.js/Edge layer.

## Best Practices
- Never use `Promise.all` to fetch prior rows and calculate backward/forward logic in JS.
- Rely on the DB View. It is C-level optimized and instantaneous.
- Ensure the API always retrieves `system_stock` from the view and maps it to the frontend `StockMove` interface.

## Academic & Theoretical Justification
This architecture is heavily backed by Database Theory and Computer Science principles:
1. **Third Normal Form (3NF)**: Storing a derived running balance physical column violates 3NF (Denormalization) and causes Update Anomalies. This view approach strictly adheres to 3NF.
2. **Event Sourcing & CQRS**: `stock_moves` acts as the Append-Only Event Store (Write Model). The view `v_stock_moves_ledger` acts as the Read Model, projecting past events into a current state without physical mutation.
3. **High Concurrency & Race Conditions**: In high-velocity environments (e.g. Flash Sales), storing running balances requires locking (Row Locks), severely limiting write throughput. This Append-Only approach guarantees maximum concurrency without deadlocks.
4. **Bitemporal Modeling**: Transactions have a Transaction Time (insertion) and Valid Time (effective date). Using `ORDER BY created_at` in the Window Function seamlessly handles backdated entries without requiring cascading row updates.

## Ledger Insertion Rules (Important)
When writing stock moves to `public.stock_moves` (usually via `recordStockMovements` in `lib/stockLedger.ts`), you **MUST** follow these critical rules:

1. **Adjustments (Shrinkage vs Excess)**:
   - For a **Positive Adjustment** (adding stock, e.g., Excess/Lebih): Set `originLocationId` to `null` and `destinationLocationId` to `null`.
   - For a **Negative Adjustment** (removing stock, e.g., Shrinkage/Susut): You **MUST** set `originLocationId` to a dummy UUID (e.g., `'00000000-0000-0000-0000-000000000000'`). Without this, the view will incorrectly calculate it as a positive addition!

2. **Precise Timestamps (`created_at`)**:
   - The view relies heavily on `created_at` for chronological sorting.
   - If the user provides a `date` (e.g. `'2026-09-30'`), passing it directly will resolve to Midnight UTC (e.g., `07:00 WIB`), messing up the timeline.
   - **Rule**: If the date is *today*, use the exact current time (`new Date().toISOString()`). If the date is *backdated* and lacks a time component, append the end-of-day time (e.g. `T16:59:59.000Z` for `23:59:59 WIB`) to ensure it encompasses all transactions of that day.

3. **Batch Operations (Anti N+1)**:
   - Always batch `recordStockMovements` in a single array. Never loop and insert sequentially.

4. **Single Source of Truth for Physical Stock (NO MANUAL UPDATES)**:
   - **CRITICAL**: Do **NOT** manually update `products.stock_quantity` via `supabase.from('products').update(...)` in the API route before or after inserting into `stock_moves`.
   - The PostgreSQL database is configured with an automated trigger (`trg_sync_product_stock_from_moves`) that fires `AFTER INSERT OR UPDATE OR DELETE ON public.stock_moves`.
   - Updating it manually in JS will cause "Ghost Updates" where the physical stock changes, but if the `stock_moves` insert fails silently, the Move History ledger will remain empty while the physical stock is altered, destroying data integrity. Let the DB Engine handle the sync atomically.

5. **Strict Error Handling (No Silent Failures)**:
   - Never call `recordStockMovements()` without explicitly checking its return value (`{ error }`).
   - If `error` is present, the API **MUST throw or return a 500 status** to halt the transaction and inform the client. Swallowing the error (e.g., just returning `200 OK`) causes phantom states where the client thinks the process succeeded but the ledger is missing data.
   - Idempotency Gotcha: If an opname or document is "Updated" (resubmitted with the same `reference` / `opname_number`), `recordStockMovements` is designed to be idempotent and will return `inserted: 0`. This is expected behavior, but silent DB failure errors must still be caught.

## Ledger UI & Calculation Rules

1. **Opname Diff Calculation (The "Absolute Truth")**:
   - **DO NOT** calculate Opname selisih (`diff`) based on `recorded_quantity` sent from the frontend or from caching tables (like `products.stock_quantity`).
   - **MUST**: Always fetch the latest `system_stock` from `v_stock_moves_ledger` at the time the API executes. Calculate `diff = actual_quantity - true_system_stock`. This guarantees the final balance lands perfectly on `actual_quantity`.

2. **Move History UI Rendering**:
   - The `qty` column in `stock_moves` is always stored as an absolute (positive) number.
   - When rendering `Move History` in the UI, use this logic to prepend `+` or `-` and apply colors:
     ```tsx
     // Positive (Emerald): receipt OR (adjustment AND !origin_location_id)
     // Negative (Rose): delivery OR (adjustment AND origin_location_id)
     {m.type === 'receipt' ? `+${m.qty}` : m.type === 'delivery' ? `-${m.qty}` : m.type === 'adjustment' ? (m.origin_location_id ? `-${m.qty}` : `+${m.qty}`) : m.qty}
     ```

## Idempotency Key & Timestamp Rules for `lib/stockLedger.ts`

### 1. Composite Idempotency Key
- In `lib/stockLedger.ts`, `existingKeySet` MUST include both:
  - `${product_id}_${source_type}_${source_id}_${type}`
  - `${product_id}_${reference}_${type}`
- **NEVER** key solely by `${product_id}_${type}`. Doing so will block all subsequent transactions of the same type for that product.

### 2. Order & Shipping Timestamp Selection Hierarchy
When generating stock movements for orders (e.g. `type: 'delivery'`), determine the exact movement timestamp (`created_at`) using the following order of precedence:
1. `raw.date_shipped_gmt` / `raw.date_shipped` *(Shipping Date — Top Priority)*
2. `raw.date_paid_gmt` / `raw.date_paid` *(Payment Date)*
3. `raw.date_completed_gmt` / `raw.date_completed` *(Completion Date)*
4. `order.order_date_utc` / `order.order_date` *(Order Date)*
5. `new Date().toISOString()` *(Fallback)*

### 3. Pagination & Limit Safety (1,000 Row Boundary)
- Supabase queries default to a limit of 1,000 rows.
- When performing bulk operations (such as rebuilding stock move ledgers or auditing transactions across all businesses), always paginate with `.range(from, to)` in chunks (e.g., 500 or 1,000 rows per loop) to ensure no products or orders are missed.

## Transaction Document UI Standard (Ledger Tabs)
When displaying the details of any transaction document that affects inventory (e.g., Stock Opname, Sales Orders, Purchase Orders) in the frontend, you **MUST** follow this Tabbed UI architectural pattern to provide a transparent audit trail.

### 1. Mobile/PWA Native Modal
- The detail view **MUST** be wrapped in `<FullScreenModal>` from `@/components/ui/FullScreenModal` with `desktopSize="xl"` or `lg`. This ensures full PWA compliance, Safe-Area handling, and native Back-button routing.
- Do NOT use custom portals, `body.style.overflow` locks, or raw `div` overlays.

### 2. Tab Structure & Lazy Loading (Access Speed)
To prevent network bottlenecks on initial modal open, the data for the ledgers **MUST** be fetched lazily ("On-Demand") only when the user clicks the respective tab.
- **Tab 1: Physical / General Details**
  - **Data Source**: Pre-loaded with the document or fetched immediately.
  - **Purpose**: Displays the raw data of the transaction (e.g., recorded vs actual physical count for Opname, or line items purchased for PO).
- **Tab 2: Jurnal Stok (Stock Moves / Kartu Stok)**
  - **Data Source**: Lazy-loaded from `v_stock_moves_ledger` using `source_type` and `source_id`. Execute as a direct Supabase client query from the browser to bypass API cold-starts.
  - **Purpose**: Allows the user to verify exactly what stock adjustments were made by this specific document.
  - **UI**: Show Time, Product Name, Action Type, Qty Mutasi (with + / - signs and colors), and Saldo Sistem (Running Balance).
- **Tab 3: Jurnal Keuangan (Financial Journal)**
  - **Data Source**: Lazy-loaded from `transactions` and `journal_lines` based on the document's transaction ID.
  - **Purpose**: To verify the financial accounting impact (Debit/Credit to Inventory and Expense accounts).

### 3. TypeScript Type-Safety for Lazy-Loaded Ledgers
When writing `useEffect` hooks to lazy-load these ledgers, you must accommodate TypeScript's strict null checking if your document object (e.g., `purchase`) is possibly `null`. 
**DO NOT** directly access `document.id` inside the `async` closure, as TypeScript cannot guarantee the object remains non-null during the async execution context.

**WRONG (Will fail build):**
```tsx
useEffect(() => {
  if (purchase?.id) {
    async function fetchLedger() {
      // Type error: 'purchase' is possibly 'null'
      const { data } = await supabase.from('...').eq('source_id', purchase.id) 
    }
  }
}, [purchase?.id])
```

**CORRECT (Extract to const first):**
```tsx
useEffect(() => {
  const purchaseId = purchase?.id;
  if (purchaseId) {
    async function fetchLedger() {
      // TS is happy because purchaseId is extracted synchronously
      const { data } = await supabase.from('...').eq('source_id', purchaseId)
    }
  }
}, [purchase?.id])
```

---

## Multi-Bucket Inventory & "Tinggal Geser" Return Pattern

### 1. Dedicated Wadah / Bucket Column in Move History
Move history tables and modals (`ProductDetailModal.tsx`) include a dedicated **Wadah** column to explicitly convey where stock currently resides:
* 🏢 **Gudang Utama** (`bucket = 'main'`): confirmed movements (`status = 'done'`), affecting active physical on-hand stock.
* 📦 **Karantina Retur** (`bucket = 'quarantine'`): order returns safely isolated in quarantine (`status = 'done'`, `source_type = 'order'`).
* 🚚 **Dalam Pengiriman** (`bucket = 'in_transit'`): goods in-transit between warehouses or with couriers (`status = 'in_transit'`).

### 2. Pure Append-Only Event Sourcing & Multi-Bucket Running Balances
To maintain 100% historical accuracy and strict Event Sourcing compliance:
1. **Zero In-Place Updates (Zero UPDATE)**: The original quarantine row (e.g. `Order #5726` created on 08/10) is **NEVER modified**. Its status, timestamp, and bucket remain immutable audit records forever.
2. **Accepting Goods into Active Stock ("Terima & Jual")**:
   - Staff executes "Terima": The system inserts **two immutable offsetting events** at the current timestamp (`new Date().toISOString()`):
     - **Offsetting Quarantine Release**: `bucket = 'quarantine'`, `type = 'transfer'`, `qty = X`, `status = 'done'`, linking back to `source_id = original_move_id`. This reduces `quarantine_stock` balance back to 0 at the acceptance date.
     - **Warehouse Arrival**: `bucket = 'main'`, `type = 'receipt'`, `qty = X`, `status = 'done'`, `source_type = 'order_return_receive'`. This increments `system_stock` (on-hand) on the shelf at the real arrival date.
3. **Goods Lost or Damaged ("Hilang / Rusak")**:
   - Staff executes "Hilang": The system inserts **one immutable offsetting scrap event** at the current timestamp:
     - **Offsetting Quarantine Scrap**: `bucket = 'quarantine'`, `type = 'adjustment'`, `qty = X`, `status = 'done'`, linking back to `source_id = original_move_id`. This zeroes out `quarantine_stock` without touching `bucket = 'main'`, and posts the inventory shrinkage financial journal.

### 3. Database-Driven View for Returns (`v_quarantine_returns`) & Bulk 1-Click QC RPC (`process_quarantine_batch_v1`)
Status resolution for returns is 100% computed inside the PostgreSQL database engine via the Variant-Aware View `v_quarantine_returns` (`WITH (security_invoker = true)`, defined in `20261127093000_create_omnichannel_rma_engine.sql`):
- **Variant & Cost Fidelity**: Preserves `r.variant_id`, `pv.name AS variant_name`, `COALESCE(NULLIF(pv.sku, ''), p.sku) AS product_sku`, and historical `COALESCE(NULLIF(r.unit_cost, 0), pv.cost_price, p.cost_price, 0) AS cost_price`.
- **Unified Sources**: Includes quarantine receipts from order cancellations (`source_type = 'order'`), POS returns (`'pos_return'`), and Omnichannel RMA (`'rma_receipt'`, `'order_return'`).
- **3 Resolution Actions via 1-Roundtrip ACID RPC `process_quarantine_batch_v1` (`/api/inventory/returns`):**
  1. **`terima` (Terima ke Gudang Utama)**: Inserts offsetting `-qty` (`order_return_release`) in `quarantine` and `+qty` (`order_return_receive`) in `main` (preserving `variant_id`). For moves booked into `102100 Persediaan Karantina & Retur` (`rma_receipt`, `pos_return`, `order_return`), posts `Dr 102000 / Cr 102100`. For legacy `source_type = 'order'` (which already debited `102000` in `orderLedger.ts`), posts 0 duplicate journal.
  2. **`hilang` (Hilang / Rusak / Scrap)**: Inserts offsetting `-qty` (`order_return_loss` with dummy `origin_location_id`) in `quarantine` and posts `Dr 502100 Beban Kerusakan & Penyusutan Retur / Cr 102100 (or 102000 for legacy 'order')`.
  3. **`rtv` (Klaim Cacat Pabrik ke Supplier / Return-to-Vendor)**: Inserts offsetting `-qty` (`order_return_rtv`, `type = 'delivery'`) in `quarantine` and posts `Dr 201000 Hutang Usaha / Cr 102100 (or 102000 for legacy 'order')`.
- **Never Filter or Discard Resolved Returns in Application Memory**: All returns remain permanently in the Single Unified List with explicit status badges (`Menunggu Verifikasi`, `Diterima di Gudang`, `Hilang / Rusak`, `Diklaim ke Supplier (RTV)`).
- **Zero App Logic Principle**: Node.js and React act purely as pass-through renderers consuming `status`, `status_label`, `is_actionable`, and `resolved_at`.

### 4. Move History Scope: Physical Warehouse Default (`bucket = 'main'`)
In world-class ERPs (Odoo, SAP, Oracle NetSuite):
- When inspecting a product's physical stock card, the ledger view defaults to the **Physical Warehouse (Gudang Utama, `bucket = 'main'`)**.
- This hides technical internal quarantine release rows (`Order #xxxx (Keluar Karantina)`) and presents exactly **1 clean arrival row** (`Order #xxxx (Terima Gudang)` +1 pcs -> Saldo On-Hand).
- A Wadah selector (`🏢 Gudang Utama` / `📦 Karantina` / `Semua`) allows staff to inspect quarantine movements on demand without cluttering the primary warehouse inventory ledger.

---

## 5. Bulk Product Deletion & Multi-Tenant Ledger Isolation

When deleting products in bulk (either by selection or a total business catalog purge):

1. **Foreign Key Protection (`stock_moves_product_id_fkey`):**
   - Products with historical moves in `public.stock_moves` are protected from accidental deletion.
   - By default, deletion attempts on products with active stock movements **MUST BE BLOCKED** (`forceStockCleanup = false`).
2. **Force Cleanup Protocol (`forceStockCleanup = true`):**
   - When an authorized administrator or owner explicitly opts in to purge stock ledger data:
     - Dependent entries in `public.inventory_stock_summary` and `public.stock_moves` are deleted FIRST for the target product IDs within the active `business_id`.
     - The product deletion then executes cleanly.
3. **Multi-Tenant Containment (Zero-Tolerance Cross-Tenant Leaks):**
   - Every deletion query in SQL and RPC MUST be strictly bounded by `business_id = p_business_id`.
   - The system NEVER touches the `public.businesses` table or other tenants' inventory records.
4. **Local Experience & Optimistic UI Execution:**
   - Products are removed from client-side state and `sessionStorage` optimistically (0ms perceived latency).
   - If blocked products are reported by the backend or a network failure occurs, a compensating rollback automatically restores the affected products to the local view with informative feedback.

---

## 6. Massive Bulk Product & Stock Import Architecture (Zero-Timeout, Multi-Variant & Event Sourcing Ledger)

When importing or updating large catalogs (> 4,000 items) via Excel / CSV:

1. **SKU-First Deduplication (Variant Integrity):**
   - If SKU is provided in the row, deduplication **MUST ONLY** compare by SKU (`sku = item.sku`).
   - Falling back to name matching when SKU is present will collapse variants (e.g. sizes/colors like "Kaos Polos - M" and "Kaos Polos - L") into a single row.
   - Fallback to matching by product name (`name = item.name`) is strictly reserved for rows where SKU is completely absent.

2. **Default Tracked Physical Stock:**
   - Physical products are strictly defaulted to `stock_type = 'tracked'` (Lacak Stok).
   - Any non-zero stock count in an imported row must never be zeroed out by UI fallback states.

3. **Event Sourcing for Both New & Updated Products (`stock_moves` Integration):**
   - **New Products:** Record an initial stock movement with `reference: 'STOK-AWAL-IMPORT'`, `type: 'adjustment'`, `status: 'done'`, `bucket: 'main'`, and `origin_location_id: null`.
   - **Updated Products (`duplicateAction = 'update'`):**
     - Compare `targetStock` against `currentStock`.
     - If `diff > 0` (Excess): Insert adjustment move with `qty: diff`, `origin_location_id: null`.
     - If `diff < 0` (Deficit): Insert adjustment move with `qty: Math.abs(diff)`, `origin_location_id: '00000000-0000-0000-0000-000000000000'`.
     - This guarantees that PostgreSQL's automated trigger `trg_sync_product_stock_from_moves` recalculates the physical stock seamlessly without reverting to stale ledger quantities.

4. **Bypassing the 1,000-Row PostgREST Cap:**
   - Supabase PostgREST queries without pagination silently cap results at 1,000 rows (`PGRST_MAX_ROWS = 1000`).
   - Catalog management pages (`/products`) MUST use chunked iteration (`.range(from, from + 999)`) to retrieve all items so large inventories (> 4,000 items) remain 100% visible and searchable.
   - Client-side cache (`sessionStorage`) must be bypassed or cleared for payloads > 2,000 items to avoid `QuotaExceededError`.

5. **Fault-Isolated Batch Processing & Audit Trail:**
   - Process imports in micro-batches (e.g. 100 items per batch).
   - If a batch fails, isolate that batch without terminating the loop so subsequent batches proceed to completion.
   - Collect failed rows with exact original row indices and error reasons, providing an automated **Download Baris Gagal (.xlsx)** export.

---

## 7. Multi-Variant Stock Opname, Composite Partition Ledger & Flat Discrete Listing

Di sistem ritel kelas dunia (Shopify Admin & Odoo ERP), pelaporan stok dan stok opname **WAJIB** beroperasi pada unit fisik diskret (*Discrete Physical SKU*):

1. **Mandatory SKU-Level Counting in Stock Opname (`/stock-opname`):**
   - **Masalah Parent-Only Counting:** Jika produk "Kaos Polos" memiliki varian S (hilang 2 pcs) dan M (lebih 2 pcs), opname di tingkat induk akan menghasilkan selisih 0 (NOL), sehingga kehilangan stok tidak pernah tercatat dan variasi rak toko menjadi kacau.
   - **Solusi:** Stok Opname membentangkan (*unfold*) seluruh variasi menjadi baris diskret mandiri (`${product.name} - ${variant.name}`) dengan SKU masing-masing.
   - Kunci unik komposit di formulir: `getOpnameKey = (item) => item.variant_id ? `${item.product_id}_${item.variant_id}` : item.product_id`.

2. **Event-Sourced Opname Ledger Integration (SSOT Alignment & Self-Healing):**
   - **UI & Backend Sama-Sama Membaca `v_stock_moves_ledger`:** Halaman Stock Opname (`app/stock-opname/page.tsx`) wajib mengambil saldo berjalan terbaru dari `v_stock_moves_ledger` (chunked via `fetchAllSupabaseRows`) dan memprioritaskannya di atas cache `product_variants.stock_quantity` / `products.stock_quantity` agar tidak terjadi *split-brain* antara selisih yang tampil di layar dan yang diproses backend.
   - Saat disimpan, API `/api/stock-opname` mengecek saldo berjalan dari view `v_stock_moves_ledger` dengan memfilter `variant_id`.
   - **Self-Healing Cache Drift (`diff === 0`):** Jika `actual_quantity === system_stock` (dari `v_stock_moves_ledger`, sehingga `diff === 0` dan tidak ada `stock_moves` baru yang memicu trigger), backend **WAJIB** tetap memeriksa apakah kolom cache `product_variants.stock_quantity` (atau `products.stock_quantity` untuk produk non-varian) berbeda dari `system_stock` ledger, lalu menyinkronkannya dan mengagregasi ulang parent `products.stock_quantity`.
   - Mutasi penyesuaian dicatat via `recordStockMovements()` dengan tipe `adjustment`, menyertakan `variantId: item.variant_id || null`, dan HPP modal `unitCost: variant.cost_price || product.cost_price`.
   - Untuk produk `FIFO`/`LIFO`, susut (`diff < 0`) memanggil `recordCostingOutBatch('opname')` + sinkronisasi `unit_cost` & selisih GL `502000`/`102000`, sedangkan lebih (`diff > 0`) memanggil `recordCostingInBatch('opname', qtyAlreadyApplied: true)`. Produk `AVERAGE` memakai 0ms fast-path. Lihat skill `inventory-costing-engine` (Aturan #21).
   - Jika `diff < 0` (Susut/Shrinkage): diset dummy `originLocationId: '00000000-0000-0000-0000-000000000000'`.
   - Trigger database `trg_sync_product_stock_from_moves` otomatis memperbarui `product_variants.stock_quantity` untuk varian terkait dan mengagregasi totalnya ke parent `products.stock_quantity`.
   - Jurnal Akuntansi mencatat Beban Penyesuaian Persediaan (502000) vs Persediaan (102000) secara presisi berdasarkan `cost_price` varian (serta layer aktual FIFO/LIFO). Saat menghapus produk massal (`bulk_delete_products`), tabel `inventory_cost_consumptions` & `inventory_cost_layers` wajib ikut dibersihkan sebelum `stock_moves`.

3. **Flat Discrete Listing in Inventory Reports (`/inventory/reports`):**
   - Tidak menggunakan tombol *accordion/expand/collapse* yang memperlambat audit visual staf.
   - Setiap varian fisik langsung ditampilkan sebagai baris tabel independen:
     - Nama: `${item.productName} - ${v.name}`
     - SKU: `v.sku || item.sku`
     - On-Hand: `v.stockQuantity`
     - Modal: `v.costPrice`
     - Total Nilai: `v.stockQuantity * v.costPrice`
   - Klik pada baris membuka modal rincian valuasi produk induk dan kartu stok pergerakan barang.

4. **Modernized Multi-Tenant RLS for Ledger & Opname (Rule 14 & 15):**
   - Tabel `public.stock_moves` dan `public.stock_opname` wajib dilindungi RLS dengan klausul union:
     ```sql
     business_id IN (
       SELECT id FROM public.businesses WHERE owner_id = auth.uid()
       UNION
       SELECT business_id FROM public.business_staff WHERE profile_id = auth.uid()
     )
     OR business_id = (SELECT active_business_id FROM public.profiles WHERE id = auth.uid())
     ```
   - Menjamin bahwa staf kasir atau staf gudang tidak pernah mengalami kegagalan izin (403 atau data kosong) saat menginput opname atau memutasi stok.

5. **Context-Aware Multi-Tab & Full-Catalog Discrete SKU Export (`/inventory/reports`):**
   - Ekspor pada halaman Laporan Inventory (`InventoryReportsMain.tsx`) **WAJIB** menggunakan `UniversalExportModal` dan `lib/fileExporter.ts` agar 100% berfungsi di APK WebView, PWA Standalone, dan Desktop.
   - Pada tab **Stock Report**, opsi *"Seluruh Katalog Stok Produk & Varian"* memanggil `/api/inventory/reports?action=export_stock` (yang melakukan *chunked fetching* melewati batas 1.000 baris PostgREST) dan meratakan (*unfold*) seluruh varian menjadi baris SKU fisik diskret (`${productName} - ${variant.name}`).
   - Tombol Export wajib menyesuaikan isi laporan dengan tab aktif (`stock`, `location`, `analysis` [2-sheet pivot + mutasi], `valuation` [FIFO/AVCO/LIFO/Standard], dan `returns` [karantina retur]).

6. **Sequential Staff+Device Opname Numbering & Zero-Duplicate Safeguards:**
   - Format nomor dokumen Stock Opname standar adalah **`OPN-DDMMYYYY-<INISIAL><DEVICE>-XXXX`** (contoh: `OPN-08122026-FJ5Q-0001`).
   - Resolusi tanggal wajib menggunakan `formatLocalDateString(new Date(), activeTimezone)` dari `@/lib/localzone` (dilarang `new Date().toISOString().split('T')[0]`), dan identitas staf+perangkat wajib memakai `resolveCashierDeviceTag` dari `@/lib/pos/posCheckoutService`.
   - Backend (`GET /api/stock-opname?action=next_number` & `POST /api/stock-opname`) menerapkan pengaman anti-duplikat berlapis: pre-check nomor terpakai sebelum membuat jurnal + `bumpOpnameNumber()` dengan 10x retry monotonik + 1x failsafe sufiks hex 4-karakter + sinkronisasi penuh ke `transactions.description` dan `stock_moves.reference`.
   - **Pengingat `localzone` Multi-Negara:** Setiap kali menyentuh `localzone` atau format tanggal penomoran dokumen untuk ekspansi ke negara lain, **WAJIB ingatkan pengguna** untuk meninjau pengaturan terpusat format tanggal dokumen (`DDMMYYYY` / `MMDDYYYY` / `YYYYMMDD`) di Pengaturan Bisnis.





## Zoho Inventory Pattern: Physical Stock (`stock_moves`) vs Projected Incoming Stock
- **Jangan Catat `stock_moves` untuk PO / Pesanan Belum Diterima:** Pembelian yang baru berstatus `ordered` (*Dipesan*) **TIDAK BOLEH** dimasukkan ke `stock_moves` (termasuk `bucket = 'in_transit'`). *Movement History* (`stock_moves` & `v_stock_moves_ledger`) harus tetap bersih hanya mencatat mutasi fisik gudang nyata (`bucket = 'main'` saat *Terima Barang*, atau `quarantine` untuk retur fisik).
- **Proyeksi "Akan Datang / Dipesan" (Incoming Stock):** Jika UI produk/inventori membutuhkan informasi jumlah barang yang sedang dipesan dari pemasok (seperti *To be Received* di Zoho Inventory), hitung secara dinamis dari `SUM(quantity - qty_received)` pada `purchase_items` yang `document_status = 'ordered'`, **bukan** dari `stock_moves`.
- **Akuntansi Tetap Terpisah:** Pengakuan nilai Persediaan Dalam Perjalanan di Buku Besar (`Dr 102200 Persediaan Dalam Perjalanan / Cr 201000 Hutang Usaha`) tetap berjalan di `journal_lines` tanpa mencemari tabel `stock_moves`.
