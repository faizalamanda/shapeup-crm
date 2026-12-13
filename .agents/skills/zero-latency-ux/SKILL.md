---
name: zero-latency-ux
description: "Arsitektur Kecepatan 0ms (World-Class Speed / 100x Lebih Cepat): Instant Cache Hydration + SWR pada halaman Edit/Form, Slim API Endpoints (?slim=1), Explicit business_id Fast-Path, Cross-Module Product Cache, serta Standar Combobox Reusable Gaya Zoho/Xero (Navigasi Keyboard Panah, Portal, DOM Windowing, & Capture-Phase Outside Click)."
---

# Zero-Latency UX & World-Class Speed Architecture (0ms)

Skill ini menetapkan standar arsitektur **0ms Instant Hydration & Beyond Speed** di ShapeUp CRM agar halaman daftar, detail, tambah, dan edit (seperti Pembelian, Invoice, Pengeluaran, Produk, dan Kontak) terbuka **seketika (0ms) tanpa spinner pemblokir**, sekaligus memastikan komponen combobox reusable berperilaku konsisten ala **Zoho Books / Xero**.

---

## 1. 4 Pilar Kecepatan 0ms pada Halaman Edit & Form

### Pilar 1: Instant Cache Hydration + Background SWR (Zero Blocking Spinner)
- **Larangan:** Dilarang memblokir render form Edit dengan `loading = true` hingga API selesai apabila data dokumen sudah pernah dimuat di halaman daftar (L1 RAM / `localStorage` / `sessionStorage`).
- **Pola Wajib (contoh: `app/purchases/lib/purchaseCache.ts` & `PurchaseForm.tsx`):**
  1. Saat mount di mode Edit (`id`), panggil helper pencarian multi-lapis (`findCachedPurchaseById(businessId, id)`):
     - Cek `detailMemCache` (L1 RAM) → cek `listMemCache` (L1 RAM dari halaman daftar) → cek `localStorage` detail → cek `localStorage` daftar.
  2. Jika ditemukan: **langsung hidrasi seluruh state form (`applyPurchaseToForm(cached)`) dan set `loading = false` pada frame pertama (0ms)**.
  3. Jalankan fetch server di latar belakang (*Stale-While-Revalidate* / SWR).
  4. **Anti-Clobber Guard (`hasUserEditedRef`):** Gunakan `onChangeCapture={() => { hasUserEditedRef.current = true }}` pada `<form>`. Jika pengguna sudah mulai mengetik sebelum respons SWR tiba, respons SWR tetap memperbarui cache tetapi **tidak menimpa** input yang sedang diketik pengguna.

### Pilar 2: Slim Edit Endpoint (`?id=...&slim=1`)
- Endpoint `GET /api/<resource>?id=...` untuk halaman Detail sering menarik relasi berat (riwayat penerimaan, retur, pembayaran) dan PostgreSQL View agregasi buku besar (seperti `v_purchase_ledger_balances`).
- Untuk halaman **Edit Form** yang tidak membutuhkan data relasi tersebut, **WAJIB** menyediakan parameter `?slim=1` (contoh di `app/api/purchases/route.ts`):
  - Bypass view agregasi `journal_lines` dan relasi anak yang tidak dipakai form.
  - Cukup 1 query PK index lookup (`eq('business_id', businessId).eq('id', id).single()`), memangkas latensi query dari ratusan ms menjadi **~5–15ms**.

### Pilar 3: Explicit `business_id` Fast-Path di Semua Lookup API
- Setiap fetch klien (`/api/purchases`, `/api/suppliers`, `/api/taxes`, dll.) **WAJIB** menyertakan `?business_id=${activeBizId}` dan endpoint server meneruskannya ke `getApiContext({ req, requestedBusinessId })`.
- Ini mengaktifkan *in-memory fast-path* di `lib/apiContext.ts` (0ms otorisasi bisnis tanpa kueri database berulang).

### Pilar 4: Cache Katalog Produk & Lookup Lintas Modul
- Jangan memanggil `fetchAllBusinessProducts()` dari nol tanpa cache pada setiap buka form.
- Simpan daftar produk slim di L1 RAM + L2 `sessionStorage` (dengan *quota guard*), dan manfaatkan **warm fallback** dari cache POS (`su_pos_cat_v2_${businessId}`) bila sudah tersedia di sesi browser tersebut, lalu revalidasi diam-diam di background.
- Saat modal *Quick Add* (Produk/Pemasok) berhasil menyimpan item baru, perbarui cache L1/L2 secara *in-place* agar form dan navigasi berikutnya langsung sinkron.

---

## 2. Standar Combobox Reusable Gaya Zoho Books / Xero

Semua dropdown pencarian skala besar (`ProductSelectCombobox.tsx`, `SupplierSelectCombobox.tsx`, dan combobox baru lainnya) **WAJIB** menggunakan mesin navigasi bersama **`useComboboxNavigation`** (`hooks/useComboboxNavigation.ts`) dengan standar berikut:

1. **Navigasi Keyboard Penuh (`↑` / `↓` / `Enter` / `Esc`):**
   - `onKeyDown={handleKeyDown}` dipasang di kontainer combobox (bukan hanya di input) dan tombol panah `▼` harus memfokuskan input (`inputRef.current?.focus()`) saat membuka dropdown.
   - `ArrowDown` / `ArrowUp` menggerakkan `activeIndex` secara siklis dan memanggil `scrollIntoView({ block: 'nearest' })`.
   - `Enter` memilih item aktif (`e.preventDefault(); e.stopPropagation()` agar tidak men-submit form induk) lalu **otomatis `blur()`** dari input combobox.
   - `Escape` menutup dropdown, mereset query pencarian, dan **otomatis `blur()`**.
   - **Post-Selection Commit & Blur (Standar Jurnal.id / Zoho Books):** Baik saat memilih via `Enter` maupun klik mouse (`onMouseDown` + `e.preventDefault()`), input combobox **WAJIB langsung di-`blur()`** setelah pemilihan agar fokus terlepas bersih (cincin fokus hilang, dan ketikan atau tombol panah berikutnya tidak sengaja membuka ulang dropdown atau mengubah field yang sudah dipilih).
2. **Capture-Phase Outside-Click & Tab Dismissal:**
   - Listener `mousedown`, `touchstart`, dan `focusin` pada `document` **WAJIB** didaftarkan pada **capture phase (`true`)** dengan guard `isOpenRef.current`.
   - Menjamin dropdown selalu tertutup saat pengguna mengklik area lain (walaupun elemen target memanggil `stopPropagation()`) atau berpindah fokus dengan `Tab`.
   - Semua tombol item di dalam portal dropdown memakai `onMouseDown={e => e.preventDefault()}` agar klik item tidak memicu `focusin`/blur prematur sebelum pemilihan dieksekusi.
3. **Portal + DOM Windowing (`MAX_VISIBLE_ITEMS = 50`):**
   - Render dropdown melalui `createPortal(..., document.body)` agar tidak pernah terpotong `overflow-x-auto` / `overflow-hidden` pada tabel atau kartu.
   - Batasi DOM node maksimal `50` item per render (`slice(0, 50)`) untuk performa 0ms pada ribuan data.
4. **Tipografi & Format Gaya Zoho / Xero:**
   - **Tanpa Emoji** (`🏢`, `📦`, `➕`, `✏️` dilarang). Gunakan ikon SVG tipis (`ChevronDown`, `X`, `Check`, `Plus`).
   - Input: `min-h-[38px] px-3 py-2 text-[13px] font-normal text-slate-800 rounded-md border border-slate-200 focus:ring-2 focus:ring-blue-500/15 focus:border-blue-500`.
   - Baris item: nama utama `text-[13px] font-medium text-slate-800`, metadata sekunder (SKU, telepon, email) `text-[11.5px] text-slate-500 tabular-nums`, harga rata kanan `text-[12.5px] font-medium text-slate-700 tabular-nums`, item aktif `bg-blue-50/80 text-blue-900`.

