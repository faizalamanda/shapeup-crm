---
name: payroll-ledger
description: Arsitektur Penggajian Multi-Periode (Harian, Mingguan, Bulanan, Borongan, Uang Makan), Rincian Item Custom & Multi-COA, Pembayaran Append-Only General Ledger, serta Pengingat Roadmap Fase 1B & Fase 2. Wajib dibaca sebelum memodifikasi modul karyawan/gaji.
---

# Payroll Ledger & Multi-Period Architecture

Dokumen skill ini menetapkan standar arsitektur dan aturan pengembangan modul **Karyawan & Penggajian (`/employees`, `/api/employees/*`, `lib/payrollLedger.ts`)** di ShapeUp CRM.

---

## 0. SOP Wajib Sebelum Mengubah Modul Gaji

1. **Knowledge-First:** Baca [multi-period-payroll-ledger.md](file:///home/faiz-jazuli/shapeup-crm/.agents/knowledge/multi-period-payroll-ledger.md), [semi-modular-rpc/SKILL.md](file:///home/faiz-jazuli/shapeup-crm/.agents/skills/semi-modular-rpc/SKILL.md), dan [settings-modal-layout/SKILL.md](/home/faiz-jazuli/.gemini/config/skills/settings-modal-layout/SKILL.md) sebelum merancang perubahan.
2. **Pengingat Wajib Roadmap (Fase 1B & Fase 2):**
   Setiap kali user ingin meng-update fitur gaji, **WAJIB ingatkan user** status rencana lanjutan berikut:
   - **Fase 1B — Batch Pay Run Massal (Semi-Modular ACID RPC):** tabel `payroll_runs`, RPC `create_payroll_run_v1` & `pay_payroll_run_v1`, dan wizard gajian massal.
   - **Fase 2 — Kasbon / Uang Muka Gaji (`105200`):** akun aset lancar `105200` (`sub_type: 'current_assets'`, bukan `103xxx` dan dipisahkan dari `105100 Pajak Dibayar di Muka`), pemotongan kasbon di slip/Pay Run dengan `FOR UPDATE`, reversal 3-jalur, serta penyesuaian `get_ledger_balances` *Cash Basis*.

---

## 1. Aturan Inti General Ledger (Zero Tolerance)

1. **Two-Transaction Model (Accrual vs Settlement):**
   - **Akrual (pada `period_end`):** `Dr. Beban Gaji (503300 atau akun EXPENSE item terpilih)` / `Cr. Hutang Gaji & Upah (201100)`.
   - **Pembayaran (pada `payment.date`):** `Dr. Hutang Gaji & Upah (201100)` / `Cr. Kas/Bank (101xxx)`.
   - Dilarang menggabungkan akrual dan pelunasan ke dalam 1 `transaction_id`.
2. **Pembayaran Append-Only & Immutable on Edit:**
   - Satu slip dapat memiliki **0, 1, 2, atau tak terbatas** baris di `salary_payments` (via `POST /api/employees/salary` saat baru/pending, atau `POST /api/employees/salary/[id]/pay` kapan saja).
   - Pada `PUT /api/employees/salary` (edit slip), pembayaran aktif yang sudah tercatat **TIDAK BOLEH** diedit atau di-reset diam-diam.
   - Jika ingin mengganti rekening, tanggal, atau menurunkan total slip di bawah jumlah terbayar aktif, pembayaran terkait **WAJIB di-Void** terlebih dahulu (`DELETE /api/employees/salary/[id]/pay`).
3. **Same-Date Reversal (PSAK 225):**
   - `voidSingleSalaryPayment()` wajib memposting jurnal pembalik pada **tanggal efektif pembayaran asal (`payment.date`)** dan menandai `salary_payments.status = 'voided'` (tanpa `DELETE`).
4. **Multi-COA Balance Assertion & Mirror Reversal:**
   - `buildSalaryAccrualJournalLines()` wajib memvalidasi `SUM(debit) === SUM(credit)`.
   - Pembatalan slip (`payment_status = 'cancelled'`) wajib membalik seluruh baris `journal_lines` transaksi akrual asal secara simetris (*exact mirror reversal*).
5. **Isolasi POS:**
   - Pembayaran gaji tidak terhubung ke `pos_shifts`. Semua transaksi gaji dikelola dari modul `/employees`.

---

## 2. Standar UI & State Modal (`/employees`)

- Modal pencatatan/edit slip (`SalaryFormModal.tsx`) menggunakan `<SettingsModal maxWidthClass="max-w-5xl" />` (tab kiri minimalis, scroll hanya di panel kanan, body scroll-lock via `useBodyScrollLock`).
- Wajib mempertahankan *One-Time Transition Guard* (`prevIsOpenRef`) agar input tidak ter-reset oleh *background refresh*.
- Semua modal lain di `app/employees/page.tsx` wajib terhubung ke `useBodyScrollLock`.
- Sanitasi UUID (`AGENTS.md` Rule #9): selalu kirim `val || null` untuk `account_id` / `payment_method_account_id`, jangan pernah `""`.

