# Arsitektur Theme / Template POS Baru & F&B QuickBoard (BETA)

Panduan standar dan *anti-regression blueprint* untuk membuat tampilan/theme kasir POS baru di ShapeUp CRM (seperti **`F&B QuickBoard (BETA)`**) tanpa menduplikasi `POSWorkspace.tsx` dan tanpa mengganggu pengguna lama.

---

## 1. Prinsip Utama: Isolated Beta Shell + Reuse Shared Engines

**DILARANG KERAS** melakukan *full copy-paste* `POSWorkspace.tsx` (~3.700 baris) maupun mengubah `POSWorkspace.tsx` / `POSHub.tsx` saat bereksperimen dengan tampilan baru.

Gunakan pola **Isolated Beta Shell**:
1. Buat folder khusus untuk theme baru (contoh: `app/pos/fnb-beta/`).
2. Integrasikan di **`app/pos/POSContainer.tsx`** dengan menambah union `currentView` (`'hub' | 'workspace' | 'fnb_beta'`), mempertahankan:
   - **`preloadedSession`** handoff 0ms dari `POSHub`
   - **1 instance tunggal** `OrderHistoryModal` & `POSOrderDetailModal`
   - **LIFO back handler** `useModalBackHandler(currentView === 'workspace' || currentView === 'fnb_beta', handleBackToHub)`
   - **Business-switch guard**: `setCurrentView((v) => (v === 'fnb_beta' ? 'hub' : v))` agar unit bisnis lain (mis. Ritel) tidak pernah tertahan di layar F&B.
3. **1 Tombol `Buka Register Kasir` di `POSHub.tsx`:** Jangan menambahkan tombol cabang terpisah di Hub. Routing otomatis terjadi di `POSContainer.tsx` (`handleOpenWorkspace`) berdasarkan preferensi mode aktif yang dipilih sejajar di `ReceiptSettingsModal.tsx` (**Mode Operasional POS**).
4. **Zero Impact untuk Pengguna Lama:**
   - Default preferensi template **wajib** `'classic'` (`getFnbTemplate(businessId)` → `'classic'`).
   - Database `businesses.pos_mode` tetap menggunakan `'retail' | 'fnb' | 'custom'` (zero migration). Theme F&B QuickBoard memakai `pos_mode = 'fnb'` + key lokal `shapeup_pos_fnb_template_${businessId}`.
   - Jika theme baru membutuhkan fitur F&B di layar sukses pembayaran, gunakan prop opsional `forceFnbMode?: boolean` (default `false`) pada `PaymentSuccessView.tsx`.

---

## 2. Daftar Kontrak Backend & Shared Engine yang WAJIB Cocok (Anti-Miss Checklist)

Berdasarkan audit lapangan selama pembangunan `F&B QuickBoard (BETA)`, berikut **13 jebakan nyata** yang wajib dicek setiap kali membuat theme POS baru:

| # | Area / Modul | Kontrak Wajib (Benar) | Jebakan yang Sering Terjadi |
| :---: | :--- | :--- | :--- |
| **1** | `updateLocalStock` (`lib/posCatalogStore.ts`) | `[{ productId, variantId, quantity }]` | Mengirim `qtyDelta: -qty` → stok lokal gagal berkurang / `NaN` |
| **2** | `POST /api/pos/hold` | `action: 'save'`, `hold_id`, `customer_id`, `customer_name`, `cart_json`, `total_items`, `grand_total`, `note` | Lupa `action: 'save'` / mengirim `total_amount` → draft tersimpan Rp 0 |
| **3** | `POST /api/pos/order` (`itemsPayload`) | `id`, `name` (nama induk saja), `price`, `quantity`, `discount`, `variantId`, `variantName`, `costPrice`, `modifiers`, `note` | Mengirim `variant_id` / `selected_modifiers` → modifier hilang dari metadata pesanan |
| **4** | `CartLine` shape | Gunakan **`selectedVariant`** (bukan `variant`) | Draft Hold dari `POSWorkspace` tidak terbaca di theme baru & sebaliknya |
| **5** | Variant Cost Inheritance | `varCost > 0 ? varCost : parentCost` + total `costPrice` modifier | Memakai `??` saat `variant.cost_price === 0` → HPP tercatat Rp 0 |
| **6** | Customer Walk-in Checkout | `effectiveCustomerId = selectedCustomer?.id \|\| 'guest'` | Mengirim `null` berbeda dari jalur Walk-in legacy |
| **7** | `subscribeOutboxChanged` (`lib/pos/posOutboxDb.ts`) | `subscribeOutboxChanged(businessId, listener)` (**2 argumen**) | Mengirim 1 argumen (`listener`) → badge antrean tidak update & error TS |
| **8** | `submitPosCheckout` | Sertakan **`cashierName`**, `authorizations`, dan set **`isSyncingOrderNumber(false)`** langsung | Menahan `isSyncingOrderNumber = true` → cetak struk 0ms offline terblokir |
| **9** | Fallback Query `accounts` & `pos_registers` | `.in('type', ['ASSET', 'EQUITY'])` (HURUF BESAR) & `pos_registers.eq('status', 'active')` | `.eq('type', 'asset')` → mengembalikan 0 akun |
| **10** | `VariantSelectorModal` | Prop callback **`onAddToCart`** + wajib kirim **`existingProductQtyInCart`** & **`existingVariantQtyMap`** | Salah pakai `onConfirm` / lupa prop stok → stepper `+` tembus batas stok |
| **11** | `ShiftModal`, `AddCustomerModal`, `POSBluetoothStatusBar`, `FullScreenModal` | `ShiftModal`: `onOpenShift`/`onCloseShift`/`posRegisters`; `AddCustomerModal`: `onSave`; `POSBluetoothStatusBar`: `onOpenQuickModal`; `FullScreenModal`: **named import** `{ FullScreenModal }` | Salah nama prop atau default import `FullScreenModal` |
| **12** | Scan Barcode & Price Guard | Cek `stock_type === 'unavailable'`, cek `hasRequiredModifiers` sebelum auto-add varian, dan **re-index** key `item_N` di `authorizations` saat baris dihapus | Auto-add varian melewati modifier wajib / otorisasi bergeser ke produk lain |
| **13** | `CashPaymentModal` (`cartItems`) | Map `cart` → `{ id, name, price, quantity, variantName }[]` (`CartItemForSplit[]`) + kirim `activeRegisterAccountId` | Mengirim `cart` mentah → **TS build error** & Split-by-Item rusak |

---

## 3. Standar Penyimpanan Layout Theme (`quickBoardStore.ts` & `/api/pos/quickboard`)

- **Zero Migration (Opsi A):** Simpan konfigurasi layout per unit bisnis di tabel `integrations` (`platform_name = 'pos_fnb_quickboard'`, filter `api_credentials->>business_id = businessId`).
- **Cache Local-First (0ms):**
  - Gunakan prefix **`su_pos_`** (contoh: `su_pos_quickboard_v1_${businessId}`, tanpa fallback `'default'`) agar `UserContext.tsx` otomatis membersihkan cache saat pengguna berpindah unit bisnis.
  - Simpan preferensi template di key terpisah **`shapeup_pos_fnb_template_${businessId}`** agar pilihan mode per bisnis **tidak ikut terhapus** saat berpindah bisnis.
- **API Guard:** Gunakan `getApiContext({ req, requestedBusinessId })`, `preferredRegion = 'sin1'`, `isUuid()`, dan `req.json().catch(() => null)`.
- **Legacy Device Armor:** Gunakan warna solid opaque (`QUICKBOARD_COLORS`). **Dilarang** `bg-gradient-*` dan `backdrop-blur-*` pada tile grid & chrome theme kasir.
- **Tipe Tile Standar:** `'product' | 'category' | 'custom_item'` (mendukung tombol cepat custom nominal non-stok tanpa mengotori `/products`).
- **Interaksi Edit Dual-Input:** Drag & Drop (desktop) + *Tap-to-Select → Tap-to-Swap* (`Pindah`, tablet/HP). Semua aksi tambah/ganti nama/hapus halaman wajib memakai dialog in-app ber-`useModalBackHandler` (zero `window.prompt` / `window.confirm`).
- **RBAC:** Untuk `F&B QuickBoard`, seluruh anggota unit bisnis (**Owner, Admin, dan Staf/Kasir**) diizinkan menyusun grid favorit.
- **Keyboard-First & HID Scanner (Bab 33):** Teruskan `hasExternalModalOpen` dari `POSContainer.tsx`, masukkan ke `isAnyModalOpen`, terapkan cooldown `350ms` (`lastBarcodeSubmitAtRef`), dan selalu cek `!document.querySelector('[role="dialog"], .su-modal-dialog')`.
- **Branding:** Jangan menyebut merek POS pihak ketiga di nama file, komponen, maupun UI; gunakan nama template internal ShapeUp (contoh: **`QuickBoard`**).

---

## 4. Peta File Referensi (`F&B QuickBoard BETA`)

- [`lib/pos/posCartPayloadHelper.ts`](file:///home/antigravity/faizalamanda/shapeup-crm/lib/pos/posCartPayloadHelper.ts) — shared headless helper (`resolveInheritedItemCost`, `buildOrderItemsPayload`, `mapCartToSplitItems`, `normalizeHeldOrderCart`, `saveHoldOrderRequest`, `deleteHoldOrderRequest`)
- [`lib/pos/quickBoardStore.ts`](file:///home/antigravity/faizalamanda/shapeup-crm/lib/pos/quickBoardStore.ts) — tipe, palet solid, sanitasi, L1/L2 cache & SWR helper
- [`app/api/pos/quickboard/route.ts`](file:///home/antigravity/faizalamanda/shapeup-crm/app/api/pos/quickboard/route.ts) — `GET/POST` config per `business_id` di tabel `integrations`
- [`app/pos/fnb-beta/POSQuickBoardWorkspace.tsx`](file:///home/antigravity/faizalamanda/shapeup-crm/app/pos/fnb-beta/POSQuickBoardWorkspace.tsx) — shell kasir terisolasi (Favorit | Semua Menu | Keypad + F&B + Price Guard + HID Scanner)
- [`app/pos/fnb-beta/QuickBoardGrid.tsx`](file:///home/antigravity/faizalamanda/shapeup-crm/app/pos/fnb-beta/QuickBoardGrid.tsx) — matriks multi-halaman editable (drag-and-drop & tap-to-swap)
- [`app/pos/fnb-beta/QuickBoardTileModal.tsx`](file:///home/antigravity/faizalamanda/shapeup-crm/app/pos/fnb-beta/QuickBoardTileModal.tsx) — editor slot tile *Dual-Mode* (*Quick Picker* 1-tap untuk tambah/ganti + *Inspector* untuk edit warna/ukuran/label, DOM windowing 50 item, `prevIsOpenRef`)

---

## 5. Standar UI/UX QuickBoard (Luxury Minimalist, Zero Layout Shift & Dual-Mode Editor)

1. **Kanvas & Navigasi Editorial Bersih:**
   - Tab navigasi atas (`Menu Grup | Semua Menu | Keypad`) memakai *underline tabs* (`border-b-2 border-slate-950`, `h-12`, `px-3 sm:px-4`, `gap-3.5 sm:gap-5`), search bar `rounded-full bg-slate-100/80`, dan tombol aksi ikon netral (`w-8 h-8`).
   - Header kolom grup memakai tipografi gelap editorial + jumlah item redup + `border-b-2 border-slate-200` (tanpa blok hitam tebal). Header panel keranjang menampilkan judul `Pesanan` + *badge* jumlah item + tombol pemilih pelanggan dengan ikon *chevron*.
2. **Height-Aware Horizontal Columns & Scroll Desktop:**
   - Konstanta `ResizeObserver` di `QuickBoardGrid.tsx` **wajib** sinkron 1:1 dengan CSS (`TILE_MIN_HEIGHT = 92`, `TILE_GAP = 10` untuk `gap-2.5`, `HEADER_HEIGHT = 50` untuk `h-[38px] mb-3`, `BOARD_VERTICAL_PADDING = 28` untuk `py-3 md:pb-4`).
   - **Mode Operasional (`!isEditMode`)**: klik normal tanpa *drag-scroll* / *long-press*. Gunakan listener `wheel` (`passive: false`) yang mengonversi `deltaY` mouse wheel menjadi `scrollLeft` horizontal, plus tombol panah mengambang `<` / `>` (`hidden md:flex`) saat konten overflow.
   - **Mode Edit (`isEditMode`)**: Drag & Drop aktif untuk mengurutkan kolom grup (`moveGroup`) maupun tile menu (`moveOrSwapTile`), ditambah tombol panah & `Pindah/Tujuan` untuk layar sentuh.
3. **Zero Layout Shift pada Badge Keranjang (`cartQty`):**
   - *Badge* jumlah di keranjang **wajib** diposisikan `absolute top-2.5 right-2.5` (lingkaran putih `min-w-[22px] h-[22px] rounded-full shadow-xs`, angka murni tanpa `×`, `pointer-events-none`) dengan ruang `pr-6` tetap di area judul. Dilarang merender baris kondisional di atas nama produk agar tinggi tile tidak pernah loncat saat item diklik.
4. **Paritas Visual `Menu Grup` ↔ `Semua Menu` & Jarak Kategori:**
   - Kartu `Semua Menu` **wajib** memakai blok warna kategori solid yang sama dengan `Menu Grup` (`catToken.bg`, `catToken.hoverBg`, `border-black/10`, `catToken.text`, `catToken.subText`), radius `rounded-xl`, `min-h-[96px]`, dan badge `HABIS` putih redup di **kiri atas**.
   - Bar kategori di `Semua Menu` wajib lega: container `px-4 py-2.5 border-b border-slate-200/80`, jarak antar-pill `gap-2.5`, pill `px-3.5 py-1.5 rounded-full shrink-0`.
   - Pisahkan `cursor-not-allowed` dari `cursor-pointer active:scale-[0.98]` agar item `HABIS` tidak membal saat diklik.
5. **Dual-Mode Tile Editor (`QuickBoardTileModal.tsx`):**
   - **Dilarang** menumpuk pencarian 50 produk + *color picker* + *size picker* + *label* dalam satu layar yang sama.
   - **Mode Tambah (`!initialTile`) — *Quick Picker***: tab `Produk`/`Kategori` hanya menampilkan pencarian & daftar item. Ketuk 1 item → langsung simpan (warna kategori deterministik, `1×1`) & tutup modal.
   - **Mode Edit (`initialTile`) — *Inspector***: menampilkan *live preview* tile aktif + tombol `Ganti Produk`/`Ganti Kategori`, `Label Pendek`, `Warna Tile`, `Ukuran Tile`, `Hapus Slot`, dan `Simpan Tile`. Memilih item pengganti di *picker* langsung menyimpan perubahan (warna & ukuran tetap terjaga, `shortLabel` di-reset jika target berubah) & menutup modal.

---

## 6. Mode `Retail QuickBoard (BETA)` (Minimarket Barcode-First, Shared Engine, & Tahan Reload)

Didesain khusus untuk minimarket, toko kelontong, dan grosir berbasis scanner barcode dengan estetika tabel berdensitas tinggi dan alur *keyboard-first* tanpa menyentuh mode POS eksisting (`POSWorkspace.tsx` & `POSQuickBoardWorkspace.tsx`).

### 6.1 Peta File & Modul Reusable (`Zero Duplication`)
- [`lib/pos/posMode.ts`](file:///home/antigravity/faizalamanda/shapeup-crm/lib/pos/posMode.ts) — `PosRetailTemplate = 'classic' | 'quickboard'`, `getRetailTemplate()`, `setRetailTemplate()` (key `shapeup_pos_retail_template_${businessId}`, default `'classic'`, **zero database migration**).
- [`lib/pos/posScanAndStock.ts`](file:///home/antigravity/faizalamanda/shapeup-crm/lib/pos/posScanAndStock.ts) — `parseBarcodeQuantityPrefix()` (`5*8991234` / `12xSKU`, batas `1..9999`), `buildSkuIndexMap()`, dan `findExactSkuFromIndex()` (lookup `O(1)` teruji `< 2ms` pada 10.000 SKU).
- [`lib/pos/posWorkspaceEngine.ts`](file:///home/antigravity/faizalamanda/shapeup-crm/lib/pos/posWorkspaceEngine.ts) — *Single Source of Truth* untuk logika workspace: `computePosCartTotals()`, `applyCartLineWholesale()`, `validatePosCartBeforePayment()` (stok induk + per-varian + HPP + diskon global), `reIndexItemAuthorizations()`, `collectCartAuthorizations()`, `openPosShiftRequest()`, `closePosShiftRequest()`, `fetchPosSessionBootstrap()` (dengan `fetchWithTimeout` `AbortController` 8s–12s anti *Lie-Fi*), `fetchCustomerUnpaidReceivables()`, dan `buildPriorDebtReceiptFields()` (paritas 100% struk FIFO Waterfall & blok piutang lain §29.2).
- [`app/pos/retail-quickboard/POSRetailQuickBoardWorkspace.tsx`](file:///home/antigravity/faizalamanda/shapeup-crm/app/pos/retail-quickboard/POSRetailQuickBoardWorkspace.tsx) — shell kasir terisolasi (68% tabel keranjang + 32% panel total raksasa kanan tanpa quick button + inline barcode/search bar Portal Dropdown 50 item + shortcut `F2`/`F4`/`F6`/`F8`/`F9`/`F10`/`↑↓`/`+-`/`Del`/`Enter` + Global HID listener + 100% reuse seluruh modal transaksi/pembayaran/struk/retur).
- [`app/pos/retail-quickboard/RetailCartTable.tsx`](file:///home/antigravity/faizalamanda/shapeup-crm/app/pos/retail-quickboard/RetailCartTable.tsx) — tabel transaksi minimarket (*inline qty*, badge grosir, diskon, catatan, adaptasi kartu mobile).
- [`app/pos/retail-quickboard/RetailPriceCheckModal.tsx`](file:///home/antigravity/faizalamanda/shapeup-crm/app/pos/retail-quickboard/RetailPriceCheckModal.tsx) — modal opsional Cek Harga (`F6`, mendukung `qty*SKU`) & Browse Katalog per Kategori (`F10`, DOM windowing 50 item, `FullScreenModal`).
- [`app/pos/retail-quickboard/RetailIcons.tsx`](file:///home/antigravity/faizalamanda/shapeup-crm/app/pos/retail-quickboard/RetailIcons.tsx) — ikon SVG inline tanpa dependensi eksternal.

### 6.2 Reload-Persistent URL (`/pos?view=retail_quickboard`) & Runtime Hardening
1. **Tahan Reload Tanpa SSR Hydration Error (`POSContainer.tsx`):**
   - Membuka `Retail QuickBoard` menyetel `/pos?view=retail_quickboard` via `window.history.replaceState(window.history.state, '', ...)` (menjaga state `useModalBackHandler` & kompatibel dengan `public/sw.js` yang men-strip query params untuk App Shell offline).
   - `currentView` tetap diinisialisasi `'hub'` pada SSR dan dipulihkan di `useEffect` mount pertama; hidrasi L2 cache (`su_pos_hub_v2_${businessId}`, wajib `parsed.userId === userProfile.id`) dipisahkan dari guard satu-kali agar *cold-offline reload* tetap memulihkan shift aktif begitu `userProfile.id` siap.
   - Saat berpindah bisnis atau kembali ke Hub (`← Hub`), query `?view=retail_quickboard` otomatis dihapus kembali ke `/pos`.
2. **Pagar Pengaman Runtime:**
   - Guard sinkronus `isHoldingRef` (anti double-submit `F8` Hold), `isCheckingOutRef` (anti double-checkout), dan `scanRequestSeqRef` (membuang respons lambat `searchCatalogServer` yang sudah basi).
   - `handleResumeHold` menyaring item korup tanpa `product.id`, `CartItemEditModal.onSave` menerapkan clamping numerik defensif (`qty >= 1`, `price >= 0`, `0 <= discount <= price`), dan `focusScanInputOnDesktop()` hanya memfokuskan kolom scan di layar `>= 768px` agar keyboard virtual HP tidak menyembul otomatis.
   - **Capture-Phase `Escape` Guard:** `POSRetailQuickBoardWorkspace.tsx` memasang `window.addEventListener('keydown', handleCaptureEscape, true)` (fase capture) saat `!isAnyModalOpen` ketika dropdown SKU terbuka, input scan berisi teks, banner nota aktif, atau input scan sedang fokus (`stopImmediatePropagation()`), ditambah `stopImmediatePropagation()` di `onKeyDown` input scan agar `Esc` tidak pernah *bubble* ke `useModalBackHandler` dan keluar ke `POSHub`.

### 6.3 Standar Visual Zoho Crisp, ShapeUp Branded Outer Frame, & Ergonomi Layar
1. **ShapeUp Branded Outer Frame (`.su-pos-brand-frame`) & Legacy-Safe Progressive Gradient:**
   - Outer shell memakai `.su-pos-brand-frame` di `app/globals.css` (`lg:px-1.5 lg:pb-1.5` selebar `6px` pada desktop `>= 1024px`, `0px` *edge-to-edge* pada mobile/tablet, tanpa inline `paddingLeft/Right` yang menimpa wrapper): default **solid `#1D4ED8`** untuk PC/WebView lawas, dan gradasi progresif **Blue-to-Sky (`#1E40AF → #2563EB → #0284C7`)** hanya saat lolos `@supports (color: oklch(0 0 0))`, `prefers-reduced-motion: no-preference`, serta `hardwareConcurrency >= 4` & `deviceMemory >= 4` (`data-modern-gpu="1"`). Area kerja putih `lg:rounded-xl`, tabel, kartu, dan modal di dalamnya tetap **bebas `bg-gradient-*` / `backdrop-blur-*`**.
   - Nama unit bisnis tampil dalam *elevated white folder-tab* (`lg:rounded-t-xl bg-white`) di header agar menyatu dengan kanvas kerja putih.
   - Panel kanan memakai `#F8FAFF` Ice Blue Hero Total beraksen garis atas `border-t-blue-600`, footer hint ber-*keycap* `<kbd>` fisik, dan tombol aksi beraksen ikon semantik (WCAG AA).
2. **Proporsi Tabel Desktop (`lg:table`) vs Compact Card (`lg:hidden`) & Kolom `Sat.`:**
   - `RetailCartTable.tsx` memakai breakpoint tabel desktop `lg:table` (`>= 1024px`) dengan kolom `SKU / Kode` khusus `xl:table-cell` (`>= 1280px`) agar kolom `Nama Produk` tidak terjepit di tablet/laptop kecil.
   - Satuan (`pcs`) dipindah ke kolom khusus **`Sat.`** (`w-14 text-center`) di sebelah `Qty`, dan baris badge di bawah nama produk hanya dirender jika ada `Grosir` atau `Otorisasi`.
   - Di `< 1024px` (`lg:hidden`), dipakai *Compact Card Row* dengan tipografi seragam (`text-sm` nama & subtotal, `text-xs` metadata + harga inline `/{unit}`).
3. **Sticky Search Header di Browse Katalog (`F10`):**
   - `RetailPriceCheckModal.tsx` membungkus tab switcher, kolom kata kunci, dan pill kategori dengan `sticky -top-5 z-20 bg-white` di dalam `FullScreenModal` (tanpa *nested scrollbox*).


