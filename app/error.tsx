"use client"

import { useEffect } from 'react'
import Link from 'next/link'

export default function GlobalSegmentError({
  error,
  reset,
}: {
  error: Error & { digest?: string }
  reset: () => void
}) {
  useEffect(() => {
    console.error('[AppErrorBoundary] Unhandled route error:', error)
  }, [error])

  const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false
  const msg = (error?.message || '').toLowerCase()
  const isNetworkOrChunkError =
    isOffline ||
    msg.includes('failed to fetch') ||
    msg.includes('network') ||
    msg.includes('chunkloaderror') ||
    msg.includes('loading chunk') ||
    msg.includes('server action')

  return (
    <div className="min-h-[70vh] flex items-center justify-center p-5">
      <div className="w-full max-w-md bg-white border border-slate-200 rounded-2xl p-6 shadow-sm text-center space-y-5">
        <div className="inline-flex items-center justify-center px-3 py-1 rounded-full text-xs font-extrabold uppercase tracking-wider bg-amber-100 text-amber-900">
          {isOffline ? 'Mode Offline' : isNetworkOrChunkError ? 'Gangguan Koneksi / Pembaruan' : 'Terjadi Kendala Halaman'}
        </div>

        <h2 className="text-xl font-extrabold text-slate-900 tracking-tight">
          {isOffline
            ? 'Halaman Tidak Dapat Dimuat Saat Offline'
            : isNetworkOrChunkError
              ? 'Koneksi Terputus atau Aplikasi Baru Diperbarui'
              : 'Halaman Mengalami Kendala'}
        </h2>

        <p className="text-sm text-slate-600 leading-relaxed">
          {isOffline
            ? 'Data untuk halaman ini belum tersimpan secara lokal. Anda tetap dapat menggunakan Kasir POS atau mencoba lagi saat internet kembali aktif.'
            : 'Silakan muat ulang halaman ini. Data transaksi lokal Anda tetap tersimpan dengan aman.'}
        </p>

        <div className="flex flex-col gap-2.5 pt-1">
          <button
            type="button"
            onClick={() => {
              if (isNetworkOrChunkError) {
                window.location.reload()
              } else {
                reset()
              }
            }}
            className="w-full min-h-[44px] px-4 rounded-xl bg-blue-600 hover:bg-blue-700 text-white font-bold text-sm transition-colors cursor-pointer"
          >
            Muat Ulang Halaman
          </button>

          <Link
            href="/pos"
            className="w-full min-h-[44px] px-4 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-sm flex items-center justify-center transition-colors"
          >
            Buka Kasir POS
          </Link>

          <Link
            href="/onboarding"
            className="w-full min-h-[44px] px-4 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 font-bold text-sm flex items-center justify-center transition-colors"
          >
            Kembali ke Beranda
          </Link>
        </div>
      </div>
    </div>
  )
}
