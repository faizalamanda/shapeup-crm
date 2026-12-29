---
name: "Auth Lifecycle & Password Integrity"
description: "Standar otentikasi, konsistensi password registrasi vs login, disambiguasi akun email belum dikonfirmasi, deteksi obfuscated sign-up, serta sanitasi keyboard mobile."
---

# Auth Lifecycle & Password Integrity Architecture — ShapeUp CRM

Panduan arsitektur dan standar implementasi untuk alur pendaftaran (*Sign Up*), masuk (*Sign In*), pemulihan kata sandi (*Recovery/Reset Password*), serta pencegahan disparitas password antara register dan login.

---

## 🎯 Masalah Umum & Akar Penyebab Disparitas Password

Di masa lalu, pengguna sering melaporkan bahwa password saat login **"tidak cocok"** dengan yang baru saja dibuat saat pendaftaran. Setelah audit mendalam, ditemukan 4 akar penyebab teknis:

1. **Email Confirmation Masking (`Invalid login credentials`):**
   Supabase Auth mengembalikan error `Invalid login credentials` (atau `Email not confirmed`) saat pengguna mencoba login dengan akun yang belum dikonfirmasi via email. Frontend yang memetakan error ini menjadi `"Email atau password salah"` membuat pengguna mengira password yang diketik salah.
2. **Ketiadaan Konfirmasi Password di Form Registrasi:**
   Form pendaftaran tanpa kolom `Konfirmasi Password` membuat kesalahan ketik (*typo*) tidak terdeteksi saat mendaftar, sehingga gagal saat login dengan password yang diniatkan.
3. **Supabase Obfuscated Sign-Up (Email Sudah Ada):**
   Jika email sudah terdaftar, `supabase.auth.signUp()` tidak melempar error (untuk mencegah *user enumeration*), melainkan mengembalikan `data.user.identities: []` tanpa memperbarui password lama. Pengguna mengira akun baru berhasil dibuat dengan password baru.
4. **Mobile Keyboard Auto-Casing & Auto-Correction:**
   Ketika tombol mata (*Show Password*) ditekan, input berubah menjadi `type="text"`. Pada keyboard ponsel (Android/iOS), hal ini memicu otomatisasi huruf kapital pertama (*Sentence Case*) atau spasi otomatis, menyebabkan password yang didaftarkan berbeda dengan yang diketik saat login.

---

## 🛡️ Standar Implementasi Wajib

### 1. `registerAction` (`app/auth/actions.ts`)

```typescript
export async function registerAction(formData: FormData) {
  const rawEmail = formData.get('email') as string
  const password = formData.get('password') as string
  const confirmPassword = formData.get('confirmPassword') as string
  const fullName = formData.get('fullName') as string

  if (!rawEmail || !password || !fullName) {
    return { error: 'Semua bidang harus diisi.' }
  }

  // Wajib validasi kecocokan password
  if (confirmPassword && password !== confirmPassword) {
    return { error: 'Konfirmasi password tidak cocok.' }
  }

  // Standar panjang password register: minimal 8 karakter
  if (password.length < 8) {
    return { error: 'Password minimal harus 8 karakter.' }
  }

  const email = rawEmail.trim().toLowerCase()
  const supabase = await createClient()
  const { data, error } = await supabase.auth.signUp({
    email,
    password,
    options: {
      data: { full_name: fullName },
      emailRedirectTo: `${process.env.NEXT_PUBLIC_SITE_URL || 'http://localhost:3000'}/auth/callback`,
    },
  })

  if (error) return { error: error.message }

  // ⚠️ WAJIB: Deteksi akun yang sudah terdaftar via identities kosong
  if (data?.user && Array.isArray(data.user.identities) && data.user.identities.length === 0) {
    return { error: 'Email ini sudah terdaftar. Silakan langsung masuk atau gunakan fitur Lupa Password jika Anda lupa kata sandi.' }
  }

  // Upsert profile record
  if (data?.user?.id) {
    const { getAdminSupabase } = await import('@/lib/supabaseServer')
    const admin = getAdminSupabase()
    await admin.from('profiles').upsert({
      id: data.user.id,
      email: email,
      full_name: fullName,
      role: 'admin'
    }, { onConflict: 'id' })
  }

  return { 
    success: true,
    requiresConfirmation: !data?.session 
  }
}
```

---

### 2. `loginAction` (`app/auth/actions.ts`) — Disambiguasi Akun Unconfirmed

```typescript
export async function loginAction(formData: FormData) {
  const rawEmail = formData.get('email') as string
  const password = formData.get('password') as string

  if (!rawEmail || !password) {
    return { error: 'Email dan password harus diisi.' }
  }

  const email = rawEmail.trim().toLowerCase()
  const supabase = await createClient()
  const { error } = await supabase.auth.signInWithPassword({
    email,
    password,
  })

  if (error) {
    const errorMsg = error.message?.toLowerCase() || ''
    if (errorMsg.includes('email not confirmed') || (error as any).code === 'email_not_confirmed') {
      return { error: 'Akun belum dikonfirmasi. Silakan buka kotak masuk atau spam email Anda untuk mengklik tautan konfirmasi terlebih dahulu.' }
    }

    if (error.message === 'Invalid login credentials') {
      // Periksa apakah akun user sebenarnya ada tapi belum dikonfirmasi
      try {
        const { getAdminSupabase } = await import('@/lib/supabaseServer')
        const admin = getAdminSupabase()
        const { data: userData } = await admin.auth.admin.listUsers({ page: 1, perPage: 1000 })
        const existingUser = userData?.users?.find(u => u.email?.toLowerCase() === email)
        if (existingUser && !existingUser.email_confirmed_at) {
          return { error: 'Akun belum dikonfirmasi. Silakan buka kotak masuk atau folder spam email Anda dan klik tautan verifikasi sebelum masuk.' }
        }
      } catch {
        // Fallback anggun
      }
      return { error: 'Email atau password salah.' }
    }

    return { error: error.message }
  }

  return { success: true }
}
```

---

### 3. Sanitasi Atribut Input Keyboard Mobile (UI)

Di seluruh halaman otentikasi (`/login`, `/register`, `/reset-password`):

```tsx
<input
  type={showPassword ? 'text' : 'password'}
  id="password"
  name="password"
  autoComplete="new-password" // atau "current-password" pada login
  autoCapitalize="none"
  autoCorrect="off"
  spellCheck={false}
  placeholder="Minimal 8 karakter"
  value={password}
  onChange={e => setPassword(e.target.value)}
  required
/>
```

---

### 4. Indikator Kecocokan Konfirmasi Password Real-Time

Di `/register` dan `/reset-password`, sediakan indikator visual langsung saat pengguna mengetik:

```tsx
{confirmPassword.length > 0 && (
  <div style={{ marginTop: 6, display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, fontWeight: 600 }}>
    {confirmPassword === password ? (
      <span style={{ color: '#16A34A', display: 'flex', alignItems: 'center', gap: 4 }}>
        ✓ Password cocok
      </span>
    ) : (
      <span style={{ color: '#DC2626', display: 'flex', alignItems: 'center', gap: 4 }}>
        ✕ Konfirmasi password tidak cocok
      </span>
    )}
  </div>
)}
```

---

### 5. Preservasi Key Perangkat POS saat Logout, Login Baru, & Ganti Kasir (`lib/localCacheGuards.ts`)

Pembersihan `localStorage` terpusat melalui `clearUserScopedLocalStorage()` (`lib/localCacheGuards.ts`) pada seluruh 4 jalur (`loadProfileAndBusinesses`, `clearCachedUserData`, `handleLogout` di `UserContext.tsx`, serta pasca-login di `app/login/page.tsx`) **WAJIB** menggunakan guard `!isPreservedDeviceLocalKey(key)` agar konfigurasi perangkat keras & antrian offline tidak ikut terhapus saat logout, sesi habis, atau ganti kasir di device yang sama.

- **Key yang WAJIB dipertahankan:**
  - `shapeup_pos_printer_device_id` & `shapeup_pos_device_printers_v1_*` (daftar printer fisik perangkat)
  - `shapeup_pos_bt_*` (pairing printer Bluetooth)
  - `shapeup_pos_receipt_settings` & `shapeup_pos_kitchen_settings` (kalibrasi kertas, header/footer, aturan cetak)
  - `shapeup_pos_device_tag_v1`, `shapeup_pos_local_seq_v2_*`, `shapeup_pos_offline_seq_v1_*`, `shapeup_pos_outbox_mirror_v1_*` (antrian & nomor urut offline)
- **Key yang TETAP WAJIB dihapus:**
  - `sb-*` (token & sesi Supabase Auth)
  - `su_*` & `cache_*` (profil, bisnis aktif, `su_cached_subscription`, cache dashboard/direktori/POS hub)
  - `shapeup_pos_stations`, `shapeup_pos_cat_map`, `shapeup_pos_mode` (di-sync ulang dari server sesuai bisnis aktif)
  - `sessionStorage.clear()` saat logout tetap dijalankan.

---

### 6. Resilient Business Context State Machine (`businessLoadStatus`), Single-Flight Warm Load & Cross-User Non-Interference

Untuk mencegah pengguna lama atau staf terlempar ke `<BusinessOnboarding />` ("Buat Bisnis Baru") saat koneksi lambat/timeout/offline sekaligus mempercepat *warm start*:

1. **Deteksi Error Non-Breaking (`lib/userBusinessHelper.ts`):**
   - `@supabase/supabase-js` mengembalikan `{ data: null, error }` (tidak melempar exception) saat timeout (`8000ms`) atau putus jaringan.
   - `fetchUserBusinessContext()` wajib mengecek `profileRes.error`, `bsRes.error`, `ownedRes.error`, dan fallback `/api/business`, lalu mengembalikan `fetchFailed: true` + `hasStaffAssignment` (bukan `businesses: []` diam-diam).
2. **State Machine `businessLoadStatus` & Gerbang MC/DC (`lib/localCacheGuards.ts` + `components/UserContext.tsx` + `app/layout.tsx`):**
   - Status eksplisit: `'loading' | 'cached' | 'ready' | 'confirmed_empty' | 'error'`.
   - Saat `fetchFailed === true` atau `navigator.onLine === false`, **DILARANG KERAS** menimpa `businesses`, `activeBusiness`, atau `userProfile` lokal yang sudah ter-cache.
   - `<BusinessOnboarding />` **HANYA** boleh ditampilkan jika `shouldShowBusinessOnboarding()` bernilai `true` (`status === 'confirmed_empty' && businessesCount === 0 && !isOffline && !isLoggingOut`).
   - Jika `businessesCount === 0` saat gagal muat atau offline (`shouldShowBusinessLoadErrorScreen`), tampilkan layar pemulihan bertombol (**Coba Muat Ulang**, **Segarkan Halaman**, **Keluar**).
   - Token `401 / invalid_grant` yang dicabut saat online (`isInvalidTokenError`) tetap wajib membersihkan cache dan mengarahkan ke `/login`.
3. **Single-Flight Guard & Idle Warm Revalidation (`UserContext.tsx`):**
   - Gunakan `inFlightUserIdRef` agar `getSession()`, `onAuthStateChange('INITIAL_SESSION')`, dan safety timeout tidak saling membatalkan/menggandakan kueri untuk `userId` yang sama, serta **dilarang** memasukkan `userProfile` ke dependency array `useEffect` `onAuthStateChange`.
   - Jika warm cache valid (`businesses.length > 0 && cachedUid === userId`), tunda revalidasi profil via `requestIdleCallback` (dengan guard `if (idleCancel) return`) agar bandwidth & CPU awal diprioritaskan untuk halaman aktif, dan cache `su_cached_waba_active` untuk mencegah kedipan *"Akses Ditolak"* di `/inbox`.
4. **Cross-User & Cross-Tab Non-Interference (`app/login/page.tsx` + `UserContext.tsx`):**
   - Saat login baru sukses di `app/login/page.tsx` (antisipasi ganti akun tanpa klik Logout), wajib memanggil `clearUserScopedLocalStorage({ includeAuthTokens: false })` + `clearServiceWorkerPageCaches()` sambil mempertahankan seluruh key `isPreservedDeviceLocalKey`.
   - Saat `su_last_logged_in_user_id !== userId` terdeteksi di `UserContext.tsx`, segera kosongkan state React user lama sebelum memuat user baru, dan pantau perubahan `su_last_logged_in_user_id` melalui event `window.addEventListener('storage', ...)` lintas tab.
5. **Subscription Verification Gate & Cache Binding (`UserContext.tsx` + `lib/subscriptionHelper.ts`):**
   - Cache `su_cached_subscription` wajib diikat ke `{ userId, businessId, evaluated }` dan dibersihkan saat ganti akun, ganti bisnis, sesi unauthenticated, atau logout.
   - `subscriptionVerified` mulai `false` pada setiap pemuatan halaman dan hanya menjadi `true` pasca `200 OK` dari `/api/billing/status` agar cache basi tidak pernah memicu redirect `/billing` atau kedipan banner masa tenggang. `refreshSubscription` wajib stabil via `useCallback` + `activeBusinessRef` agar `/billing` bebas *circular re-fetch loop*.
   - Detail lengkap: lihat [knowledge local-first app shell & resilient session](../../knowledge/local-first-app-shell-and-resilient-session.md) dan [knowledge user-bound subscription & grandfathering](../../knowledge/user-bound-subscription-and-grandfathering.md).

