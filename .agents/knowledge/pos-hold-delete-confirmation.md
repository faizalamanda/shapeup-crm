# Konfirmasi Hapus Transaksi Ditahan (Hold POS) Anti-Salah Sentuh

Dokumen ini menetapkan standar UX dan keamanan mutasi saat kasir menghapus draft **Transaksi Ditahan (Hold POS)** di ShapeUp CRM.

---

## 1. Latar Belakang Masalah

1. **Hapus Instan 1-Klik (*Hard Delete* Permanen):**
   Sebelumnya, mengetuk ikon tempat sampah (`🗑️`) pada `HoldModal.tsx` langsung menembak `POST /api/pos/hold` (`action: 'delete'`) yang menjalankan `DELETE FROM pos_held_orders`. Draft bernilai besar yang belum dibayar langsung hilang permanen tanpa kesempatan membatalkan.
2. **Risiko *Fat-Finger* di Layar Sentuh Tablet:**
   Tombol cetak (`🖨️` / `🍳`) dan hapus (`🗑️`) berada bersebelahan rapat di sebelah area klik `Lanjutkan →`. Pada kasir tablet/mobile, jari yang bermaksud mencetak bill atau membuka draft sangat mudah meleset ke tombol hapus.
3. **Optimistic Delete Tanpa Validasi Respons Server:**
   `handleDeleteHoldOrder` di `POSWorkspace.tsx` sebelumnya langsung menghapus item dari state `heldOrders` sebelum request selesai dan tidak memeriksa `res.ok`, sehingga kegagalan jaringan/server tidak pernah terlihat oleh kasir.

---

## 2. Standar Implementasi

### A. Dialog Konfirmasi In-App & Pemisah Tombol (`app/pos/components/HoldModal.tsx`)

1. **Zero 1-Tap Delete:**
   - Klik `🗑️` memanggil `handleRequestDelete(e, h)` untuk membuka dialog konfirmasi (`confirmDeleteOrder`) alih-alih langsung menghapus.
   - Dialog konfirmasi menampilkan ringkasan draft yang akan dihapus:
     - Badge `#HLD-...`, nama pelanggan, dan jumlah item
     - Catatan pesanan (bila ada)
     - Jam ditahan menggunakan `formatDisplayDate(confirmDeleteOrder.created_at, 'time', timezone)`
     - Nominal total (`Rp ...`)
   - Tombol aksi memiliki tinggi sentuh minimum `44px` (`min-h-[44px]`): **Batal** dan **Ya, Hapus Draft** (menampilkan `Menghapus...` saat `deletingId` aktif, serta alert error inline `deleteError` bila request gagal).
2. **Pemisah Visual Anti *Fat-Finger*:**
   - Saat tombol cetak (`🍳` / `🖨️`) tampil, wajib diberi pembatas vertikal (`<span className="w-px h-6 bg-gray-200 mx-1" aria-hidden="true" />`) sebelum tombol `🗑️`.
   - Tombol `🗑️` memiliki area sentuh minimum `36x36px` (`min-w-[36px] min-h-[36px]`).
3. **Kepatuhan `mobile-modal-ux`:**
   - **Nested LIFO Invariant:** Daftarkan `useModalBackHandler(Boolean(confirmDeleteOrder), ...)` agar tombol Back perangkat hanya menutup pop-up konfirmasi (diblokir sementara saat `deletingId` aktif) tanpa menutup modal *Transaksi Ditahan*.
   - **Unconditional Hooks Invariant:** Seluruh hook (`useModalBackHandler`, `useState`, `useEffect`, `useMemo`) wajib berada di atas `if (!isOpen) return null`.
   - Bersihkan `confirmDeleteOrder` dan `deleteError` via `useEffect` saat `!isOpen`.
   - Dilarang memakai `createPortal`, manipulasi manual `document.body.style.overflow`, atau listener `popstate` manual.

### B. Server-Validated Delete (`app/pos/components/POSWorkspace.tsx`)

- `handleDeleteHoldOrder(holdId)` wajib:
  1. Menyertakan header `x-business-id` (dari `activeBusiness?.id || businessId`) pada request `POST /api/pos/hold` (`{ action: 'delete', hold_id: holdId }`).
  2. Memeriksa `res.ok`; jika gagal, melempar `Error` agar dialog konfirmasi tetap terbuka dan menampilkan pesan error.
  3. Menghapus item dari `heldOrders` serta mereset `activeHoldId` **hanya setelah** server mengonfirmasi sukses.

---

## 3. Checklist Verifikasi Pasca-Modifikasi

1. Klik `🗑️` pada kartu *Transaksi Ditahan* membuka dialog konfirmasi dan **tidak** langsung memanggil `/api/pos/hold`.
2. Menekan tombol **Back** saat dialog konfirmasi terbuka hanya menutup dialog konfirmasi; modal *Transaksi Ditahan* tetap terbuka.
3. Pembatas visual tampil antara ikon cetak dan ikon hapus.
4. Simulasi gagal pada `/api/pos/hold` mempertahankan draft di daftar dan menampilkan pesan error di dialog konfirmasi.
5. `npx tsc --noEmit` lulus tanpa error.

