# Local-First App Shell, Resilient Session State Machine & Warm Connection Architecture

Dokumen basis pengetahuan ini menetapkan standar arsitektur **Fase 0 Local-First** di ShapeUp CRM untuk:
1. Menghilangkan bug **terlempar ke halaman "Buat Bisnis Baru" (`<BusinessOnboarding />`)** saat koneksi lambat, lag, atau timeout.
2. Menghilangkan **halaman offline mati tanpa tombol** melalui Service Worker App Shell + halaman fallback `/offline` dan error boundary `app/error.tsx`.
3. Mempercepat **Warm Connection** hingga `0ms` persepsi dengan nol gangguan bagi kasir POS yang sedang aktif tanpa reload.
4. Menjaga isolasi mutlak lintas pengguna dan lintas unit bisnis (*Zero Cross-User / Cross-Tenant Non-Interference*) pada perangkat kasir bersama.

---

## 1. Landasan Jurnal & Standar Industri

1. **Kleppmann, Wiggins, van Hardenberg, McGranaghan (2019), *Local-First Software: You Own Your Data, in spite of the Cloud* (ACM SIGPLAN Onward! '19):** Aplikasi lokal tidak boleh memblokir operasional saat jaringan terputus; data lokal adalah lapis utama dan cloud berfungsi sebagai sinkronisasi/backup.
2. **CAP / PACELC Theorem (Brewer 2000/2012; Abadi, *IEEE Computer* 2012) & Pat Helland (2007), *Life Beyond Distributed Transactions*:** Pada partisi jaringan di toko, POS memilih ketersediaan (AP) berbasis **Append-Only Event Sourcing / Outbox** (`posOutboxDb.ts`, `stock_moves`, `order_payments`, `transactions`), bukan *Last-Write-Wins* pada saldo.
3. **Exhaustive FSM Model Checking & MC/DC (Clarke, Grumberg & Peled; NASA DO-178C):** Gerbang keputusan kritis (`shouldShowBusinessOnboarding`, `shouldShowBusinessLoadErrorScreen`) dipisah menjadi fungsi murni di `lib/localCacheGuards.ts` yang memenuhi 4 invarian di seluruh 60 kombinasi state:
   - **Mutual Exclusion:** Tidak ada dua layar gerbang (Logout, Loading, Error, Onboarding) yang aktif bersamaan.
   - **Safety:** `<BusinessOnboarding />` **HANYA** tampil saat server merespons `200 OK` dengan `businesses = []`, `!fetchFailed`, `!hasStaffAssignment`, `!isOffline`, dan `!isLoggingOut`.
   - **Completeness (Total Partition):** Tidak ada state `businesses = 0` (termasuk `confirmed_empty + isOffline`) yang lolos ke layout utama tanpa `activeBusiness`.
   - **Warm Continuity:** Selama `businesses.length > 0` dan `!isLoggingOut`, pengguna tidak pernah terblokir layar loading/error/onboarding.
4. **W3C Service Worker Spec, Navigation Preload, RFC 9110 & W3C Storage API:**
   - `next.config.ts` menetapkan header anti-cache CDN (`Cache-Control: no-cache, no-store, must-revalidate`, `X-Content-Type-Options: nosniff`) untuk `/sw.js`.
   - `public/sw.js` memisahkan `PAGE_CACHE` (`shapeup-pages-v1`, hanya `text/html`) dan `RSC_CACHE` (`shapeup-pages-rsc-v1`, hanya `text/x-component`) agar payload RSC Next.js App Router tidak pernah menabrak dokumen HTML saat reload offline.
   - `navigator.storage.persist()` dipanggil hening saat user aktif untuk melindungi IndexedDB outbox POS & cache App Shell dari eviksi OS Android/Chrome.
5. **OWASP ASVS v4/v5 & Non-Interference (Goguen & Meseguer 1982):**
   - Token `401 / invalid_grant` yang dicabut saat online wajib langsung membersihkan cache dan mengarahkan ke `/login`.
   - `public/sw.js` mengecualikan mutlak `/api/*`, `/auth/*`, `/login`, `/register`, `/forgot-password`, `/reset-password`, `/platform-admin*`, non-`GET`, `Next-Action`, cross-origin (Supabase), redirect, dan respons non-200.

---

## 2. Akar Masalah yang Diselesaikan

### 2.1 Silent Timeout Overwrite → Terlempar ke `<BusinessOnboarding />`
- `@supabase/supabase-js` mengembalikan `{ data: null, error }` (tidak melempar `throw`) saat timeout `8000ms` atau jaringan putus.
- Sebelumnya `fetchUserBusinessContext()` tidak memeriksa `error` pada `profiles`, `business_staff`, dan `businesses`, sehingga mengembalikan `{ businesses: [] }` seolah-olah sukses, lalu `UserContext` menimpa cache bisnis lokal dengan `[]` dan memicu `<BusinessOnboarding />`.
- Selain itu, `userProfile` masuk di dependency array `useEffect` `onAuthStateChange` dan `getSession()` + `INITIAL_SESSION` + `safetyTimeoutId` (3,5s) saling membatalkan `loadIdRef`, menyebabkan 2–3x kueri paralel terbuang saat jaringan lambat.

### 2.2 Ketiadaan App Shell Service Worker → Layar Offline Mati Tanpa Tombol
- Tanpa `public/sw.js`, setiap cold-open PWA/APK, reload, atau pindah rute saat offline memicu halaman error bawaan browser/Android WebView tanpa tombol navigasi ke POS Offline atau retry.

---

## 3. Arsitektur & Peta Berkas Fase 0

| Berkas | Peran & Invarian Wajib |
| :--- | :--- |
| [`lib/localCacheGuards.ts`](../../lib/localCacheGuards.ts) | Single Source of Truth untuk `BusinessLoadStatus`, `isPreservedDeviceLocalKey` (patuh `auth-lifecycle` §5), `clearUserScopedLocalStorage`, `clearServiceWorkerPageCaches` (prefix `shapeup-pages-`), `shouldShowBusinessOnboarding`, dan `shouldShowBusinessLoadErrorScreen`. |
| [`lib/userBusinessHelper.ts`](../../lib/userBusinessHelper.ts) | Mengembalikan flag non-breaking `fetchFailed`, `fetchError`, dan `hasStaffAssignment` pada kegagalan kueri/timeout/fallback `/api/business` agar tidak pernah menghasilkan `businesses: []` palsu. |
| [`app/api/business/route.ts`](../../app/api/business/route.ts) | `export const preferredRegion = 'sin1'` + paralelisasi `Promise.all` pada `GET` untuk memangkas latensi fallback bisnis. |
| [`components/UserContext.tsx`](../../components/UserContext.tsx) | State machine `businessLoadStatus`, Single-Flight Guard (`inFlightUserIdRef`), Idle-Deferred Warm Revalidation (`requestIdleCallback` + guard `if (idleCancel) return`), cache `su_cached_waba_active`, auto-reset state saat `lastUserId !== userId`, listener `storage` lintas-tab, guard offline `handleSwitchBusiness`, dan pembersihan SW page cache saat logout. |
| [`app/login/page.tsx`](../../app/login/page.tsx) | Menjalankan `clearUserScopedLocalStorage({ includeAuthTokens: false })` + `clearServiceWorkerPageCaches()` saat login baru sukses (menutup kebocoran User A → User B saat login tanpa logout, sambil melestarikan key printer & outbox POS). |
| [`app/layout.tsx`](../../app/layout.tsx) | Memasang `<link rel="preconnect">` & `<link rel="dns-prefetch">` ke origin Supabase di `PWAHead`, registrasi `/sw.js` (`updateViaCache: 'none'`), `navigator.storage.persist()`, idle `PREWARM_ROUTES` (`/onboarding`, `/pos`, `/dashboard`), layar retry `shouldShowBusinessLoadErrorScreen`, gerbang ketat `shouldShowBusinessOnboarding`, dan tombol **Buka POS** + **Cek Koneksi** pada Offline Banner. |
| [`public/sw.js`](../../public/sw.js) & [`next.config.ts`](../../next.config.ts) | Service Worker App Shell (Navigation Preload, Cache-First `/_next/static/*`, Network-First + 5s Lie-Fi timeout dengan `event.waitUntil`, pemisahan `PAGE_CACHE` vs `RSC_CACHE`, fallback `/offline` & inline HTML darurat) + header no-cache/nosniff CDN untuk `/sw.js`. |
| [`app/offline/page.tsx`](../../app/offline/page.tsx) & [`app/error.tsx`](../../app/error.tsx) | Halaman fallback `/offline` berbasis React 19 `useSyncExternalStore` + safe-area insets + tombol aksi lengkap, serta error boundary untuk gangguan jaringan/chunk. Rute `/offline` didaftarkan publik di [`lib/permissions.ts`](../../lib/permissions.ts). |
| [`app/pos/components/POSHub.tsx`](../../app/pos/components/POSHub.tsx) | Cache `su_pos_hub_v2_${businessId}` diikat ketat ke **`businessId + userId`**, di-mirror ke `localStorage` untuk *cold offline restart*, dan membypass TTL 5 menit khusus saat `navigator.onLine === false`. |
| [`app/settings/business/page.tsx`](../../app/settings/business/page.tsx) | Guard `if (contextData.fetchFailed) return` + `try/finally` agar tidak macet atau menimpa state saat lag. |

---

## 4. Jaminan Zero-Disruption untuk Kasir POS Aktif (Tanpa Reload)

1. Seluruh kontrak endpoint `/api/pos/*` serta modul `POSWorkspace`, `CashPaymentModal`, `PaymentSuccessView`, `POSQuickBoardWorkspace`, `posOutboxDb`, `posCheckoutService`, dan `printerAdapter` tetap utuh 100%.
2. `public/sw.js` tidak pernah memicu auto-reload tab aktif (`controllerchange`) dan tidak pernah mencegat mutasi `POST/PATCH/DELETE` atau koneksi Supabase/printer.
3. Saat jaringan lag di tengah shift, `UserContext` mempertahankan `activeBusiness` dari cache sehingga kasir tidak pernah kehilangan konteks bisnis di tengah checkout.

---

## 5. Pengingat Roadmap Local-First Lanjutan (Fase 1 – Fase 3)

- **Fase 1 — Full Backup & Full Restore:** Arsip terkompresi `.shapeup.backup` (manifest + SHA-256 checksum + seluruh tabel bisnis lewat chunked fetch + unduhan via `lib/fileExporter.ts`) dan RPC restore ACID urutan topologis (dengan bypass trigger duplikasi stok/jurnal, khusus Owner).
- **Fase 2 — Local-First Data Engine:** Perluasan `posOutboxDb.ts` menuju penyimpanan lokal persisten terstruktur (SQLite WASM/OPFS atau Native SQLite untuk Desktop/APK + Delta Pull & Append-Only Outbox Push) sehingga modul back-office juga mendukung mutasi offline penuh.
- **Fase 3 — Dual-Model Licensing:**
  - **Lisensi Offline Beli Putus (Perpetual):** Verifikasi tanda tangan digital **Ed25519** 100% offline pada runtime lokal (Desktop Tauri/Electron dan/atau Android APK Local Bundle).
  - **Langganan Online Bulanan:** Validasi entitlement di Server Sync Gateway untuk Multi-Device Cloud Sync, Auto Cloud Backup, akses web remote, dan integrasi WooCommerce/WA/Accurate (data lokal tidak pernah disandera bila langganan berhenti).
