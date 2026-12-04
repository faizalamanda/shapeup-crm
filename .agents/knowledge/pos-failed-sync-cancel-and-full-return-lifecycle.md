# Jurnal Arsitektur & Basis Pengetahuan: *Failed-Sync Soft Cancel, Full-Return Status, & Contextual Order Void*

---

## 1. Latar Belakang & Akar Masalah (*Root Cause Analysis*)

1. **Nota Gagal Sinkron Terjebak di Antrean Lokal (`#POS-261202-KOU6-0001`):**
   - Pada arsitektur *Local-First Durable Outbox* ([posOutboxDb.ts](file:///home/faiz-jazuli/shapeup-crm/lib/pos/posOutboxDb.ts)), nota yang ditolak server (HTTP `400/403/404/422`, misalnya shift belum dibuka atau validasi stok) masuk ke status `'failed'` di IndexedDB dan tidak menyentuh tabel `orders`, `order_payments`, `stock_moves`, maupun `transactions`.
   - Sebelumnya [OrderHistoryModal.tsx](file:///home/faiz-jazuli/shapeup-crm/app/orders/pos/components/OrderHistoryModal.tsx) hanya menyediakan tombol `Coba Ulang` untuk baris `Gagal Sinkron`, sehingga kasir tidak memiliki cara membatalkan nota yang memang gagal tanpa menghapus jejak audit lokalnya.

2. **Retur Penuh Membiarkan Status `COMPLETED` & `LUNAS` (`#POS-261203-FJXU-0005`):**
   - Pada [returnsService.ts](file:///home/faiz-jazuli/shapeup-crm/lib/pos/returns/returnsService.ts), ekspresi `status: quote.isFull && order.status !== 'cancelled' ? order.status : order.status` mengembalikan `'completed'` pada kedua cabang. Akibatnya, saat seluruh item diretur tanpa tukar barang (`grand_total = 0`, `amount_paid = 0`), RPC `process_pos_return_v1` tidak memicu cabang `cancelled`, dan `0 >= 0` dievaluasi menjadi `payment_status = 'paid'` (`✓ LUNAS`).
   - Selain itu, `quoteReturnService` sebelumnya hanya mengisi `trackedProductIds` dari `exchangeItems`, sehingga pada retur murni tanpa barang pengganti, `trackedProductIds` kosong, `unitCost` di-nolkan di `quoteReturn()`, dan jurnal pembalik `Dr 102000 Persediaan / Cr 501000 HPP` tidak terbentuk.

3. **Tombol Batalkan Pesanan Tidak Tampil di Detail Nota (`POSOrderDetailModal.tsx`):**
   - Handler `handleRefund()` sudah tersedia di [POSOrderDetailModal.tsx](file:///home/faiz-jazuli/shapeup-crm/app/pos/components/POSOrderDetailModal.tsx), namun tombolnya tidak dirender di footer modal. Ketika kasir mem-void pembayaran secara manual (`amount_paid = 0`), kasir tidak melihat tombol **Batalkan (Void)** di detail nota.
   - Modal detail pesanan global ([OrderDetailModal.tsx](file:///home/faiz-jazuli/shapeup-crm/app/orders/components/OrderDetailModal.tsx)) juga belum memblokir tombol `Ajukan Retur / RMA` saat `return_status === 'full'`.

---

## 2. Arsitektur Solusi & Peta Modul

| Komponen / Modul | Perubahan & Tanggung Jawab |
| :--- | :--- |
| [`lib/pos/posOutboxDb.ts`](file:///home/faiz-jazuli/shapeup-crm/lib/pos/posOutboxDb.ts) | Menambah status `'cancelled'` pada `PosOutboxStatus` serta `cancelledAt` & `cancelReason` pada `PosOutboxRecord`; mengecualikan `'cancelled'` di `getOutboxMirrorRecordsSync` dan `getOutboxCountsSync`, sekaligus mempertahankannya dari pruning. |
| [`lib/pos/posCheckoutService.ts`](file:///home/faiz-jazuli/shapeup-crm/lib/pos/posCheckoutService.ts) | Menambah `cancelFailedOutboxOrder(attemptId, businessId, reason?)` khusus untuk transisi `failed -> cancelled` (menghapus callback sinkronisasi); `getOutboxOrders` menyertakan `'cancelled'` untuk riwayat lokal sementara `flushOfflineOrderQueue` tetap mengabaikannya. |
| [`lib/pos/returns/returnsService.ts`](file:///home/faiz-jazuli/shapeup-crm/lib/pos/returns/returnsService.ts) | Memuat `products` (`stock_type`, `cost_price`) untuk `returnableLines` + `exchangeItems`, mengisi `trackedProductIds` & fallback `line.unitCost`, serta menyetel `status = 'cancelled'` dan `payment_status = 'unpaid'` ketika `quote.isFull && !quote.hasExchange && quote.newGrandTotal <= 0.01` (RPC & Node fallback). |
| [`app/pos/components/POSOrderDetailModal.tsx`](file:///home/faiz-jazuli/shapeup-crm/app/pos/components/POSOrderDetailModal.tsx) | Merender tombol kontekstual **`Batalkan (Void)`** / **`Batalkan & Refund`** di footer, menyembunyikan tombol retur & batal saat `status === 'cancelled'` atau `return_status === 'full'`, dan menampilkan status `Diretur Penuh` / `Dibatalkan`. |
| [`app/orders/pos/components/OrderHistoryModal.tsx`](file:///home/faiz-jazuli/shapeup-crm/app/orders/pos/components/OrderHistoryModal.tsx) | Menambah tombol **`Batalkan`** untuk baris `failed`, merender badge `🚫 Dibatalkan (Lokal)`, memilih `return_status` dari query server, serta mengecualikan order `cancelled` / `return_status === 'full' && grand_total <= 0.01` dari tab `Belum Lunas` & `Lunas`. |
| [`app/orders/components/OrderDetailModal.tsx`](file:///home/faiz-jazuli/shapeup-crm/app/orders/components/OrderDetailModal.tsx) | Menyembunyikan `Ajukan Retur / RMA` saat `order.return_status === 'full'` dan menampilkan badge/ringkasan `Diretur Penuh` / `Dibatalkan` alih-alih `✓ Lunas`. |

---

## 3. Invarian Keamanan & Akuntansi

1. **Zero Hard-Delete pada Outbox & Ledger:** Nota gagal sinkron hanya berubah status menjadi `'cancelled'` secara lokal dan tidak pernah dihapus paksa dari IndexedDB; transaksi server yang sudah tercatat tetap dibatalkan via alur *append-only* (`/api/pos/refund` atau retur penuh).
2. **Isolasi Status Retur Sebagian vs Retur Penuh:** Order hanya berubah menjadi `'cancelled'` apabila seluruh item diretur tanpa penukaran (`isFull && !hasExchange && newGrandTotal <= 0.01`). Retur parsial dan tukar barang tetap mempertahankan `status = 'completed'`.
3. **Keseimbangan Jurnal HPP pada Retur Murni:** Dengan selalu menyelesaikan `trackedProductIds` dan `unitCost` dari `products` untuk item retur, setiap retur barang fisik bertipe `tracked` ke rak utama selalu memposting `Dr 102000 Persediaan / Cr 501000 HPP` secara otomatis.

