"use client"

import { useState, useRef } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { registerAction } from '@/app/auth/actions'

const PARTNER_HIGHLIGHTS = [
  {
    icon: '💎',
    title: 'Komisi Berulang 10% Selamanya',
    desc: 'Dapatkan komisi dari setiap pembayaran langganan klien yang Anda referensikan—tidak hanya bulan pertama.',
  },
  {
    icon: '📒',
    title: 'Wallet Ledger Transparan',
    desc: 'Pantau mutasi saldo dompet, komisi matang, dan riwayat penarikan secara real-time layaknya mutasi rekening.',
  },
  {
    icon: '⚡',
    title: 'Langsung Aktif (Auto-Approve)',
    desc: 'Tidak perlu menunggu persetujuan manual. Begitu daftar, kode & tautan referral Anda langsung siap dibagikan.',
  },
  {
    icon: '🛡️',
    title: 'Atribusi Cookie 90 Hari',
    desc: 'Pelacakan referral jangka panjang hingga 90 hari dan langsung terkunci permanen di server saat klien mendaftar.',
  },
]

export default function PartnerRegisterPage() {
  const [fullName, setFullName] = useState('')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [showConfirmPassword, setShowConfirmPassword] = useState(false)
  const [loading, setLoading] = useState(false)
  const [errorMsg, setErrorMsg] = useState('')
  const [successMsg, setSuccessMsg] = useState('')
  const [requiresConfirmation, setRequiresConfirmation] = useState(false)
  const isSubmittingRef = useRef(false)
  const router = useRouter()

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (isSubmittingRef.current) return

    setErrorMsg('')
    setSuccessMsg('')

    if (password.length < 8) {
      setErrorMsg('Password minimal harus 8 karakter.')
      return
    }
    if (password !== confirmPassword) {
      setErrorMsg('Konfirmasi password tidak cocok.')
      return
    }

    isSubmittingRef.current = true
    setLoading(true)

    try {
      const formData = new FormData()
      formData.append('fullName', fullName.trim())
      formData.append('email', email.trim().toLowerCase())
      formData.append('password', password)
      formData.append('confirmPassword', confirmPassword)
      formData.append('mode', 'partner')

      const res = await registerAction(formData)

      if (res?.error) {
        setErrorMsg(res.error)
      } else if (res?.requiresConfirmation) {
        setRequiresConfirmation(true)
        setSuccessMsg(
          'Akun Partner Anda berhasil dibuat! Silakan buka kotak masuk atau folder Spam email Anda lalu klik tautan verifikasi untuk langsung masuk ke Portal Partner.'
        )
      } else {
        setSuccessMsg('Akun Partner berhasil diaktifkan! Mengalihkan ke Portal Partner...')
        setTimeout(() => router.push('/partner'), 1200)
      }
    } catch (err: unknown) {
      setErrorMsg(err instanceof Error ? err.message : 'Terjadi kesalahan saat mendaftar.')
    } finally {
      isSubmittingRef.current = false
      setLoading(false)
    }
  }

  return (
    <div className="min-h-screen flex bg-[#F6F7FB] text-slate-900">
      {/* Left Brand Panel — Zoho Partner Style */}
      <div className="hidden lg:flex lg:w-[48%] xl:w-[52%] flex-col justify-between p-12 bg-[#0F172A] text-white relative overflow-hidden">
        <div
          className="absolute inset-0 pointer-events-none opacity-25"
          style={{
            backgroundImage: 'radial-gradient(circle at 1px 1px, rgba(148,163,184,0.35) 1px, transparent 0)',
            backgroundSize: '28px 28px',
          }}
        />
        <div className="absolute -top-24 -right-24 w-96 h-96 rounded-full bg-blue-600/20 blur-3xl pointer-events-none" />
        <div className="absolute -bottom-24 -left-24 w-80 h-80 rounded-full bg-indigo-500/20 blur-3xl pointer-events-none" />

        {/* Logo */}
        <div className="relative z-10 flex items-center justify-between">
          <Link href="/" className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-blue-500 to-indigo-600 flex items-center justify-center font-black text-lg text-white shadow-lg shadow-blue-500/30">
              S
            </div>
            <div>
              <div className="font-extrabold text-lg tracking-tight leading-none">
                ShapeUp <span className="text-blue-400">Partner</span>
              </div>
              <div className="text-[10px] font-bold uppercase tracking-[0.2em] text-slate-400 mt-1">
                Affiliate & Partner Portal
              </div>
            </div>
          </Link>
          <span className="px-3 py-1 rounded-full bg-blue-500/15 border border-blue-400/30 text-blue-300 text-xs font-bold">
            100% Gratis Bergabung
          </span>
        </div>

        {/* Hero Copy */}
        <div className="relative z-10 space-y-8 my-8">
          <div className="space-y-4">
            <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-emerald-500/15 border border-emerald-400/30 text-emerald-300 text-xs font-bold uppercase tracking-wider">
              <span className="w-2 h-2 rounded-full bg-emerald-400" />
              Program Partner Resmi ShapeUp CRM
            </div>
            <h1 className="text-3xl xl:text-4xl font-black tracking-tight leading-tight">
              Bangun Penghasilan Berulang bersama{' '}
              <span className="text-blue-400">ShapeUp Partner.</span>
            </h1>
            <p className="text-slate-300 text-sm xl:text-base leading-relaxed max-w-lg">
              Rekomendasikan ShapeUp CRM kepada pemilik bisnis, toko online, maupun agensi di jaringan Anda. Tidak perlu punya bisnis CRM untuk mulai menghasilkan komisi.
            </p>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            {PARTNER_HIGHLIGHTS.map((item) => (
              <div
                key={item.title}
                className="p-4 rounded-xl bg-white/[0.04] border border-white/10 backdrop-blur-xs space-y-1.5"
              >
                <div className="text-xl">{item.icon}</div>
                <h3 className="text-sm font-bold text-white">{item.title}</h3>
                <p className="text-xs text-slate-400 leading-relaxed">{item.desc}</p>
              </div>
            ))}
          </div>
        </div>

        <div className="relative z-10 text-xs text-slate-400 flex items-center justify-between border-t border-white/10 pt-5">
          <span>Single Login • Akun sama untuk Partner & CRM</span>
          <Link href="/" className="text-blue-400 hover:text-blue-300 font-semibold">
            ← Beranda ShapeUp
          </Link>
        </div>
      </div>

      {/* Right Signup Card */}
      <div className="w-full lg:w-[52%] xl:w-[48%] flex items-center justify-center p-5 sm:p-10">
        <div className="w-full max-w-[440px]">
          {/* Mobile Brand Header */}
          <div className="flex lg:hidden items-center justify-between mb-6">
            <Link href="/" className="flex items-center gap-2.5">
              <div className="w-9 h-9 rounded-lg bg-blue-600 flex items-center justify-center font-black text-white">
                S
              </div>
              <div>
                <div className="font-extrabold text-base text-slate-900 leading-none">ShapeUp Partner</div>
                <div className="text-[10px] font-bold uppercase tracking-widest text-slate-500 mt-0.5">
                  Affiliate Portal
                </div>
              </div>
            </Link>
            <Link href="/login?next=/partner" className="text-xs font-bold text-blue-600 hover:underline">
              Masuk →
            </Link>
          </div>

          <div className="bg-white border border-slate-200/90 rounded-2xl shadow-sm p-6 sm:p-8">
            <div className="mb-6">
              <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-blue-50 text-blue-700 text-[11px] font-bold uppercase tracking-wider mb-3">
                🤝 Daftar Akun Partner Mandiri
              </div>
              <h2 className="text-2xl font-black text-slate-900 tracking-tight">
                Buat Akun Partner
              </h2>
              <p className="text-sm text-slate-500 mt-1.5 leading-relaxed">
                Langsung masuk ke Portal Partner & dapatkan kode referral Anda tanpa harus membuat bisnis CRM.
              </p>
            </div>

            <form onSubmit={handleSubmit} className="space-y-4">
              <div>
                <label htmlFor="partner-fullName" className="block text-xs font-bold text-slate-700 mb-1.5">
                  Nama Lengkap
                </label>
                <input
                  id="partner-fullName"
                  type="text"
                  required
                  disabled={loading}
                  value={fullName}
                  onChange={(e) => setFullName(e.target.value)}
                  placeholder="Contoh: Rina Wijaya"
                  className="w-full px-3.5 py-2.5 rounded-xl bg-slate-50 border border-slate-200 text-sm font-medium text-slate-900 focus:bg-white focus:border-blue-600 focus:ring-2 focus:ring-blue-600/15 outline-none transition disabled:opacity-60"
                />
              </div>

              <div>
                <label htmlFor="partner-email" className="block text-xs font-bold text-slate-700 mb-1.5">
                  Alamat Email
                </label>
                <input
                  id="partner-email"
                  type="email"
                  required
                  disabled={loading}
                  autoComplete="email"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="nama@email.com"
                  className="w-full px-3.5 py-2.5 rounded-xl bg-slate-50 border border-slate-200 text-sm font-medium text-slate-900 focus:bg-white focus:border-blue-600 focus:ring-2 focus:ring-blue-600/15 outline-none transition disabled:opacity-60"
                />
              </div>

              <div>
                <label htmlFor="partner-password" className="block text-xs font-bold text-slate-700 mb-1.5">
                  Password
                </label>
                <div className="relative">
                  <input
                    id="partner-password"
                    type={showPassword ? 'text' : 'password'}
                    required
                    minLength={8}
                    disabled={loading}
                    autoComplete="new-password"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="Minimal 8 karakter"
                    className="w-full px-3.5 py-2.5 pr-12 rounded-xl bg-slate-50 border border-slate-200 text-sm font-medium text-slate-900 focus:bg-white focus:border-blue-600 focus:ring-2 focus:ring-blue-600/15 outline-none transition disabled:opacity-60"
                  />
                  <button
                    type="button"
                    tabIndex={-1}
                    aria-label={showPassword ? 'Sembunyikan password' : 'Lihat password'}
                    onClick={() => setShowPassword((prev) => !prev)}
                    className="absolute right-3 top-1/2 -translate-y-1/2 p-1 text-slate-400 hover:text-slate-600"
                  >
                    {showPassword ? (
                      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                        <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24" />
                        <line x1="1" y1="1" x2="23" y2="23" />
                      </svg>
                    ) : (
                      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                        <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
                        <circle cx="12" cy="12" r="3" />
                      </svg>
                    )}
                  </button>
                </div>
                {password.length > 0 && (
                  <div className="flex gap-1 mt-2">
                    {[1, 2, 3].map((lvl) => {
                      const score = password.length >= 12 ? 3 : password.length >= 8 ? 2 : 1
                      return (
                        <div
                          key={lvl}
                          className={`h-1 flex-1 rounded-full ${
                            lvl <= score
                              ? score === 1
                                ? 'bg-rose-500'
                                : score === 2
                                  ? 'bg-amber-500'
                                  : 'bg-emerald-500'
                              : 'bg-slate-200'
                          }`}
                        />
                      )
                    })}
                  </div>
                )}
              </div>

              <div>
                <label htmlFor="partner-confirm" className="block text-xs font-bold text-slate-700 mb-1.5">
                  Konfirmasi Password
                </label>
                <div className="relative">
                  <input
                    id="partner-confirm"
                    type={showConfirmPassword ? 'text' : 'password'}
                    required
                    disabled={loading}
                    autoComplete="new-password"
                    autoCapitalize="none"
                    autoCorrect="off"
                    spellCheck={false}
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    placeholder="Ulangi password di atas"
                    className={`w-full px-3.5 py-2.5 pr-12 rounded-xl bg-slate-50 border text-sm font-medium text-slate-900 focus:bg-white outline-none transition disabled:opacity-60 ${
                      confirmPassword.length > 0
                        ? confirmPassword === password
                          ? 'border-emerald-500 focus:ring-2 focus:ring-emerald-500/15'
                          : 'border-rose-500 focus:ring-2 focus:ring-rose-500/15'
                        : 'border-slate-200 focus:border-blue-600 focus:ring-2 focus:ring-blue-600/15'
                    }`}
                  />
                  <button
                    type="button"
                    tabIndex={-1}
                    aria-label={showConfirmPassword ? 'Sembunyikan konfirmasi password' : 'Lihat konfirmasi password'}
                    onClick={() => setShowConfirmPassword((prev) => !prev)}
                    className="absolute right-3 top-1/2 -translate-y-1/2 p-1 text-slate-400 hover:text-slate-600"
                  >
                    {showConfirmPassword ? (
                      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                        <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24" />
                        <line x1="1" y1="1" x2="23" y2="23" />
                      </svg>
                    ) : (
                      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                        <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
                        <circle cx="12" cy="12" r="3" />
                      </svg>
                    )}
                  </button>
                </div>
                {confirmPassword.length > 0 && (
                  <div className="mt-1.5 text-xs font-semibold">
                    {confirmPassword === password ? (
                      <span className="text-emerald-600">✓ Password cocok</span>
                    ) : (
                      <span className="text-rose-600">✕ Konfirmasi password tidak cocok</span>
                    )}
                  </div>
                )}
              </div>

              {errorMsg && (
                <div className="p-3.5 rounded-xl bg-rose-50 border border-rose-200 text-rose-700 text-xs font-semibold leading-relaxed">
                  {errorMsg}
                </div>
              )}

              {successMsg && (
                <div className="p-4 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-800 space-y-2">
                  <div className="text-sm font-bold">Pendaftaran Partner Berhasil!</div>
                  <p className="text-xs leading-relaxed">{successMsg}</p>
                  {requiresConfirmation && (
                    <Link
                      href="/login?next=/partner"
                      className="inline-flex items-center gap-1.5 mt-1 px-3.5 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold"
                    >
                      Ke Halaman Masuk Portal Partner →
                    </Link>
                  )}
                </div>
              )}

              <button
                type="submit"
                disabled={loading || password.length < 8 || (confirmPassword.length > 0 && confirmPassword !== password)}
                className="w-full py-3 px-4 rounded-xl bg-blue-600 hover:bg-blue-700 active:scale-[0.99] text-white font-bold text-sm shadow-sm shadow-blue-600/20 transition disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {loading ? 'Mengaktifkan Akun Partner...' : 'Daftar & Aktifkan Akun Partner →'}
              </button>
            </form>

            <div className="mt-6 pt-5 border-t border-slate-100 space-y-2.5 text-center text-xs text-slate-600">
              <div>
                Sudah punya akun ShapeUp CRM (Owner)?{' '}
                <Link href="/login?next=/partner" className="text-blue-600 font-bold hover:underline">
                  Masuk langsung ke Portal Partner
                </Link>
              </div>
              <div>
                Ingin mendaftar untuk bisnis CRM Anda?{' '}
                <Link href="/register" className="text-slate-700 font-bold hover:underline">
                  Daftar Akun Bisnis
                </Link>
              </div>
              <p className="text-[11px] text-slate-400 pt-1">
                Program Partner khusus untuk Pemilik Bisnis & Partner Mandiri (tidak tersedia untuk akun Staf).
              </p>
            </div>
          </div>
        </div>
      </div>
    </div>
  )
}
