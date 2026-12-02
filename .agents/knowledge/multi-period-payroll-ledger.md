# Multi-Period Payroll, Itemized Custom Slip & General Ledger Architecture

Dokumen knowledge ini menetapkan standar arsitektur penggajian multi-periode (**Harian, Mingguan, 2-Mingguan, Bulanan, Borongan, dan Uang Makan Terpisah**) di ShapeUp CRM.

---

## 1. Latar Belakang Masalah yang Diselesaikan

Sebelumnya, modul gaji mengasumsikan seluruh bisnis menggaji karyawan 1x sebulan (`type="month"` dan `getPeriodLastDay()`), yang menyebabkan:
1. Usaha yang membayar upah harian/mingguan atau uang makan terpisah tidak bisa mencatat lebih dari 1 slip per bulan karena constraint `UNIQUE(employee_id, period)`.
2. Jurnal akrual beban gaji (`503300`) selalu diposting pada tanggal terakhir bulan berjalan, sehingga:
   - Saldo **Hutang Gaji (`201100`)** menjadi negatif/debit saat kas keluar di minggu ke-1 hingga ke-3.
   - **Profit Dashboard** (`/reports/profit`) dan Laba Rugi harian/mingguan menjadi tidak sinkron.
3. Pembayaran gaji pada modal edit sebelumnya mengizinkan koreksi/reset langsung yang kurang konsisten dengan prinsip **General Ledger Append-Only** pada modul Invoice/Bill.

---

## 2. Arsitektur Terkini (Gelombang 1A)

### A. Skema Database (`20261202160000_multi_period_payroll_foundation.sql`)
1. **Master Karyawan (`public.employees`):**
   - Menyimpan profil kompensasi default opsional: `pay_frequency` (`monthly | weekly | biweekly | daily | piece_rate`), `base_rate`, `default_unit_label`, `daily_allowance_rate`, `piece_rate_default`.
2. **Slip Payroll (`public.employee_salaries`):**
   - `payroll_type`: `'regular' | 'meal_transport' | 'piece_rate' | 'bonus'`
   - `pay_frequency`: `'monthly' | 'weekly' | 'biweekly' | 'daily' | 'adhoc'`
   - `period_start`, `period_end` (`date` — dengan check `period_end >= period_start`)
   - `slip_title` (`text` — judul custom opsional, misal `"Gaji Mingguan W1"`, `"Borongan Batch #3"`)
   - `salary_items` (`jsonb` — array rincian item custom `[{ id, label, kind: 'earning'|'deduction', qty, unit, rate, subtotal, account_id }]`)
   - Kolom kompatibilitas (`work_units`, `unit_label`, `rate_per_unit`, `allowances`, `deductions`, `notes`).
3. **Smart Partial Unique Index (`employee_salaries_active_routine_period_idx`):**
   - Unik pada `(employee_id, payroll_type, COALESCE(NULLIF(TRIM(slip_title), ''), payroll_type), pay_frequency, period_start, period_end) WHERE payment_status <> 'cancelled' AND payroll_type IN ('regular', 'meal_transport')`.
   - Mencegah duplikasi slip rutin yang persis sama, sekaligus mengizinkan gaji pokok + uang makan + banyak batch borongan/bonus pada periode yang sama.

### B. Tanggal Akrual & Multi-COA Jurnal (`lib/payrollLedger.ts`)
1. **Tanggal Akrual = `period_end`:** `resolveAccrualDate()` selalu memakai `period_end` (bukan akhir bulan), sehingga beban gaji harian/mingguan/borongan langsung jatuh di periode kerja sebenarnya (PSAK 24 / IAS 19).
2. **Multi-COA Per-Item (`buildSalaryAccrualJournalLines()`):**
   - Default seluruh item masuk ke **`503300` (Beban Gaji, Tunjangan & Upah)**.
   - Jika pengguna mengaktifkan *Mode Lanjutan: Pilih Akun COA* per item (misal sub-akun beban bonus/lembur), backend memvalidasi akun bertipe `EXPENSE` milik unit bisnis terkait, mengagregasi debit/kredit per akun, dan **wajib memverifikasi `SUM(debit) === SUM(credit)`**.
   - **Pembatalan Slip (`cancelled`):** Memposting **exact mirror reversal** dari seluruh baris `journal_lines` transaksi akrual asal.
3. **Cash Basis Pro-Rating (`get_ledger_balances` Case 5):**
   - RPC `get_ledger_balances` pada `20261202160000` tetap mempertahankan seluruh guard keamanan & optimasi dari `20261114170000`, dan meng-upgrade Case 5 untuk membagi proporsi beban per akun COA (`orig_exp.debit * (sp.amount / s.amount)`) agar laporan Laba Rugi *Cash Basis* akurat meski slip memecah beberapa akun beban atau dibayar bertahap.

### C. Aturan Pembayaran General Ledger (Append-Only, Tanpa Batas Tahap)
Selaras dengan modul Order/Invoice ([invoice-payment-void-and-replacement.md](file:///home/faiz-jazuli/shapeup-crm/.agents/knowledge/invoice-payment-void-and-replacement.md)):
1. **Saat Pembuatan Slip Baru (`POST /api/employees/salary`) atau Slip Pending (`0` pembayaran aktif):**
   - Mendukung array `payments[]` fleksibel (**0, 1, 2, 3, atau berapa pun pembayaran** lintas tanggal dan rekening Kas/Bank).
   - Masing-masing pembayaran menghasilkan transaksi settlement independen: `Dr. 201100 Hutang Gaji & Upah / Cr. 101xxx Kas-Bank`.
2. **Saat Edit Slip dengan Pembayaran Aktif (`PUT /api/employees/salary`):**
   - **Pembayaran aktif bersifat *immutable* (read-only).** Dilarang mengedit atau me-reset pembayaran secara diam-diam saat edit slip.
   - Jika nominal slip dikurangi hingga di bawah total terbayar aktif, atau karyawan diubah saat masih ada pembayaran aktif, API mengembalikan `400 Bad Request` (wajib Void pembayaran terlebih dahulu).
   - Untuk menambah pelunasan baru kapan saja tanpa batas, gunakan endpoint `POST /api/employees/salary/[id]/pay`.
3. **Pembatalan Pembayaran (`voidSingleSalaryPayment()` — PSAK 225 Same-Date Reversal):**
   - Jurnal pembalik (`Dr. Kas/Bank / Cr. 201100 Hutang Gaji`) diposting pada **tanggal efektif pembayaran asal (`payment.date`)** agar mutasi Bank/Arus Kas pada tanggal tersebut net-zero (`Rp 0`).
   - Baris `salary_payments` ditandai `status = 'voided'` (tidak di-`DELETE`).

### D. Isolasi POS (`pos_shifts`)
- Sesuai keputusan bisnis, pembayaran gaji **tidak diintegrasikan** ke sesi kasir POS (`pos_shifts`). Seluruh pencatatan & pembayaran gaji terpusat di halaman `/employees`.

### E. Standar UI (`SettingsModal` & Scroll Lock)
- Modal catat/edit gaji ([SalaryFormModal.tsx](file:///home/faiz-jazuli/shapeup-crm/app/employees/components/SalaryFormModal.tsx)) menggunakan komponen reusable [SettingsModal.tsx](file:///home/faiz-jazuli/shapeup-crm/components/SettingsModal.tsx) (`max-w-5xl`, menu tab kiri minimalis, scroll terbatas pada panel kanan, dan `useBodyScrollLock` dari [useBodyScrollLock.ts](file:///home/faiz-jazuli/shapeup-crm/hooks/useBodyScrollLock.ts)).
- Menggunakan `prevIsOpenRef` one-time transition guard (`AGENTS.md` Rule #18) agar ketikan pengguna tidak pernah ke-reset saat background refresh.

---

> [!IMPORTANT]
> ## 3. Roadmap Lanjutan (WAJIB DIINGATKAN KE USER SAAT UPDATE FITUR GAJI)
>
> Setiap kali user meminta pengembangan atau pembaruan lanjutan pada modul gaji/karyawan, asisten AI **WAJIB mengingatkan** tentang 2 fase yang belum dikerjakan ini sebelum melangkah lebih jauh:
>
> 1. **Fase 1B — Batch Pay Run Massal (Semi-Modular ACID RPC):**
>    - Tabel baru `public.payroll_runs` (header batch gajian harian/mingguan/bulanan).
>    - PostgreSQL RPC `create_payroll_run_v1` & `pay_payroll_run_v1` dalam 1 transaksi `BEGIN...COMMIT` (sesuai `semi-modular-rpc/SKILL.md`).
>    - Wizard **Pay Run Massal** di UI untuk menggaji puluhan karyawan harian/mingguan/uang makan sekaligus dalam 1 klik.
> 2. **Fase 2 — Kasbon / Uang Muka Gaji (`105100`):**
>    - Akun COA baru **`105100` (`Uang Muka Gaji / Kasbon Karyawan`)** bertipe `ASSET` dengan `sub_type = 'current_assets'` (**DILARANG** memakai kode `103xxx` atau `sub_type = 'receivable'` agar tidak bocor ke Piutang Usaha pelanggan pada `get_ap_ar_summary`).
>    - Pencairan kasbon: `Dr. 105100 / Cr. 101xxx`.
>    - Pemotongan otomatis di slip/Pay Run dengan `SELECT ... FOR UPDATE` untuk mencegah *race condition* saldo minus, jurnal 3-jalur (`Dr. 503300 / Cr. 105100 / Cr. 201100`), pemulihan saldo kasbon atomik saat slip diedit/dibatalkan, serta pembaruan `get_ledger_balances` *Cash Basis* agar porsi pelunasan kasbon tetap diakui sebagai beban gaji kas pada periode pemotongan.

