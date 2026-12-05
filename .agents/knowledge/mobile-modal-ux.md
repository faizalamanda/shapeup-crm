# Mobile / PWA Full-screen Modal — ShapeUp CRM

Panduan referensi dan standar implementasi arsitektur modal mobile/PWA untuk seluruh modul ShapeUp CRM.

---

## 1. Konsep & Arsitektur Dasar

Gunakan `FullScreenModal` dari `@/components/ui/FullScreenModal` sebagai outer shell untuk semua modal fitur yang membutuhkan fokus pengguna di mobile/PWA.

- **Mobile Viewport:** Selalu 100% full-screen (`h-[100dvh] w-screen`). Komponen ini otomatis menghormati area aman perangkat (*safe-area insets* untuk *notch* di atas dan *home bar* di bawah).
- **Desktop Viewport:** Otomatis bertransformasi menjadi modal/card terpusat secara default (`desktopSize="md"`).
- **Manajemen Navigasi Hardware (LIFO - Universal Multi-Device):** Saat `isOpen` bernilai `true`, shell mendaftarkan riwayat navigasi melalui `useModalBackHandler`. Tombol Back perangkat, gestur usap tepi layar pada tablet/ponsel, maupun tombol `Escape` desktop menutup modal teratas secara berjenjang (**satu per satu / LIFO**). Jika ada 2 modal aktif bertumpuk, tekanan Back pertama hanya menutup modal paling atas sementara modal di bawahnya tetap aktif. Ketika seluruh modal telah tertutup, barulah penekanan Back berikutnya mengeksekusi navigasi halaman. Seluruh modal fitur (baik yang memakai `FullScreenModal` maupun dialog khusus seperti pemilih varian dan nota gantung) **wajib** mendaftarkan `useModalBackHandler(isOpen, onClose)`.
- **Isolasi Scroll:** Penguncian scroll halaman luar ditangani terpusat melalui *reference counting* (`lockBodyScroll()`).

> [!CAUTION]
> Dilarang keras menambahkan `createPortal`, manipulasi manual `document.body.style.overflow`, `history.pushState`, atau listener `popstate` di komponen pemakai modal.

---

## 2. Pilihan Ukuran Desktop (`desktopSize`)

Pilih `desktopSize` berdasarkan kepadatan konten:

| Ukuran | Kelas Tailwind | Kasus Penggunaan Ideal |
| :--- | :--- | :--- |
| `sm` | `sm:max-w-md` | Dialog konfirmasi penting, formulir singkat 1–2 input |
| `md` | `sm:max-w-2xl` | Form entri data standar (Tambah Pelanggan, Kas Masuk/Keluar) |
| `lg` | `sm:max-w-4xl` | Detail transaksi POS, rincian pembayaran, laporan kasir |
| `xl` | `sm:max-w-6xl` | Detail pesanan omnichannel, faktur pembelian 2-kolom multi-tab |
| `fullscreen` | Layar Penuh Desktop | Workspace perancang kanban, editor visual |

---

## 3. Pola Implementasi

### Pola A: Formulir Sederhana (Form Modal)

Gunakan `children` untuk formulir dan letakkan tombol simpan/batal di `footer`:

```tsx
<FullScreenModal
  isOpen={isEditorOpen}
  onClose={() => setIsEditorOpen(false)}
  title="Tambah Pelanggan Baru"
  description="Masukkan informasi kontak pelanggan"
  desktopSize="md"
  footer={
    <div className="flex items-center justify-end gap-2 w-full">
      <button type="button" onClick={() => setIsEditorOpen(false)} className="px-4 py-2 border rounded-xl text-xs font-bold">
        Batal
      </button>
      <button type="submit" form="customer-form" className="px-4 py-2 bg-blue-600 text-white rounded-xl text-xs font-bold">
        Simpan Pelanggan
      </button>
    </div>
  }
>
  <form id="customer-form" onSubmit={handleSave} className="space-y-4">
    {/* Input fields */}
  </form>
</FullScreenModal>
```

---

### Pola B: Modal Detail Kompleks & Multi-Tab (Contoh: OrderDetailModal & PurchaseDetailModal)

Ketika modal menampilkan banyak informasi (rincian item, riwayat bayar, jurnal akuntansi, dan ringkasan pengiriman), gunakan tata letak responsif 2-kolom:

```tsx
<FullScreenModal
  isOpen={Boolean(order)}
  onClose={onClose}
  title={
    <div className="flex items-center gap-2 flex-wrap">
      <span className="font-extrabold text-slate-900">Nota #{order?.order_number}</span>
      <span className="text-[10px] font-black px-2 py-0.5 rounded bg-emerald-50 text-emerald-700 border border-emerald-200">
        Lunas
      </span>
    </div>
  }
  description={
    <div className="text-xs text-slate-500">
      👤 {order?.customer?.name} • 📅 {formatDisplayDate(order?.order_date, 'datetime', timezone)}
    </div>
  }
  desktopSize="xl"
  footer={
    <div className="flex items-center justify-between w-full gap-2">
      <a href={`https://wa.me/${phone}`} className="px-4 py-2 bg-emerald-600 text-white rounded-xl text-xs font-bold">
        💬 Chat WhatsApp
      </a>
      <button type="button" onClick={onClose} className="px-4 py-2 border rounded-xl text-xs font-bold">
        Tutup
      </button>
    </div>
  }
>
  <div className="flex flex-col lg:flex-row gap-6">
    
    {/* KOLOM KIRI: Tabs Konten (Items, Pembayaran, Jurnal) */}
    <div className="flex-1 min-w-0 order-2 lg:order-1 space-y-4">
      <div className="flex items-center gap-2 border-b border-slate-200 pb-3 overflow-x-auto no-scrollbar">
        <button className="px-3.5 py-2 text-xs font-bold rounded-xl bg-slate-900 text-white">
          Item Pesanan (3)
        </button>
        <button className="px-3.5 py-2 text-xs font-bold rounded-xl bg-slate-100 text-slate-600">
          Riwayat Pembayaran (1)
        </button>
      </div>

      {/* Konten Tab Aktif (Tabel dibungkus overflow-x-auto) */}
      <div className="overflow-x-auto">
        <table className="min-w-[500px]">...</table>
      </div>
    </div>

    {/* KOLOM KANAN: Ringkasan Finansial & Logistik (Prioritas Utama di Mobile) */}
    <div className="w-full lg:w-[360px] lg:shrink-0 space-y-4 order-1 lg:order-2">
      <div className="p-4 bg-slate-50 border border-slate-200/80 rounded-xl space-y-3">
        {/* Ringkasan Subtotal, Ongkir, Grand Total, Sisa Tagihan */}
      </div>
      <div className="p-4 bg-white border border-slate-200/80 rounded-xl">
        {/* Alamat Pengiriman & Kurir/Resi */}
      </div>
    </div>

  </div>
</FullScreenModal>
```

### Pola C: Modal Tabel Data Transaksi (Hybrid Table & Mobile Cards)

Pada modal yang menampilkan daftar/tabel data bertransaksi (seperti Riwayat Transaksi POS, Daftar Nota Layanan, Pelunasan Piutang):
- **Desktop (`hidden md:block`):** Tampilkan tabel dengan kolom aksi bersegmentasi (Action Capsule) dengan pembeda warna tajam (Amber untuk tagihan piutang dengan nominal sisa, Slate/Indigo untuk layanan purna jual tukar/refund).
- **Mobile (`block md:hidden`):** Jangan paksa tabel horizontal 8 kolom! Tampilkan sebagai **Kartu Transaksi Interaktif (Mobile Cards)** dengan tombol aksi berukuran penuh ($\ge 42\text{px}$) di strip bawah kartu yang ramah jempol (*anti fat-finger*).

---

## 4. Anti-Patterns yang Wajib Dihindari

1. **The Floating Card Trap on Mobile (`fixed inset-0 p-4 max-h-[90vh]`):**
   Membuat modal melayang di tengah layar ponsel dengan padding luar `p-4` menyebabkan area konten terjepit, teks terpotong, dan mengabaikan *safe area* ponsel berponi.
2. **The Scroll-Chaining Trap (Nested `overflow-y-auto`):**
   Memasang `overflow-y-auto` pada kontainer di dalam `children` saat di mobile menyebabkan gestur sentuh tersangkut di sub-kontainer. Biarkan modal mengalir dalam satu scroll tunggal (`children` sudah memiliki `overflow-y-auto overscroll-contain`).
3. **The Buried CTA Trap:**
   Menaruh tombol penting seperti *Simpan*, *Chat WhatsApp*, atau *Tutup* di bagian paling bawah konten yang dapat di-scroll. Pengguna harus menggulir puluhan baris hanya untuk menemukan tombol aksi. Selalu tempatkan pada prop `footer`.
4. **The Async Null Pointer Trap (AGENTS.md):**
   Mengakses `order.id` langsung di dalam closure asynchronous `useEffect`. Selalu ekstrak ID secara sinkronus sebelum closure:
   ```tsx
   useEffect(() => {
     const orderId = order?.id
     if (!orderId) return
     async function fetchData() {
       await supabase.from('...').eq('order_id', orderId)
     }
     fetchData()
   }, [order?.id])
   ```
5. **The Naive Date Formatting Trap:**
   Menggunakan `.toLocaleString()` atau `.toLocaleDateString()` mentah. Selalu gunakan helper `formatDisplayDate(date, mode, timezone)` dari `@/lib/timeUtils.ts`.
6. **The Cramped Horizontal Table Trap on Mobile:**
   Memaksa tabel 8 kolom ditampilkan pada layar ponsel 360px. Kasir harus menggeser layar 500px ke kanan hanya untuk mencari tombol aksi. Gunakan teknik hybrid: tabel di desktop (`hidden md:block`), kartu interaktif di mobile (`block md:hidden`).

---

## 5. Sub-Modal & Inner Pop-Up Standard (Nested LIFO Invariant)

Dalam modul interaktif seperti Kasir POS atau Checkout, modal sering kali membuka dialog pop-up sekunder di dalamnya (misalnya: keypad pop-up edit nominal *"New amount"*, pop-up *Split Bill*, *Rincian Pesanan*, *Drawer Keranjang Belanja*, *Dropdown Pemilih Pelanggan*, atau dialog konfirmasi hapus draft di `HoldModal.tsx`).

### Pola Implementasi Sub-Modal

Setiap sub-modal atau dialog bersarang **WAJIB** mendaftarkan `useModalBackHandler` secara mandiri:

```tsx
// Di dalam CashPaymentModal.tsx
const [isSplitBillOpen, setIsSplitBillOpen] = useState(false)
const [isReceiptDetailsOpen, setIsReceiptDetailsOpen] = useState(false)
const [isAmountModalOpen, setIsAmountModalOpen] = useState(false)

// Registrasi Sub-Modal LIFO Back Handlers
useModalBackHandler(isAmountModalOpen, () => setIsAmountModalOpen(false))
useModalBackHandler(isSplitBillOpen, () => setIsSplitBillOpen(false))
useModalBackHandler(isReceiptDetailsOpen, () => setIsReceiptDetailsOpen(false))

// Contoh pada HoldModal.tsx (dialog konfirmasi dengan guard saat mutasi async berjalan):
useModalBackHandler(Boolean(confirmDeleteOrder), () => {
  if (!deletingId) {
    setConfirmDeleteOrder(null)
    setDeleteError(null)
  }
})
```

### Invarian LIFO:
1. Ketika sub-modal aktif, `useModalBackHandler` mencatat entri teratas di tumpukan riwayat.
2. Saat tombol Back ditekan (di HP Android, tombol browser, atau Back layout):
   - **HANYA** sub-modal teratas yang tertutup.
   - Modal induk di bawahnya (`CashPaymentModal`) tetap utuh tanpa kehilangan data input atau status transaksi.
3. Penekanan tombol Back berikutnya barulah menutup modal induk secara bertahap.
4. **DILARANG KERAS** membiarkan dialog/pop-up sekunder hanya dikontrol oleh conditional JSX `isOpen && <div className="fixed inset-0...">` tanpa mendaftarkan `useModalBackHandler`.

---

## 6. Aturan Mutlak React Hooks pada Modal (Unconditional Hooks Invariant)

Salah satu penyebab paling sering dari error produksi Next.js **"Application error: a client-side exception has occurred"** adalah penempatan *early return* sebelum deklarasi React Hooks.

### 6.1 Jebakan Early Return (Anti-Pattern)

```tsx
// ❌ ANTI-PATTERN: Early return memutus eksekusi hook saat modal tertutup!
export default function VariantSelectorModal({ isOpen, onClose, product }: Props) {
  useModalBackHandler(isOpen, onClose)

  if (!isOpen || !product) return null // 💥 BAHAYA FATAL!

  const variants = useMemo(() => { ... }, [product])
  const [selectedVariant, setSelectedVariant] = useState(null)
  useEffect(() => { ... }, [product])

  return <div>...</div>
}
```

**Mekanisme Terjadinya Crash:**
1. **Saat Render Pertama (Modal Tertutup):** `isOpen === false` atau `product === null`. Komponen langsung mengeksekusi `return null` di baris 5. React hanya mendaftarkan 1 hook (`useModalBackHandler`).
2. **Saat Pengguna Membuka Modal:** `isOpen` menjadi `true`. Komponen me-render ulang. Melewati baris `return null` dan mengeksekusi `useMemo`, `useState`, `useEffect`.
3. **Reaksi React:** React mendeteksi hook baru dipanggil secara ilegal di tengah siklus hidup komponen dan langsung melempar exception:
   `Error: Rendered more hooks than during the previous render.`
   Aplikasi langsung crash total dengan layar putih error Vercel.

---

### 6.2 Pola Solusi yang Wajib Diikuti

Semua hook **WAJIB** dideklarasikan tanpa syarat (*unconditionally*) di bagian atas, dan guard `return null` diposisikan di baris paling akhir sebelum JSX:

```tsx
// ✅ POLA BENAR & AMAN (Unconditional Hooks + Defensive Memoization):
export default function VariantSelectorModal({ isOpen, onClose, product, onAddToCart }: Props) {
  // 1. Hardware Back Integration
  useModalBackHandler(isOpen, onClose)

  // 2. State & Hooks dipanggil tanpa syarat
  const [fetchedVariants, setFetchedVariants] = useState<VariantOption[]>([])
  const [selectedVariant, setSelectedVariant] = useState<VariantOption | null>(null)
  const [note, setNote] = useState('')

  // 3. Memoization dengan perlindungan kenihilan (Safe if product is null)
  const variants = useMemo(() => {
    if (!product) return []
    const raw = product.product_variants || product.variants
    if (Array.isArray(raw) && raw.length > 0) {
      return raw.map((v) => ({
        id: v?.id || '',
        name: v?.name || '',
        price: Number(v?.price ?? product?.price ?? 0),
      }))
    }
    return fetchedVariants
  }, [product, fetchedVariants])

  // 4. Sinkronisasi state saat modal terbuka dengan Transition Guard (prevIsOpenRef)
  const prevIsOpenRef = useRef(false)

  useEffect(() => {
    const isTransitionToOpen = isOpen && !prevIsOpenRef.current
    prevIsOpenRef.current = isOpen

    if (!isOpen) {
      setSelectedVariant(null)
      setNote('')
      return
    }

    if (!isTransitionToOpen) return

    // Inisialisasi HANYA saat modal pertama kali terbuka (anti-wiping saat mengetik)
    setSelectedVariant(variants[0] || null)
    setNote('')
  }, [isOpen, product, variants])

  // 4b. Fallback asinkron: set varian jika baru selesai di-fetch tanpa menghapus input note
  useEffect(() => {
    if (isOpen && variants.length > 0 && !selectedVariant) {
      setSelectedVariant(variants[0])
    }
  }, [isOpen, variants, selectedVariant])

  // 5. GUARD RETURN ditaruh di paling bawah setelah SEMUA hook tereksekusi
  if (!isOpen || !product) return null

  // 6. Render JSX aman
  return (
    <div className="fixed inset-0 z-50 ...">
      <h3>{product.name}</h3>
      {/* ... */}
    </div>
  )
}
```

---

## 8. Modal Input State Stability & One-Time Transition Guard (`prevIsOpenRef`)

### 8.1 Anatomi Masalah (*Input Wiping Bug*)
Pada antarmuka dinamis seperti POS kasir atau manajemen transaksi, modal sering kali menerima data dari parent yang terus diperbarui di latar belakang (re-fetch otomatis, interval polling, WebSocket/realtime subscription, atau re-render parent akibat interaksi kasir).

Jika `useEffect` pereset input form mendengarkan objek relasi:
```tsx
// ❌ ANTI-PATTERN: Input ke-reset setiap kali parent re-render / fetch data
useEffect(() => {
  if (isOpen) {
    setActualCash('')
    setNote('')
  }
}, [isOpen, activeShift]) // <--- activeShift berganti referensi objek setiap kali fetch!
```
Akibatnya:
1. Kasir membuka modal tutup shift dan mulai mengetik `2.000.000`.
2. Parent container (`POSHub`) menyelesaikan fetch data periodik di latar belakang dan meng-update objek `activeShift`.
3. `useEffect` di atas terpicu kembali karena referensi memori `activeShift` berubah.
4. Nilai `actualCash` di-reset kembali kosong `''` di saat kasir sedang mengetik.

### 8.2 Solusi Standar: One-Time Transition Guard
Setiap modal form wajib mengunci inisialisasi state hanya pada momen transisi `isOpen` dari `false` ke `true`:

```tsx
// ✅ POLA AMAN: Inisialisasi hanya saat bertransisi dari closed -> open
const prevIsOpenRef = useRef(false)

useEffect(() => {
  const isTransitionToOpen = isOpen && !prevIsOpenRef.current
  prevIsOpenRef.current = isOpen

  if (!isTransitionToOpen) return

  // Input kasir aman! Baris ini HANYA dieksekusi 1 kali saat modal dibuka
  setActualCash('')
  setNote('')
  setErrorMsg(null)
}, [isOpen])
```

### 8.3 Pemisahan Data Relasi Asinkron
Jika modal membutuhkan data relasi (seperti daftar akun kas `accounts`, tender kustom `tenderOptions`, atau varian produk `variants`) yang mungkin baru selesai dimuat beberapa milidetik setelah modal dibuka:
- **DILARANG** mereset input pengguna saat data relasi tiba.
- **WAJIB** memperbarui metadata di `useEffect` sekunder dengan guard kondisi kosong:
```tsx
// Melengkapi pilihan tanpa mereset input teks pengguna
useEffect(() => {
  if (isOpen && tenderOptions.length > 0 && !activeLineId) {
    const defaultTender = tenderOptions.find((t) => t.category === 'cash') || tenderOptions[0]
    // Update target tender tanpa menghapus nominal cashReceived
  }
}, [isOpen, tenderOptions, activeLineId])
```
