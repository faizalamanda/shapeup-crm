---
name: unified-contacts
description: Arsitektur Unified Contacts Co-Existence (public.contacts berdampingan dengan customers & suppliers via Bidirectional ACID Triggers), Audit Paritas (v_contact_parity_audit), Standar RBAC & 5 Pagar Pengaman Fase 2, Fast-Track Switchover Fase 3 (Updatable Compatibility Views), serta Pengingat Wajib Roadmap Fase 2 & Fase 3. Wajib dibaca sebelum memodifikasi modul pelanggan, pemasok, atau kontak.
---

# Unified Contacts Co-Existence Architecture

Dokumen skill ini menetapkan standar arsitektur dan aturan pengembangan modul **Unified Contacts (`public.contacts`, `/contacts`, `/api/contacts/*`, serta jembatan koeksistensi `public.customers` & `public.suppliers`)** di ShapeUp CRM.

---

## 0. SOP Wajib & Pengingat Roadmap (WAJIB DIINGATKAN SAAT SESI BERIKUTNYA)

1. **Knowledge-First:** Wajib baca seluruh rujukan berikut sebelum merancang atau mengubah kode:
   - [unified-contacts-coexistence.md](file:///home/faiz-jazuli/shapeup-crm/.agents/knowledge/unified-contacts-coexistence.md)
   - [high-cardinality-data/SKILL.md](file:///home/faiz-jazuli/shapeup-crm/.agents/skills/high-cardinality-data/SKILL.md)
   - [api-modules/SKILL.md](file:///home/faiz-jazuli/shapeup-crm/.agents/skills/api-modules/SKILL.md)
   - [page-layout-ux/SKILL.md](file:///home/faiz-jazuli/shapeup-crm/.agents/skills/page-layout-ux/SKILL.md)
   - [mobile-modal-ux/SKILL.md](file:///home/faiz-jazuli/shapeup-crm/.agents/skills/mobile-modal-ux/SKILL.md)

> [!IMPORTANT]
> **Pengingat Wajib Sesi Berikutnya (Saat Menyentuh Customers, Suppliers, atau Contacts):**
> Setiap kali user kembali membahas atau ingin melanjutkan modul kontak/pelanggan/pemasok, asisten AI **WAJIB mengingatkan**:
> 1. **Status Fase 1 & 1.5 (Sudah Aktif & Lulus Soak Test 24 Jam):** Migrasi [20261208000000_create_unified_contacts_coexistence.sql](file:///home/faiz-jazuli/shapeup-crm/supabase/migrations/20261208000000_create_unified_contacts_coexistence.sql) dan [20261208143000_add_tax_id_coexistence_sync.sql](file:///home/faiz-jazuli/shapeup-crm/supabase/migrations/20261208143000_add_tax_id_coexistence_sync.sql) sudah terpasang dan lulus audit paritas `v_contact_parity_audit` (`0` mismatch pada 2026-12-07 & 2026-12-08).
> 2. **Status Fase 2 (Selesai Diimplementasikan & Diaudit — Canary Beta 2026-12-08):**
>    - Menu **`Kontak (Beta)`** (`/contacts`) aktif berdampingan dengan `Customers` & `Pemasok`, diproteksi di `middleware.ts`, serta sementara dibatasi untuk **Owner & Admin** via `CONTACTS_BETA_OWNER_ADMIN_ONLY = true` di [lib/permissions.ts](file:///home/faiz-jazuli/shapeup-crm/lib/permissions.ts).
>    - Backend (`lib/contactHelper.ts`, `/api/contacts/**`), Store (`lib/contactDirectoryStore.ts` + Dual-Cache Bridge), dan UI (`/contacts`, `ContactFormModal`, `ContactDetailModal`, `ContactSelectCombobox`) telah lulus audit & `tsc --noEmit`.
> 3. **Checklist Sesi Berikutnya (Yang Perlu Dicek & Ditanyakan ke User):**
>    - **Unifikasi Field Universal ala Odoo (`res.partner`) — Prioritas Fix NPWP (`tax_id`) di `/contacts`:**
>      - Catatan User (2026-12-08): Pelanggan juga wajib bisa punya NPWP (`tax_id` sudah ada di `customers`, `suppliers`, & `contacts` sejak Fase 1.5, namun di `/contacts` saat ini `tax_id` masih tersembunyi di balik `is_vendor`).
>      - **Tindak lanjut:** Pindahkan `tax_id` (NPWP/NIK) ke identitas inti **semua kontak** di `ContactFormModal.tsx`, `ContactDetailModal.tsx`, `app/contacts/page.tsx`, `POST /api/contacts` (jangan paksa `null` saat `is_vendor = false`), `PATCH /api/contacts/[id]`, dan `maskVendorFields()` di `lib/contactHelper.ts`.
>      - **Evaluasi sekalian:** Samakan field profil dasar ala Odoo (`res.partner`) termasuk `bank_accounts` universal (rekening refund Pelanggan & transfer Pemasok), sehingga tab Sales vs Purchase hanya memisahkan konfigurasi transaksi (Tier/Limit Kredit/Marketplace vs Termin/Akun AP).
>    - **Cek Uji Coba & Paritas Pasca-Fase 2:** Pastikan hasil `SELECT * FROM public.v_contact_parity_audit WHERE NOT is_100_percent_synced;` tetap **0 baris** setelah penggunaan nyata `/contacts`.
>    - **Graduasi Canary Beta → Staf:** Tanyakan apakah sudah siap mengubah `CONTACTS_BETA_OWNER_ADMIN_ONLY = false` di [lib/permissions.ts](file:///home/faiz-jazuli/shapeup-crm/lib/permissions.ts) (dan menghapus label `(Beta)` di `app/layout.tsx`) agar staf dapat mengakses `/contacts` sesuai RBAC granular.
>    - **Roadmap Fase 3 (Fast-Track Switchover & B2B PIC):** Setelah masa soak test **3–7 hari** trafik nyata tetap `0 mismatch`:
>      - Pindahkan **2 file `.upsert()`** (`lib/integrations/accurate/syncService.ts` dan `app/api/webhook/woo/process-queue/route.ts`) agar menembak `public.contacts`.
>      - Re-point seluruh Foreign Key (`orders`, `loyalty`, `waba`, `kirimdev`, `purchases`) ke `contacts(id)`.
>      - Ganti tabel fisik `customers` & `suppliers` menjadi **Updatable Compatibility Views** (`WITH (security_invoker = true)` + `INSTEAD OF` triggers), sambungkan `expenses.contact_id` & `ContactSelectCombobox` di `/purchases` & `/expenses`, lalu aktifkan UI hirarki B2B **Perusahaan → PIC (`parent_contact_id`)** dengan fleksibilitas 1 nomor WA lintas PT.

---

## 1. Invarian Database Fase 1 (Zero Tolerance)

1. **Guard Anti-Loop Wajib Session Flag (DILARANG `pg_trigger_depth()`):**
   - Seluruh fungsi sinkronisasi 2-arah wajib memakai *transaction-local flag* `current_setting('shapeup.contact_sync_active', true)` dengan reset eksplisit `'0'` di akhir blok **dan** di blok `EXCEPTION` (bukan `pg_trigger_depth()` yang rentan gagal pada batch upsert maupun nested trigger).
2. **Proteksi Constraint Legacy `customers`:**
   - **DILARANG** menghapus `UNIQUE (business_id, phone)` pada `public.customers` selama Fase 1–2, karena masih dipakai langsung oleh `.upsert(..., { onConflict: 'business_id, phone' })` di `syncService.ts` dan `woo/process-queue/route.ts`.
3. **Relaksasi `suppliers` & Relasi 1:1:**
   - Constraint `suppliers_business_id_name_key` telah dihapus (nama sama seperti beberapa `"Budi"` diperbolehkan menjadi Pemasok).
   - Index `uq_suppliers_biz_customer` (atau fallback non-unik jika ada duplikat historis) menjaga relasi `customer_id` 1:1.
4. **Normalisasi Telepon Wajib `NULL` jika Kosong:**
   - Selalu gunakan `public.normalize_phone_id()` di SQL dan `normalizePhoneCanonical()` di TypeScript (`08...` $\to$ `628...`). Nomor kosong wajib disimpan sebagai **`NULL`**, **DILARANG** string kosong `''`.
5. **Proteksi Deaktivasi Peran (`ERRCODE = '23503'`):**
   - Jika kontak sudah memiliki referensi di `orders`, `purchases`, `customer_points`, `loyalty_transactions`, `waba_conversations`, atau `kirimdev_conversations`, menonaktifkan peran `is_customer` / `is_vendor` wajib ditolak (`23503`) untuk mencegah `ON DELETE CASCADE` dan menjaga paritas — arahkan pengguna ke soft-archive (`archived_at`).
6. **Multi-Tenant RLS & View Security:**
   - Tabel `public.contacts` wajib memakai RLS union (`owner_id` $\cup$ `business_staff` $\cup$ `active_business_id`).
   - Semua view (termasuk `v_contact_parity_audit`) wajib menyertakan `WITH (security_invoker = true)`.
7. **Standar Kolom `tax_id` (NPWP) Co-Existence:**
   - Kolom `tax_id text` ada di ketiga tabel (`contacts`, `customers`, `suppliers`), selalu dinormalisasi dengan `NULLIF(BTRIM(tax_id), '')` (termasuk di `fn_contacts_before_write`), tanpa validasi regex kaku 15 digit agar kompatibel dengan NPWP 15 digit lama maupun NPWP 16 digit/NIK (Coretax DJP).
   - Saat *late-linking* supplier ↔ customer, gunakan `COALESCE(v_tax_id, v_prev_tax_id, tax_id)` agar NPWP eksisting tidak tertimpa `NULL`; saat edit supplier yang sudah tertaut (`OLD.customer_id = NEW.customer_id`), nilai `v_tax_id` langsung menimpa agar pengguna dapat mengedit/menghapus NPWP.
   - API `/api/suppliers` wajib menerapkan *undefined-overwrite guard* (hanya memutasi `tax_id` bila `tax_id !== undefined`) dan *dual-cache invalidation* (`invalidateCustomerCache()` + `notifyCustomerDirectoryUpdate()`) jika terkait dengan `customer_id`.
   - `v_contact_parity_audit` ikut memeriksa kesesuaian `tax_id` di `mis_c` dan `mis_s`.

---

## 2. Standar Implementasi Fase 2 (5 Pagar Pengaman & Kepatuhan Skill)

Saat membangun `/contacts` dan `/api/contacts/**`:

1. **Canary Access (*Beta Rollout*) & Edge Middleware:**
   - Default aman saat rilis awal: menu **`Kontak (Beta)`** (`/contacts`) dikunci khusus **Owner & Admin** via `CONTACTS_BETA_OWNER_ADMIN_ONLY = true` di `lib/permissions.ts` selama uji coba sebelum dibuka ke staf sesuai RBAC granular.
   - Rute `/contacts` wajib terdaftar di `isProtectedRoute` pada `middleware.ts`.
2. **Clearable Merge-Safe `metadata` & `address_data`:**
   - `PATCH /api/contacts/[id]` menggabungkan `metadata` secara aman dengan tetap mendukung penghapusan key spesifik yang dikirim bernilai `null` (`notes`, `company`, `job_title`, `lead_source`) dan pembaruan penuh `marketplace_profiles` via `replace_marketplace_profiles: true`, tanpa menyentuh key metadata internal lain (`is_guest`, integrasi).
3. **Archive-Over-Delete di UI Fase 2:**
   - UI `/contacts` hanya menyediakan aksi **Arsipkan (`archived_at`)** & Pulihkan, tanpa endpoint `DELETE` maupun tombol *Hard Delete*.
4. **Ringkasan 360° Anti-Truncate & Penanganan Duplikat `23505`:**
   - Kalkulasi LTV/AR/AP pada `GET /api/contacts/[id]?with_summary=1` wajib memakai `fetchAllSupabaseRows()` + tie-breaker `(date/order_date DESC, id DESC)` (dilarang `.limit(100)`), serta `escapeIlikePattern()` sebelum `.ilike('vendor_name', ...)`.
   - `POST`, `PATCH`, dan `/promote` wajib menangkap PostgreSQL error `23505` sebagai HTTP `409` berbahasa Indonesia; pada `PATCH`, cek duplikat HP hanya memblokir keras jika `nextIsCustomer === true` dan dipakai Pelanggan lain (`is_customer = true`). Dialog duplikat menyembunyikan tombol *"Tetap Buat Terpisah"* ketika `isCustomer && duplicateConflict.is_customer`.
5. **Dual-Cache Bridge 0ms (`high-cardinality-data`):**
   - `lib/contactHelper.ts` & `lib/contactDirectoryStore.ts` wajib memakai *Chunked Range Fetching* dengan tie-breaker `.order('name').order('id')`, L0/L1/L2 cache **role-scoped** (`su_contact_dir_v1_${businessId}_${role}` dengan Quota Guard > 500 baris), DOM Windowing (`MAX_VISIBLE_ITEMS = 50`), pencarian HP simetris `08` $\leftrightarrow$ `628`, serta pembersihan `su_contact_dir_v1_` & `cache_suppliers_` di `UserContext.tsx` saat `handleSwitchBusiness`.
   - Setiap mutasi di `/contacts` wajib menyiarkan update ke `notifyContactDirectoryUpdate()` **dan** menjembatani ke `notifyCustomerDirectoryUpdate()` (jika `is_customer`) serta `invalidateSuppliersCache()` (jika `is_vendor`).
6. **RBAC Granular & Standar UX (`page-layout-ux` & `mobile-modal-ux`):**
   - Pisahkan `canAccessCustomerContacts()` vs `canAccessVendorContacts()` di `lib/permissions.ts` dan terapkan *defense-in-depth* di UI maupun API `/api/contacts/**` (masking data transaksi sensitif vendor seperti `purchases`, `expenses`, total AP, `default_ap_account_id`, dan `bank_accounts` khusus vendor dari staf yang hanya memiliki akses pelanggan; sedangkan `tax_id`/NPWP diperlakukan sebagai identitas pajak universal).
   - Halaman `/contacts` wajib memakai `PageLayout` (`width="xl"`), `min-w-0`, `flex-wrap`, 2-row toolbar, dan kartu KPI `xl:grid-cols-4` (`tabular-nums truncate`).
   - Modal form & detail 360° wajib memakai `FullScreenModal`, unconditional hooks di puncak komponen, `prevIsOpenRef` *one-time transition guard*, dan `useModalBackHandler` pada setiap sub-modal.

