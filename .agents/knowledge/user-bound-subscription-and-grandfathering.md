# User-Bound Custom Subscription Plans, Grandfathering & Billing Lifecycle

Dokumen basis pengetahuan ini menetapkan standar arsitektur **Tahap 1 — Langganan Terikat User (Owner), Paket Custom dengan Grandfathering, Siklus Trial 30 Hari → Masa Tenggang 7 Hari → Redirect `/billing`, dan Pondasi Tahap 2 (Affiliate) & Tahap 3 (Payment Gateway / Feature Gating)**.

---

## 1. Prinsip Kepemilikan: User-Bound (Bukan Per-Cabang Bisnis)

Selaras dengan [`tenant-ownership-and-staff-isolation.md`](./tenant-ownership-and-staff-isolation.md):
- **Langganan terikat 1-to-1 ke akun Pemilik Utama (`user_subscriptions.user_id` → `profiles.id`)**, **BUKAN** ke `businesses.id`.
  - Satu Owner dengan beberapa unit/cabang bisnis tetap memiliki **1 status langganan tunggal** yang memayungi seluruh unit miliknya.
  - Siap langsung terhubung ke **Tahap 2 (Affiliate)** karena atribusi referral juga mengikat User yang mendaftar (`referred_profile_id`), bukan 1 cabang toko tertentu.
- **Pewarisan Staf (`business_staff`):**
  - Staf tidak memiliki baris langganan sendiri; status efektifnya dibaca dari `activeBusiness.owner_id` melalui [`GET /api/billing/status`](../../app/api/billing/status/route.ts) menggunakan `supabaseAdmin` (anti-RLS silent masking).
  - Untuk pengguna **dual-role** (Owner di Bisnis A sekaligus Staf di Bisnis B), UI di [`app/layout.tsx`](../../app/layout.tsx) wajib mengecek kepemilikan bisnis aktif (`subscription.ownerUserId === userProfile.id`) sebelum menampilkan tombol bayar/upgrade atau tautan `/billing` di topbar.
  - **Pengecualian Superadmin & Stafnya:** Platform Superadmin ([`lib/platformAuth.ts`](../../lib/platformAuth.ts)) **DAN** seluruh staf yang bekerja di bisnis milik Platform Superadmin (`ownerIsSuperadmin === true`) dikecualikan mutlak dari banner masa tenggang maupun redirect `/billing`.

---

## 2. Skema Database & Prinsip *Grandfathering*

Migrasi utama: [`supabase/migrations/20261228100000_create_user_subscriptions.sql`](../../supabase/migrations/20261228100000_create_user_subscriptions.sql)

1. **`public.subscription_plans` (Katalog Paket Bebas Custom):**
   - Kolom kunci: `code` (UNIQUE), `name` (bebas rename kapan saja), `price_monthly` (IDR bigint tanpa desimal), `default_trial_days` (default `30`), `grace_period_days` (default `7`), `badge_color`, `is_active`, `is_default_for_new_user` (partial unique index: maksimal 1 paket default aktif).
   - **Grandfathering (Legacy Retention):** Menonaktifkan paket (`is_active = false`) **HANYA menutup pendaftaran & pilihan upgrade baru** di `/billing`. User lama yang sudah berlangganan paket tersebut **tetap aktif** hingga `ends_at`, tampil dengan badge **`Paket Legacy (Tetap Aktif)`**, dan dilindungi **`ON DELETE RESTRICT`** sehingga paket yang pernah dipakai/dibayar tidak dapat dihapus keras.
   - Seed awal memakai `ON CONFLICT DO NOTHING;` agar 100% idempotent bila migrasi dijalankan ulang meski paket default sudah diganti.
2. **`public.user_subscriptions` (1-to-1 per Owner):**
   - Status baku (`rawStatus`): `'free' | 'trial' | 'active' | 'expired' | 'suspended'`.
   - Default Owner baru: `trial` **30 hari** (`ends_at = now + 30d`) + **masa tenggang 7 hari** (`grace_ends_at = ends_at + 7d`).
   - Disediakan otomatis via `ensureOwnerTrialSubscription()` pada [`POST /api/business`](../../app/api/business/route.ts) dan [`GET /api/billing/status`](../../app/api/billing/status/route.ts).
   - **Safe Backfill:** Owner eksisting diberi trial 30 hari + 7 hari masa tenggang mulai dari `now()` (bukan dihitung mundur dari tanggal daftar lama) agar 0 user aktif terkunci saat deploy.
3. **`public.subscription_payments` (*Append-Only & Webhook-Ready*):**
   - Menyimpan `plan_name_snapshot` permanen (tidak ikut berubah jika nama paket di-rename), `amount` (IDR), `duration_days`, `payment_source` (`'manual' | 'xendit' | 'midtrans' | 'mayar'`), `external_ref` (UNIQUE idempotency key), `status` (`'paid' | 'voided' | 'refunded'`), `period_start`, `period_end`.
   - **Pre-Check Idempotensi:** [`POST /api/platform/subscription-payments`](../../app/api/platform/subscription-payments/route.ts) wajib memverifikasi duplikat `external_ref` (`409 Conflict`) **sebelum** memperpanjang `user_subscriptions`.
   - **Zero DELETE:** Pembatalan dicatat via `PATCH` (`status = 'voided' | 'refunded'`), dan agregasi total pendapatan memakai `fetchAllSupabaseRows` (`high-cardinality-data`).

---

## 3. State Machine Siklus Hidup & Predikat Murni MC/DC (`lib/subscriptionHelper.ts`)

Seluruh evaluasi batas waktu & gerbang redirect dipusatkan di [`lib/subscriptionHelper.ts`](../../lib/subscriptionHelper.ts):

| Kondisi Waktu (`now`) | `effectiveStatus` | `isInGracePeriod` | `shouldRedirectToPayment` | Perilaku UI |
| :--- | :---: | :---: | :---: | :--- |
| `sub === null` (pra-migrasi / belum buat bisnis) | `'trial'` (`hasRecord: false`) | `false` | `false` | Akses penuh (zero lockout). |
| `rawStatus === 'free'` | `'free'` | `false` | `false` | Akses penuh selamanya. |
| `trial`/`active` & `now <= ends_at` | `'trial'` / `'active'` | `false` | `false` | Akses penuh + nama paket custom di Topbar. |
| `trial`/`active` & `ends_at < now <= grace_ends_at` | `'grace_period'` | `true` | `false` | Akses tetap terbuka + **Banner Masa Tenggang 7 Hari**. |
| `now > grace_ends_at` atau `rawStatus ∈ {'expired','suspended'}` | `'expired'` / `'suspended'` | `false` | `true` | Redirect otomatis ke `/billing` (saat online & terverifikasi). |

### Invarian Keamanan Anti-Lockout (MC/DC & FSM Verified)
1. **Zero Stale-Cache Lockout & Hydration Safety:** Baik `shouldRedirectToBillingPayment()` maupun `shouldShowGracePeriodBanner()` **WAJIB** mensyaratkan `subscriptionVerified === true` (diisi hanya setelah `GET /api/billing/status` merespons `200 OK` untuk `userId` yang sedang login). Cache lokal `su_cached_subscription` (`{ userId, businessId, evaluated }`) hanya dipakai untuk teks nama paket 0ms dan **tidak pernah** boleh memicu redirect atau kedipan banner.
2. **Local-First Offline Continuity:** Saat `isOffline === true`, `shouldRedirectToBillingPayment()` selalu `false` sehingga kasir POS offline tidak pernah terganggu.
3. **Zero Redirect Loop:** Rute exempt (`isBillingExemptPath`: `/`, `/login`, `/register`, `/forgot-password`, `/reset-password`, `/offline`, `/billing`, `/platform-admin`) tidak pernah ter-redirect.
4. **Mutual Exclusion:** `shouldRedirectToBillingPayment()` dan `shouldShowGracePeriodBanner()` tidak pernah bernilai `true` bersamaan.
5. **Preservasi Nilai `0`:** Gunakan `parseNonNegativeInt(val, fallback)` (dilarang `Number(val) || 30` / `|| 7` karena `0` bersifat falsy).
6. **Chained Renewal (`computePaymentRenewalWindow`):** Jika user berstatus `active` dan membayar lebih awal saat `ends_at > paidAt`, periode baru menyambung dari `existingEndsAt` (sisa hari tidak hangus). Jika `trial` / `grace_period` / `expired`, periode baru mulai dari `paidAt`.
7. **Referential Stability `UserContext`:** `refreshSubscription` di [`components/UserContext.tsx`](../../components/UserContext.tsx) wajib memakai `useCallback` stabil berbasis `activeBusinessRef` (bukan fungsi inline di `useMemo`) agar halaman `/billing` tidak pernah mengalami *infinite re-fetch loop*.
8. **Safe `profiles` Query:** Seluruh endpoint platform (`subscriptions`, `subscription-payments`, `metrics`, `registrations`) wajib memakai `.select('*')` pada `public.profiles` (dilarang menyebut `created_at` secara eksplisit karena dapat memicu error `42703` di produksi).

---

## 4. Halaman `/billing`, RBAC Staf & Service Worker

- **Halaman [`app/billing/page.tsx`](../../app/billing/page.tsx):**
  - Didaftarkan di `isProtectedRoute` ([`middleware.ts`](../../middleware.ts)), `canAccessPath` ([`lib/permissions.ts`](../../lib/permissions.ts)), `noSidebar` ([`app/layout.tsx`](../../app/layout.tsx)), dan `EXCLUDED_PATH_PREFIXES` ([`public/sw.js`](../../public/sw.js)) agar status pembayaran tidak pernah basi di cache Service Worker.
  - **Konfirmasi Pembayaran Sementara:** Menggunakan Email (`mailto:alamandatoko@gmail.com` / env `NEXT_PUBLIC_BILLING_EMAIL`) dengan subjek & isi rincian paket otomatis + tombol **"Salin Email"**.
  - **Tampilan Khusus Staf:** Menu **Paket & Langganan** disembunyikan dari Staf di [`SettingsLayout.tsx`](../../components/SettingsLayout.tsx) dan Topbar. Jika Owner expired dan Staf ter-redirect ke `/billing`, Staf hanya melihat layar info kontak Pemilik Bisnis + tombol pindah ke bisnis lain (bila ada) + Logout—tanpa katalog harga, tombol bayar, maupun riwayat pembayaran Owner.

---

## 5. Pengingat Wajib Roadmap Lanjutan (Tahap 2 & Tahap 3)

- **Tahap 2 — Fitur Affiliate (Model Hybrid Zoho + Scalev):**
  - **Identitas & Hak Akses:** 1 akun Supabase Auth sama (`auth.users` + `profiles`), data affiliate di tabel level platform terikat `profile_id` (bukan `business_id`). **Staf (`!isOwner && hasStaffAssignment`) DIBLOKIR TOTAL 3 lapis** (sidebar, `canAccessPath`, API `403`). Hanya **Owner (`isOwner`)**, **Pendaftar Baru**, atau **Pure Affiliator** (bypass `<BusinessOnboarding />` di rute `/affiliate`) yang dapat aktif.
  - **Aturan Bisnis Terkunci:** **Langsung aktif (*auto-approve*)**, **Skema Komisi Custom** (3-layer: Master skema `percentage` / `fixed` / `tiered` + override per-affiliator + snapshot audit immutable), **Berlaku Selamanya (*lifetime recurring*)**, anti self-referral, dan dipicu langsung dari transaksi lunas pada tabel `public.subscription_payments` Tahap 1.
- **Tahap 3 — Payment Gateway Otomatis & Entitlement / Feature Gating:**
  - Webhook Xendit / Midtrans / Mayar cukup menuliskan pembayaran terverifikasi ke `public.subscription_payments` dengan `external_ref` unik → perpanjangan `user_subscriptions` + pemicu komisi Affiliate Tahap 2 langsung autopilot.
  - Penambahan matriks hak akses / kuota fitur per paket (`subscription_plans`) menyusul pada tahap ini.
