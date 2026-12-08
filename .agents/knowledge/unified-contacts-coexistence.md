# Jurnal Arsitektur & Basis Pengetahuan: *Unified Contacts Co-Existence (`public.contacts` ↔ `customers` & `suppliers`)*

Dokumen ini mencatat hasil analisis arsitektur, perbandingan SaaS, landasan jurnal akademik, desain Fase 1 yang sudah terpasang, keputusan produk yang disetujui, serta blueprint Fase 2 & Fase 3 (**Fast-Track Switchover**) untuk menyatukan data kontak Pelanggan dan Pemasok/Vendor di ShapeUp CRM tanpa *downtime* dan tanpa regresi.

---

## 1. Latar Belakang & Audit Awal Codebase

Sebelum migrasi Fase 1, entitas kontak di ShapeUp CRM terfragmentasi di tiga tempat dengan kapabilitas yang timpang:

1. **`public.customers`:** Kaya fitur (`address_data` JSONB, `metadata.marketplace_profiles`, loyalty points, store credit/RMA, WABA/kirim.dev inbox, 3-tier cache `customerDirectoryStore.ts`), namun terikat ke **35+ file, FK, dan RPC analitik** (`orders`, `get_customers_report_metrics`, `get_customer_retention_metrics`, `preview_marketing_audience`, dll.).
2. **`public.suppliers`:** Skema sangat minimal (`name`, `email`, `phone`, `address`, `customer_id`), memiliki constraint ketat `UNIQUE(business_id, name)`, belum punya NPWP/bank/termin/metadata, dan belum menerapkan DOM windowing di `SupplierSelectCombobox.tsx`.
3. **`public.expenses`:** Hanya menyimpan teks bebas `vendor_name text` (belum berelasi FK), sehingga perubahan nama vendor memecah riwayat pengeluaran, dan `v_all_payments` terpaksa melakukan `LEFT JOIN customers`, `LEFT JOIN suppliers`, dan fallback `e.vendor_name`.

---

## 2. Benchmark SaaS & Landasan Jurnal Akademik

### 2.1 Perbandingan Pola SaaS Industri
- **Mekari Jurnal.id:** 1 entitas `Kontak` dengan multi-tipe (*Pelanggan, Supplier, Lainnya*) + NPWP/Bank/AR-AP + kartu Piutang & Hutang sekaligus. Sangat intuitif untuk bisnis Indonesia.
- **Xero:** 1 tabel `Contacts` dengan **auto-role promotion** (`IsCustomer` / `IsSupplier` aktif otomatis saat dipakai di transaksi).
- **Odoo (`res.partner`):** Universal party model dengan hirarki Perusahaan $\to$ PIC (`parent_id`) dan pemisahan filter kontekstual per modul.
- **QuickBooks Online / Accurate Online:** Tabel terpisah ketat — memicu duplikasi nama dan tidak mendukung *contra/netting* AR vs AP.

### 2.2 Landasan Jurnal Akademik (*Zero-Downtime Schema Evolution*)
Untuk menyatukan dua tabel tanpa mengubah aplikasi lama secara *big-bang*, ShapeUp CRM mengadopsi kombinasi empat referensi akademik utama:
1. **Multi-Schema-Version Coexistence (`InVerDa` & `BiDEL`):**
   - Kai Herrmann, Hannes Voigt, Torben Bach Pedersen, & Wolfgang Lehner, *"Multi-schema-version data management: data independence in the twenty-first century"*, **The VLDB Journal**, Vol. 27, pp. 547–571, 2018 (DOI: `10.1007/s00778-018-0508-7`; didahului **ACM SIGMOD 2017** & **IEEE ICDE 2016**).
   - Memisahkan *logical schema* (skema lama $V_1$ vs skema baru $V_2$) dari penyimpanan fisik menggunakan *bidirectional delta code* (views + triggers) sehingga kedua versi berjalan paralel dan sinkron seketika.
2. **Zero-Downtime SQL Evolution & Mixed-State Handling (`QuantumDB`):**
   - Michael de Jong, Arie van Deursen, & Anthony Cleve, *"Zero-Downtime SQL Database Schema Evolution for Continuous Deployment"*, **IEEE/ACM ICSE-SEIP 2017**.
   - Memecahkan *mixed-state problem* via *ghost/shadow tables* dan sinkronisasi trigger *online* tanpa *blocking lock*.
3. **Schema Modification Operator `MERGE TABLE` (`PRISM / PRISM++`):**
   - Carlo A. Curino, Hyun J. Moon, & Carlo Zaniolo, *"Graceful Database Schema Evolution: the PRISM Workbench"*, **PVLDB 2008**.
4. **Engine-Level Online Evolution (`Tesseract`, PVLDB 2023) & *Transition Period / Encapsulate Table with View*:**
   - Scott W. Ambler & Pramod J. Sadalage, *"Refactoring Databases: Evolutionary Database Design"*, Addison-Wesley, 2006.

---

## 3. Arsitektur Fase 1 (Sudah Terpasang & Terverifikasi 2026-12-07)

File migrasi: [20261208000000_create_unified_contacts_coexistence.sql](file:///home/faiz-jazuli/shapeup-crm/supabase/migrations/20261208000000_create_unified_contacts_coexistence.sql)

### 3.1 Desain Skema `public.contacts` & Strategi UUID
- **Identitas Stabil:** `customers` masuk dengan `contacts.id = customers.id` (`legacy_customer_id = c.id`); `suppliers` bertaut (`customer_id IS NOT NULL`) melebur ke baris customer (`is_vendor = true, legacy_supplier_id = s.id`); `suppliers` mandiri (`customer_id IS NULL`) masuk dengan `contacts.id = suppliers.id` (`is_customer = false, is_vendor = true, legacy_supplier_id = s.id`).
- **Role-Scoped Partial Indexes:** `idx_contacts_biz_customer`, `idx_contacts_biz_vendor`, `idx_contacts_biz_all_active` semuanya menggunakan urutan `(business_id, name, id)` sebagai *deterministic tie-breaker* sesuai standar `high-cardinality-data`.
- **Relaksasi Aman `suppliers`:** `suppliers_business_id_name_key` dihapus dan diganti index reguler `idx_suppliers_biz_name` (mengizinkan banyak kontak bernama sama seperti `"Budi"`), plus conditional unique index `uq_suppliers_biz_customer`.

### 3.2 Empat Hardening Kritis yang Diterapkan di Fase 1
1. **Proteksi `UNIQUE(business_id, phone)` pada `customers`:**
   - `normalize_phone_id()` selalu mengembalikan `NULL` untuk nilai kosong (tidak pernah `''`).
   - Backfill Step B mempertahankan `c.phone` eksisting yang sudah non-null agar tidak bentrok `23505` antara varian `08...` dan `628...`.
2. **Guard Anti-Infinite-Loop *Transaction-Local* (`shapeup.contact_sync_active`):**
   - Tidak memakai `pg_trigger_depth()` (yang dapat salah berhenti pada batch upsert atau nested trigger); selalu di-reset ke `'0'` di akhir blok dan di `EXCEPTION`.
   - Pembacaan timestamp `customers` memakai `to_jsonb(c)` karena `customers.updated_at` tidak dijamin ada di skema lama.
3. **Penanganan Dual-Role & Deaktivasi Aman (`fn_contacts_before_write` & `fn_sync_contact_to_legacy`):**
   - Kontak baru Dual-Role yang dibuat langsung di `contacts` otomatis mendapat `legacy_supplier_id = gen_random_uuid()` tersendiri agar tidak bentrok UUID bila suatu saat dipisah (*unlink*).
   - Menonaktifkan peran (`true -> false`) memblokir dengan `ERRCODE = '23503'` jika sudah punya transaksi (`orders`, `purchases`, `customer_points`, `loyalty_transactions`, `waba_conversations`, `kirimdev_conversations`), mencegah `ON DELETE CASCADE` yang merusak data historis.
4. **Hardening `fn_sync_supplier_to_contact`:**
   - Variabel skalar `v_prev_tax_id`, `v_prev_terms`, `v_prev_banks`, `v_prev_ap_acc` mencegah error PL/pgSQL *record not assigned* saat *late-linking*.
   - `v_phone_safe` dihitung sebelum update; hasil gabungan (`RETURNING`) diselaraskan kembali ke `public.suppliers` agar ketiga tabel langsung 100% identik; manual unlink mengecek tabrakan ID sebelum menyisipkan baris vendor mandiri.

### 3.3 Status Audit Awal (2026-12-07)
- `SELECT * FROM public.v_contact_parity_audit WHERE NOT is_100_percent_synced;` mengembalikan **`Success. No rows returned` (`0` baris mismatch)**.

### 3.4 Ekstensi Fase 1.5: *Native Column Co-Existence* `tax_id` (NPWP) (2026-12-08)
Agar pengguna dapat langsung menginput dan mencari NPWP sebelum Fase 2 (`/contacts`) selesai tanpa membuat sumber kebenaran ganda:
- **Migrasi SQL:** [20261208143000_add_tax_id_coexistence_sync.sql](file:///home/faiz-jazuli/shapeup-crm/supabase/migrations/20261208143000_add_tax_id_coexistence_sync.sql) menambahkan `tax_id text` ke `public.customers` dan `public.suppliers`, menjalankan backfill idempoten dari `contacts.tax_id`, menambahkan normalisasi `NULLIF(BTRIM(NEW.tax_id), '')` di `fn_contacts_before_write()`, menyinkronkan `tax_id` secara 2-arah pada `fn_sync_contact_to_legacy`, `fn_sync_customer_to_contact`, dan `fn_sync_supplier_to_contact` (mendukung *late-linking*, edit/hapus pada record tertaut, dan *manual unlink*), serta memperluas `v_contact_parity_audit` untuk ikut memeriksa ketidakcocokan `tax_id`.
- **Standar Format & Hardening Aplikasi:**
  - Format `tax_id` disimpan bebas format (di-trim, `NULL` jika kosong) untuk mendukung NPWP 15 digit lama maupun NPWP 16 digit/NIK Coretax DJP.
  - **Pre-Migration Zero-Downtime Fallback:** `lib/customerHelper.ts` (`isMissingTaxIdColumnError()` + `CUSTOMER_SELECT_COLS_LEGACY`), `app/api/customers/route.ts`, `app/api/customers/[id]/route.ts`, dan `app/api/suppliers/route.ts` memiliki fallback aman bila kolom `tax_id` belum aktif, serta mengembalikan HTTP `503` bila NPWP diisi sebelum migrasi dijalankan.
  - **Undefined-Overwrite Guard & Dual-Cache Bridge:** `app/api/suppliers/route.ts` hanya memutasi `tax_id` ketika `tax_id !== undefined` (agar caller lama `/expenses/new` dan `/expenses/edit/[id]` tidak menimpa NPWP menjadi `null`), memanggil `invalidateCustomerCache()` di server, dan `app/suppliers/page.tsx` memanggil `invalidateSuppliersCache()` + `notifyCustomerDirectoryUpdate(undefined, 'invalidate', activeBizId)` bila pemasok tertaut ke pelanggan.
  - **L2 Cache & Modal Guard:** `lib/customerDirectoryStore.ts` menjaga `tax_id` di fallback *ultra-compact* L2, `components/QuickAddSupplierModal.tsx` memakai `prevIsOpenRef` (*One-Time Transition Guard*), dan UI input/pencarian/tampilan NPWP aktif di `/suppliers`, `QuickAddSupplierModal`, `CustomerForm`, serta `CustomerDetail`.
- **Kesiapan Fase 3:** Karena nama kolom `tax_id` sudah seragam di ketiga tabel, saat Fase 3 mengubah `customers` dan `suppliers` menjadi *Updatable Compatibility Views*, `tax_id` langsung memetakan 1:1 ke `contacts.tax_id` tanpa migrasi ulang.

---

## 4. Keputusan Produk yang Disetujui & Blueprint Fase 2

### 4.1 Keputusan User (Terkunci)
1. **Nama Pemasok Kembar Diperbolehkan:** Constraint `UNIQUE(business_id, name)` pada `suppliers` resmi dicabut.
2. **Navigasi Fase 2 Terpisah/Berdampingan Dulu:** Menu baru **`Kontak`** (`/contacts`) ditambahkan **berdampingan** dengan `Customers` (`/customers`) dan `Pemasok` (`/suppliers`) — **JANGAN** langsung menggantikan atau menghapus menu lama selama masa transisi.
3. **Soak Test Dulu:** Biarkan Fase 1 berjalan di produksi (setidaknya 24 jam hingga 3–7 hari) sebelum Fase 2/3 dijalankan.

### 4.2 Spesifikasi Fase 2 (Unified Contacts Hub)
- **Backend (`lib/contactHelper.ts` + `/api/contacts/**`):**
  - `GET /api/contacts?role=all|customer|vendor|dual&search=...&include_id=...&include_archived=0|1` memakai `getApiContext({ req })` dan `fetchAllSupabaseRows` + L0 cache per `${businessId}:${role}`.
  - `POST /api/contacts`: validasi JSON, `isUuid()`, normalisasi HP, dan *soft duplicate check* (HTTP `409` dengan `existing_contact` jika HP sudah ada di role lain).
  - `PATCH /api/contacts/[id]`: **merge-safe** pada `metadata` dan `address_data` agar atribut CRM tidak terhapus oleh trigger sinkronisasi.
  - `POST /api/contacts/[id]/promote`: 1-klik mengaktifkan peran `is_vendor` atau `is_customer`.
  - `GET /api/contacts/[id]?with_summary=1`: query paralel (`Promise.all`) AR (`orders`), AP (`purchases` + `expenses`), dan **Net Position (`AR - AP`)**, difilter sesuai RBAC.
- **RBAC (`lib/permissions.ts`):**
  - `canAccessCustomerContacts()` (`manage_invoices` | `view_financials_no_salary`) vs `canAccessVendorContacts()` (`manage_purchases` | `manage_bills` | `input_journal_expenses` | `view_financials_no_salary`).
  - Terapkan **Canary Rollout** (opsi Owner/Admin dulu) atau RBAC granular dengan masking field sensitif vendor di API & UI.
- **Client Store (`lib/contactDirectoryStore.ts`):**
  - L1 RAM + L2 `sessionStorage` (`su_contact_dir_v1_${businessId}_${role}`, Quota Guard > 500 baris) + `BroadcastChannel('shapeup_contact_sync_v1')`.
  - **Dual-Cache Bridge:** mutasi di `/contacts` otomatis memanggil `notifyCustomerDirectoryUpdate()` dan `invalidateSuppliersCache()`, serta dibersihkan di `UserContext.tsx` (`handleSwitchBusiness`).
- **UI (`/contacts`, `ContactFormModal`, `ContactDetailModal`, `ContactSelectCombobox`):**
  - Patuh `page-layout-ux` (`PageLayout width="xl"`, 4 KPI adaptif `xl:grid-cols-4`, 2-row toolbar, hybrid table/mobile card) & `mobile-modal-ux` (`FullScreenModal`, `prevIsOpenRef`, `useModalBackHandler` LIFO, single scroll viewport, sticky footer, hanya **Arsipkan** — tanpa Hard Delete di UI Fase 2).

---

## 5. Kriteria "100% Akurat" & Blueprint Fase 3 (*Fast-Track Switchover*)

### 5.1 Empat Syarat Kelulusan (*Switchover Readiness Gate*)
1. `v_contact_parity_audit` menunjukkan `0` selisih jumlah baris (`customers`, `suppliers` vs `contacts`).
2. `v_contact_parity_audit` menunjukkan `0` mismatch kolom-per-kolom dan `0` duplikat `suppliers.customer_id`.
3. Lulus **soak test 3–7 hari** trafik produksi nyata mencakup POS, Invoice, `/customers`, `/suppliers`, Pembelian, Pengeluaran, dan sync eksternal tanpa intervensi manual & 0 trigger error di log PostgreSQL.
4. Dua pemanggil `INSERT ... ON CONFLICT` (`.upsert()`) sudah dipindah ke `public.contacts`:
   - `lib/integrations/accurate/syncService.ts` (sekitar baris 527–530: `.upsert(upsertPayload, { onConflict: 'business_id, phone' })`)
   - `app/api/webhook/woo/process-queue/route.ts` (sekitar baris 188–198: `.upsert(..., { onConflict: 'business_id, phone' })`)

### 5.2 Blueprint Fase 3 (Menghilangkan Baca/Tulis di Tabel Lama)
Begitu 4 syarat di atas terpenuhi:
1. Tambah partial unique index di `public.contacts (business_id, phone) WHERE phone IS NOT NULL AND is_customer = true` untuk mendukung `.upsert()` 2 file di atas.
2. Re-point seluruh Foreign Key (`orders.customer_id`, `customer_points`, `loyalty_transactions`, `waba_conversations`, `kirimdev_conversations`, `purchases.supplier_id`) agar merujuk langsung ke `public.contacts(id)`.
3. Hapus trigger dual-sync Fase 1, arsipkan/drop tabel fisik `public.customers` & `public.suppliers`, lalu buat **Updatable Compatibility Views** `public.customers` & `public.suppliers` (`WITH (security_invoker = true)`) lengkap dengan `INSTEAD OF INSERT / UPDATE / DELETE` triggers yang langsung membaca dan menulis hanya ke **`public.contacts`**.
4. Tambahkan `expenses.contact_id` & `purchases.contact_id` (dan satukan `v_all_payments` ke 1 JOIN `contacts`).
5. **Dukungan B2B PIC & Nomor HP Fleksibel (Pasca-Switchover):** Setelah `customers_business_id_phone_key` tidak lagi mengikat dan `syncService.ts` + `woo/process-queue` memakai resolusi pintar di `contacts`, aktifkan UI hirarki **Perusahaan → PIC (`parent_contact_id`)** agar 1 nomor WA admin/sales tetap dapat dipakai lintas PT atau dipindahkan saat PIC berpindah perusahaan tanpa merusak histori piutang perusahaan.

---

> [!IMPORTANT]
> ## 6. Checklist Pengingat Besok / Sesi Berikutnya
>
> 1. **Pertama:** Jalankan `SELECT * FROM public.v_contact_parity_audit WHERE NOT is_100_percent_synced;` untuk memverifikasi hasil *soak test* pasca-migrasi Fase 1.
> 2. **Kedua:** Konfirmasi apakah menu **`Kontak`** di Fase 2 ingin dibuka **Canary (Owner/Admin Beta dulu)** atau langsung dibuka ke seluruh staf sesuai RBAC granular.
> 3. **Ketiga:** Eksekusi **Fase 2** (`lib/contactHelper.ts`, `lib/contactDirectoryStore.ts`, `lib/permissions.ts`, `UserContext.tsx`, `/api/contacts/**`, `/contacts`, `ContactFormModal`, `ContactDetailModal`, dan `ContactSelectCombobox`) dengan **5 pagar pengaman** aktif.

