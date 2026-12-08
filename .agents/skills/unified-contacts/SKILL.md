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
> **Pengingat Wajib Besok / Sesi Berikutnya (Saat Menyentuh Customers, Suppliers, atau Contacts):**
> Setiap kali user kembali membahas atau ingin melanjutkan modul kontak/pelanggan/pemasok, asisten AI **WAJIB mengingatkan**:
> 1. **Status Fase 1 (Sudah Aktif):** Migrasi [20261208000000_create_unified_contacts_coexistence.sql](file:///home/faiz-jazuli/shapeup-crm/supabase/migrations/20261208000000_create_unified_contacts_coexistence.sql) sudah diterapkan di database dan lulus verifikasi awal `v_contact_parity_audit` (`0` baris mismatch pada 2026-12-07), serta telah dilengkapi ekstensi **Fase 1.5** melalui [20261208143000_add_tax_id_coexistence_sync.sql](file:///home/faiz-jazuli/shapeup-crm/supabase/migrations/20261208143000_add_tax_id_coexistence_sync.sql) untuk kolom `tax_id` (NPWP) di `customers` & `suppliers` + sinkronisasi 2-arah ke `contacts.tax_id` + audit paritas `tax_id`.
> 2. **Cek Soak Test 24 Jam Dulu Sebelum Mulai Fase 2:** Jalankan ulang query audit paritas:
>    ```sql
>    SELECT * FROM public.v_contact_parity_audit WHERE NOT is_100_percent_synced;
>    ```
>    Pastikan hasilnya tetap **0 baris (kosong)** setelah trafik operasional nyata berjalan.
> 3. **Lanjut Fase 2 (Unified Contacts Hub Berdampingan):** Bangun `lib/contactHelper.ts`, `lib/contactDirectoryStore.ts`, `/api/contacts/**`, serta halaman & menu `/contacts` dengan **5 pagar pengaman** dan keputusan produk yang sudah disetujui:
>    - Menu sidebar **`Kontak`** dipasang **terpisah/berdampingan dulu** (JANGAN langsung menghapus/menggantikan menu `Customers` & `Pemasok`).
>    - Pemasok diperbolehkan memiliki **nama yang sama** (`suppliers_business_id_name_key` sudah dihapus).
> 4. **Roadmap Fase 3 (Fast-Track Switchover ke 1 Tabel Fisik):** Setelah masa soak test **3–7 hari** trafik nyata tetap `0 mismatch`:
>    - Pindahkan **2 file `.upsert()`** (`lib/integrations/accurate/syncService.ts` dan `app/api/webhook/woo/process-queue/route.ts`) agar menembak `public.contacts`.
>    - Re-point seluruh Foreign Key (`orders`, `loyalty`, `waba`, `kirimdev`, `purchases`) ke `contacts(id)`.
>    - Ganti tabel fisik `customers` & `suppliers` menjadi **Updatable Compatibility Views** (`WITH (security_invoker = true)` + `INSTEAD OF` triggers), lalu hentikan trigger dual-sync.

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

1. **Canary Access (*Beta Rollout*):**
   - Opsi default aman: tampilkan menu **`Kontak (Beta)`** (`/contacts`) terlebih dahulu khusus untuk **Owner & Admin** (`role === 'admin' || permissions.includes('full_access')`) selama masa uji coba sebelum dibuka ke staf sesuai RBAC.
2. **Merge-Safe `metadata` & `address_data`:**
   - `PATCH /api/contacts/[id]` **wajib menggabungkan** `metadata` (`{ ...(existing.metadata || {}), ...incoming }`) agar `marketplace_profiles`, `tags`, dan atribut CRM lama tidak pernah terhapus oleh trigger 2-arah.
3. **Archive-Over-Delete di UI Fase 2:**
   - UI `/contacts` hanya menyediakan aksi **Arsipkan (`archived_at`)**, tanpa tombol *Hard Delete*.
4. **Dual-Cache Bridge 0ms (`high-cardinality-data`):**
   - `lib/contactHelper.ts` & `lib/contactDirectoryStore.ts` wajib memakai *Chunked Range Fetching* dengan tie-breaker `.order('name').order('id')`, L0/L1/L2 cache **role-scoped** (`su_contact_dir_v1_${businessId}_${role}` dengan Quota Guard > 500 baris), DOM Windowing (`MAX_VISIBLE_ITEMS = 50`), pencarian HP simetris `08` $\leftrightarrow$ `628`, serta pembersihan `su_contact_dir_v1_` di `UserContext.tsx` saat `handleSwitchBusiness`.
   - Setiap mutasi di `/contacts` wajib menyiarkan update ke `notifyContactDirectoryUpdate()` **dan** menjembatani ke `notifyCustomerDirectoryUpdate()` (jika `is_customer`) serta `invalidateSuppliersCache()` (jika `is_vendor`).
5. **RBAC Granular & Standar UX (`page-layout-ux` & `mobile-modal-ux`):**
   - Pisahkan `canAccessCustomerContacts()` vs `canAccessVendorContacts()` di `lib/permissions.ts` dan terapkan *defense-in-depth* di UI maupun API `/api/contacts/**` (masking field sensitif vendor `bank_accounts`, `tax_id`, `purchases`, dan total AP dari staf yang hanya memiliki akses pelanggan).
   - Halaman `/contacts` wajib memakai `PageLayout` (`width="xl"`), `min-w-0`, `flex-wrap`, 2-row toolbar, dan kartu KPI `xl:grid-cols-4` (`tabular-nums truncate`).
   - Modal form & detail 360° wajib memakai `FullScreenModal`, unconditional hooks di puncak komponen, `prevIsOpenRef` *one-time transition guard*, dan `useModalBackHandler` pada setiap sub-modal.

