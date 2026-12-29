---
name: "subscription-billing"
description: "Arsitektur Langganan Terikat User (Owner), Paket Custom dengan Grandfathering (Legacy Plan), Siklus Trial 30 Hari -> Grace Period 7 Hari -> Redirect /billing, Predikat Murni MC/DC Anti-Lockout, serta Roadmap Tahap 2 (Affiliate) & Tahap 3 (Payment Gateway & Feature Gating). Wajib dibaca sebelum memodifikasi langganan, /billing, /platform-admin paket, atau membangun fitur Affiliate."
---

# Subscription Billing & Custom Plans Architecture — ShapeUp CRM

Panduan standar untuk memelihara dan memperluas modul langganan user (`subscription_plans`, `user_subscriptions`, `subscription_payments`), panel `/platform-admin`, halaman `/billing`, serta integrasi ke **Tahap 2 (Affiliate)** dan **Tahap 3 (Payment Gateway & Feature Gating)**.

---

## 1. Aturan Inti (Wajib Dipatuhi)

1. **User-Bound (Terikat Owner, Bukan Cabang Bisnis):**
   - Tabel `user_subscriptions` terikat 1-to-1 ke `profiles.id` milik Pemilik Utama (`user_id` UNIQUE).
   - Staf (`business_staff`) tidak punya baris langganan sendiri; status efektifnya mewarisi `activeBusiness.owner_id`.
   - Untuk pengguna **dual-role** (Owner di Bisnis A + Staf di Bisnis B), gunakan `subscription.ownerUserId === userProfile.id` (bukan sekadar `isOwner` global) untuk menentukan apakah tombol bayar/upgrade & tautan `/billing` boleh ditampilkan.
2. **Prinsip *Grandfathering* (`subscription_plans`):**
   - Nama paket, harga bulanan, durasi trial, dan masa tenggang bebas dikustomisasi dari `/platform-admin`.
   - Menonaktifkan paket (`is_active = false`) **HANYA menutup pendaftaran/pilihan baru**. Pelanggan lama tetap aktif dengan badge **Legacy**, dilindungi `ON DELETE RESTRICT`, dan riwayat pembayaran menyimpan `plan_name_snapshot` permanen.
3. **Default Siklus Hidup & Predikat Murni MC/DC (`lib/subscriptionHelper.ts`):**
   - Default Owner baru: **Trial 30 hari** + **Grace Period 7 hari** (`ensureOwnerTrialSubscription()` di `POST /api/business` dan `GET /api/billing/status`).
   - Dilarang menduplikasi logika boolean redirect/banner di komponen UI. Selalu gunakan predikat murni dari `lib/subscriptionHelper.ts`:
     - `evaluateSubscriptionState(sub, now)`
     - `shouldRedirectToBillingPayment(input)` — **WAJIB** `subscriptionVerified === true`, `!isOffline`, `!isSuperadmin`, `!isBillingExemptPath(pathname)`.
     - `shouldShowGracePeriodBanner(input)` — **WAJIB** `subscriptionVerified === true`, `!isSuperadmin`, saling eksklusif dengan redirect.
     - `computePaymentRenewalWindow(...)` — menyambung dari `existingEndsAt` bila status `active` masih berlaku di masa depan (0 hari hangus).
     - `parseNonNegativeInt(val, fallback)` — wajib dipakai agar nilai eksplisit `0` hari tidak tertimpa operator `||`.
4. **Zero-Disruption & Anti-Lockout:**
   - **Pre-Migration Safety:** Seluruh query tabel langganan wajib menangani `isMissingSubscriptionTablesError(err)` secara anggun (`hasRecord: false`) agar deploy kode sebelum migrasi SQL tidak mengganggu user aktif.
   - **Superadmin & Stafnya:** Baik Platform Superadmin (`isPlatformSuperadmin(userEmail)`) maupun staf di toko milik Platform Superadmin (`ownerIsSuperadmin`) tidak pernah terkena banner masa tenggang atau redirect `/billing`.
   - **Strict Cache Namespacing & Stability:** Cache `su_cached_subscription` disimpan dalam format `{ userId, businessId, evaluated }` dan dibersihkan otomatis saat ganti akun/bisnis/logout. Fungsi `refreshSubscription` di `UserContext.tsx` wajib stabil via `useCallback` + `activeBusinessRef` (anti *infinite re-fetch loop* di `/billing`).
   - **Service Worker Exclusion:** `/billing` wajib tetap berada di `EXCLUDED_PATH_PREFIXES` pada `public/sw.js`.
5. **Append-Only Payment Ledger & High-Cardinality Safety:**
   - `POST /api/platform/subscription-payments` wajib mengecek duplikasi `external_ref` (`409 Conflict`) **sebelum** meng-upsert `user_subscriptions`.
   - Dilarang melakukan `DELETE` pada `subscription_payments` — gunakan `PATCH` (`status = 'voided' | 'refunded'`).
   - Query list/agregasi di `/api/platform/plans`, `/api/platform/subscriptions`, dan `/api/platform/subscription-payments` wajib menggunakan `fetchAllSupabaseRows` dan `.select('*')` pada `public.profiles` (dilarang menyebut `profiles.created_at` secara eksplisit).

---

## 2. Peta Berkas Utama

| Berkas | Fungsi |
| :--- | :--- |
| `supabase/migrations/20261228100000_create_user_subscriptions.sql` | Tabel `subscription_plans`, `user_subscriptions`, `subscription_payments`, RLS, seed awal (`ON CONFLICT DO NOTHING`), dan backfill aman mulai `now()`. |
| `lib/subscriptionHelper.ts` | Single Source of Truth: `evaluateSubscriptionState`, `ensureOwnerTrialSubscription`, `shouldRedirectToBillingPayment`, `shouldShowGracePeriodBanner`, `computePaymentRenewalWindow`, `parseNonNegativeInt`. |
| `app/api/billing/status/route.ts` | Endpoint status langganan user/owner aktif (`preferredRegion = 'sin1'`), katalog paket aktif, & riwayat pembayaran khusus Owner. |
| `app/api/platform/plans/route.ts` | CRUD paket custom Superadmin + hitung subscriber aktif/legacy per paket. |
| `app/api/platform/subscriptions/route.ts` | Manajemen status, paket, & masa berlaku per User Owner di `/platform-admin`. |
| `app/api/platform/subscription-payments/route.ts` | Pencatatan pembayaran 1-klik (idempotent `external_ref` + auto-aktivasi/perpanjang) & void append-only. |
| `app/platform-admin/components/SubscriptionManagementTab.tsx` | UI tab **💳 Paket & Langganan** di `/platform-admin` (3 sub-tab + 3 modal dengan `prevIsOpenRef` & `useModalBackHandler`). |
| `app/billing/page.tsx` | Halaman pembayaran & status paket; konfirmasi sementara via email `alamandatoko@gmail.com` (`NEXT_PUBLIC_BILLING_EMAIL`) + tampilan info khusus Staf. |

---

## 3. Pengingat Roadmap Tahap 2 (Affiliate) & Tahap 3 (Payment Gateway / Feature Gating)

- **Tahap 2 — Fitur Affiliate:**
  - Gunakan **1 akun auth sama** (`auth.users` + `profiles`) + tabel domain terpisah di level platform terikat `profile_id`.
  - **Aturan terkunci:** Hanya **Owner (`isOwner`)**, **Pendaftar Baru**, atau **Pure Affiliator** (bypass `BusinessOnboarding` di `/affiliate`); **Staf (`!isOwner && hasStaffAssignment`) diblokir total 3 lapis**.
  - **Langsung aktif (*auto-approve*)**, **Skema Komisi Custom** (master skema `percentage`/`fixed`/`tiered` + override per affiliator + snapshot immutable), **berlaku selamanya (*lifetime recurring*)**, dan dipicu langsung oleh pembayaran `status = 'paid'` pada `public.subscription_payments`.
- **Tahap 3 — Payment Gateway & Feature Gating:**
  - Webhook Xendit / Midtrans / Mayar menulis langsung ke `subscription_payments` memakai `external_ref` unik untuk memicu perpanjangan langganan + komisi affiliate secara otomatis.
  - Batasan fitur/hak akses per paket (`subscription_plans`) dibangun pada tahap ini tanpa mengubah mekanisme grandfathering.

Untuk rincian desain, matriks MC/DC, dan alasan arsitektur, baca [knowledge user-bound subscription & grandfathering](../../knowledge/user-bound-subscription-and-grandfathering.md).
