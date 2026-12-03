# Jurnal Arsitektur & Basis Pengetahuan: *Fast POS Barcode/SKU Scanning & Strict Cart Stock Guard*

---

## 1. Latar Belakang & Rumusan Masalah (*Problem Statement*)

1. **Kebutuhan Kecepatan Scan Barcode di Kasir Ritel:**
   - Sebelumnya kolom pencarian POS (`POSWorkspace.tsx`) hanya memfilter tampilan dengan debounce `250ms`. Kasir harus mengetik/memindai SKU, menunggu hasil muncul, lalu klik kartu produk (dan memilih varian lagi di `VariantSelectorModal`) untuk memasukkan item ke keranjang.
   - Pendekatan naif *"auto-add begitu hasil pencarian menyisakan 1 item (`filteredProducts.length === 1`)"* berisiko tinggi: menyebabkan *prefix collision* saat mengetik manual (mis. `SRJ10` masuk keranjang sebelum selesai mengetik `SRJ1023`), menimbulkan *ghost item* saat kasir sekadar mengecek harga, serta berkonflik dengan *Hybrid Server Search* dan pencarian nomor nota (`POS-...`).

2. **Celah Oversell di Keranjang pada Arsitektur Local-First 0ms:**
   - Validasi `dbProd.stock_quantity < item.quantity` sebelumnya hanya berjalan di server (`POST /api/pos/order`) per baris item secara terpisah.
   - Karena POS menggunakan *Local-First Durable Outbox* (`0ms`), kasir tetap dapat menambah qty melebihi stok (`handleProductTap`, tombol `+`, `CartItemEditModal`, `VariantSelectorModal`), langsung menyelesaikan checkout & mencetak struk di layar, lalu baru gagal (`status = 'failed'`) saat sinkronisasi latar belakang.
   - Selain itu, produk yang sama yang dipecah ke dua baris keranjang (mis. beda catatan) sebelumnya dievaluasi per baris oleh backend.

---

## 2. Landasan Komparatif SaaS POS Dunia (*World-Class Benchmarking*)

| SaaS POS | Pemicu Auto-Add Scan | Auto-Add Saat Ketik Manual (Hasil = 1)? | Global Scanner Listener (Tanpa Klik Search)? | Penanganan SKU Varian |
| :--- | :--- | :--- | :--- | :--- |
| **Shopify POS** | Barcode scan (`Enter` / HID / kamera) | **Tidak** | **Ya** | Langsung tambah varian spesifik |
| **Odoo POS** | Global listener (`Enter` + *inter-keystroke timing*) | **Tidak** | **Ya** | Langsung tambah varian spesifik |
| **Lightspeed Retail** | `Enter` / scan barcode (`Exact SKU/Barcode`) | **Tidak** | **Ya** (auto-focus kembali) | Langsung tambah varian spesifik |
| **Square for Retail** | Scan barcode (`Enter`) → tambah & clear field | **Tidak** | **Ya** (saat bebas modal) | Langsung tambah varian spesifik |
| **ShapeUp POS (Baru)** | **`Enter` Exact-SKU (`0ms`) + Global HID Listener** | **Tidak (Aman ketik manual)** | **Ya (Jeda `< 65ms` + `Enter`)** | **Langsung tambah varian spesifik + Stock Guard** |

---

## 3. Arsitektur Solusi & Peta Modul

| Komponen / Modul | Peran & Tanggung Jawab |
| :--- | :--- |
| [`lib/pos/posScanAndStock.ts`](file:///home/faiz-jazuli/shapeup-crm/lib/pos/posScanAndStock.ts) | Modul murni *Single Source of Truth*: `findExactSkuMatch` (produk + varian `0ms`), `getRemainingAllowedQty`, `getCartProductQty`, `getCartVariantQty`, `isPerVariantStockActive`, dan `playPosBeep` (Web Audio API anti-crash). |
| [`app/pos/components/POSWorkspace.tsx`](file:///home/faiz-jazuli/shapeup-crm/app/pos/components/POSWorkspace.tsx) | Handler `Enter` `0ms` (`handleBarcodeOrSkuSubmit` + `applyExactSkuMatch`), Global HID Scanner Listener (nonaktif saat ada modal/input aktif), toast non-blokir (`scanToast`), `productByIdMap` `O(1)`, *Stock Guard* di seluruh jalur keranjang & `validateCartGuards()`, serta fallback stale-cache. |
| [`app/pos/components/CartItemEditModal.tsx`](file:///home/faiz-jazuli/shapeup-crm/app/pos/components/CartItemEditModal.tsx) | Prop `maxQuantity`, badge `Maks. stok`, clamp input manual & tombol `+` disabled saat mencapai batas stok. |
| [`app/pos/components/VariantSelectorModal.tsx`](file:///home/faiz-jazuli/shapeup-crm/app/pos/components/VariantSelectorModal.tsx) | Props `existingProductQtyInCart` & `existingVariantQtyMap`, badge `Sisa stok tersedia`, clamp stepper `+`, dan proteksi tombol tambah saat stok di keranjang sudah maksimal (mempertahankan `prevIsOpenRef` invariant). |
| [`app/api/pos/order/route.ts`](file:///home/faiz-jazuli/shapeup-crm/app/api/pos/order/route.ts) | Agregasi `requestedQtyByProduct` lintas seluruh baris keranjang sebelum validasi `dbProd.stock_quantity`. |

---

## 4. Fallback Katalog Belum Di-Refresh & Kompatibilitas Mundur

1. **Scan Produk Baru yang Belum Ada di Cache Lokal (`0ms` pada kasus normal):**
   - `handleBarcodeOrSkuSubmit` selalu memeriksa array `products` lokal secara sinkronus (`0ms`).
   - Hanya jika tidak ditemukan (`'none'`), perangkat online, query tanpa spasi, dan panjang `>= 3`, sistem memanggil `searchProductsServer(trimmed)` dan meneruskan `preferIncomingProduct = true` ke `applyExactSkuMatch` agar stok/data terbaru dari server langsung dipakai tanpa tertimpa closure `productByIdMap`.
   - Hasil otomatis tersimpan ke L1/L2 cache (`upsertPosCatalogItems`) sehingga scan kedua dan seterusnya kembali `0ms`.

2. **Restok Server & Resume Hold Order Lama:**
   - `resolveFreshProductAndVariant` menggunakan `productByIdMap` (`O(1)`) sehingga item Hold Order atau keranjang lama selalu divalidasi terhadap stok katalog terkini.
   - Saat Stock Guard menolak penambahan karena stok lokal mentok dan perangkat online, `triggerSilentStockRevalidate` menyegarkan data produk di latar belakang (cooldown 10 detik per produk) tanpa memblokir UI kasir.

3. **Kompatibilitas Tab Browser Lama (Belum Refresh Pasca-Deploy):**
   - Perubahan di `POST /api/pos/order` tidak mengubah skema payload request maupun response JSON, sehingga klien browser yang belum me-reload halaman tetap beroperasi normal tanpa error kontrak API.

