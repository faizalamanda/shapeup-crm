"use client"

import { useState, useSyncExternalStore } from 'react'
import Link from 'next/link'
import { getOutboxCountsSync } from '@/lib/pos/posOutboxDb'

interface OfflineLocalSnapshot {
  hasCachedSession: boolean
  activeBizName: string | null
  pendingPosCount: number
}

const SERVER_SNAPSHOT: OfflineLocalSnapshot = {
  hasCachedSession: false,
  activeBizName: null,
  pendingPosCount: 0,
}

let cachedSnapshotRaw = ''
let cachedSnapshotValue: OfflineLocalSnapshot = SERVER_SNAPSHOT

function subscribeOnlineStatus(callback: () => void): () => void {
  if (typeof window === 'undefined') return () => {}
  window.addEventListener('online', callback)
  window.addEventListener('offline', callback)
  return () => {
    window.removeEventListener('online', callback)
    window.removeEventListener('offline', callback)
  }
}

function getOnlineSnapshot(): boolean {
  return typeof navigator !== 'undefined' ? navigator.onLine : false
}

function subscribeStorageSnapshot(callback: () => void): () => void {
  if (typeof window === 'undefined') return () => {}
  window.addEventListener('storage', callback)
  return () => window.removeEventListener('storage', callback)
}

function getLocalSessionSnapshot(): OfflineLocalSnapshot {
  if (typeof window === 'undefined' || !window.localStorage) return SERVER_SNAPSHOT
  try {
    const profile = localStorage.getItem('su_cached_user_profile') || ''
    const activeBizRaw = localStorage.getItem('su_cached_active_biz') || ''
    const businessesRaw = localStorage.getItem('su_cached_businesses') || ''
    const activeBiz = activeBizRaw ? JSON.parse(activeBizRaw) : null
    const counts = activeBiz?.id ? getOutboxCountsSync(activeBiz.id) : { pending: 0, failed: 0 }
    const pendingPosCount = counts.pending + counts.failed
    const rawKey = `${Boolean(profile)}|${businessesRaw.length}|${activeBiz?.id || ''}|${activeBiz?.name || ''}|${pendingPosCount}`
    if (rawKey === cachedSnapshotRaw) return cachedSnapshotValue

    const businesses = businessesRaw ? JSON.parse(businessesRaw) : []
    cachedSnapshotRaw = rawKey
    cachedSnapshotValue = {
      hasCachedSession: Boolean(profile && Array.isArray(businesses) && businesses.length > 0),
      activeBizName: activeBiz?.name || null,
      pendingPosCount,
    }
    return cachedSnapshotValue
  } catch {
    return SERVER_SNAPSHOT
  }
}

export default function OfflineFallbackPage() {
  const isOnline = useSyncExternalStore(subscribeOnlineStatus, getOnlineSnapshot, () => false)
  const { hasCachedSession, activeBizName, pendingPosCount } = useSyncExternalStore(
    subscribeStorageSnapshot,
    getLocalSessionSnapshot,
    () => SERVER_SNAPSHOT
  )
  const [checking, setChecking] = useState(false)

  const handleRetry = () => {
    setChecking(true)
    if (typeof window !== 'undefined') {
      if (window.history.length > 1) {
        window.history.back()
        setTimeout(() => {
          window.location.reload()
        }, 400)
      } else {
        window.location.href = hasCachedSession ? '/onboarding' : '/login'
      }
    }
  }

  return (
    <div
      className="min-h-screen bg-slate-950 text-slate-100 flex items-center justify-center p-5"
      style={{
        paddingLeft: 'max(1.25rem, env(safe-area-inset-left, 0px))',
        paddingRight: 'max(1.25rem, env(safe-area-inset-right, 0px))',
        paddingTop: 'max(1.25rem, env(safe-area-inset-top, 0px))',
        paddingBottom: 'max(1.25rem, env(safe-area-inset-bottom, 0px))',
      }}
    >
      <div className="w-full max-w-md bg-slate-900 border border-slate-700 rounded-2xl p-7 shadow-xl space-y-6">
        <div className="text-center space-y-3">
          <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full text-xs font-extrabold uppercase tracking-wider bg-amber-400 text-slate-950">
            <span className={`w-2 h-2 rounded-full ${isOnline ? 'bg-emerald-700' : 'bg-slate-950'}`} />
            {isOnline ? 'Koneksi Kembali Tersambung' : 'Mode Offline'}
          </div>

          <h1 className="text-2xl font-extrabold text-white tracking-tight">
            {isOnline ? 'Internet Sudah Aktif' : 'Halaman Belum Tersedia Offline'}
          </h1>

          <p className="text-sm text-slate-300 leading-relaxed">
            {isOnline
              ? 'Perangkat Anda sudah terhubung kembali ke internet. Tekan tombol di bawah untuk melanjutkan.'
              : hasCachedSession
                ? 'Halaman yang baru Anda buka belum tersimpan di cache lokal perangkat. Anda tetap bisa membuka Kasir POS atau halaman utama menggunakan data lokal.'
                : 'Belum ada sesi akun tersimpan di perangkat ini. Hubungkan ke internet sekali untuk masuk, setelah itu aplikasi siap digunakan saat offline.'}
          </p>
        </div>

        {hasCachedSession && (
          <div className="bg-slate-800 border border-slate-700 rounded-xl p-4 text-xs space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-slate-400 font-semibold">Unit Bisnis Lokal</span>
              <span className="text-white font-bold truncate max-w-[200px]">
                {activeBizName || 'Tersimpan di perangkat'}
              </span>
            </div>
            {pendingPosCount > 0 && (
              <div className="flex items-center justify-between gap-2 pt-1 border-t border-slate-700">
                <span className="text-amber-300 font-semibold">Antrean Transaksi POS</span>
                <span className="text-amber-300 font-extrabold">{pendingPosCount} nota menunggu sync</span>
              </div>
            )}
          </div>
        )}

        <div className="flex flex-col gap-3">
          <button
            type="button"
            onClick={handleRetry}
            disabled={checking}
            className="w-full min-h-[46px] px-4 rounded-xl bg-blue-600 hover:bg-blue-700 active:bg-blue-800 text-white font-bold text-sm transition-colors cursor-pointer disabled:opacity-60"
          >
            {checking ? 'Memeriksa Koneksi...' : 'Coba Muat Ulang'}
          </button>

          {hasCachedSession && (
            <>
              <Link
                href="/pos"
                className="w-full min-h-[46px] px-4 rounded-xl bg-emerald-600 hover:bg-emerald-700 active:bg-emerald-800 text-white font-bold text-sm flex items-center justify-center transition-colors"
              >
                Buka Kasir POS (Mode Offline)
              </Link>

              <Link
                href="/onboarding"
                className="w-full min-h-[46px] px-4 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-100 border border-slate-600 font-bold text-sm flex items-center justify-center transition-colors"
              >
                Ke Halaman Utama
              </Link>
            </>
          )}

          {!hasCachedSession && (
            <Link
              href="/login"
              className="w-full min-h-[46px] px-4 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-100 border border-slate-600 font-bold text-sm flex items-center justify-center transition-colors"
            >
              Ke Halaman Masuk (Login)
            </Link>
          )}

          <button
            type="button"
            onClick={() => window.history.back()}
            className="w-full min-h-[44px] px-4 rounded-xl bg-transparent hover:bg-slate-800 text-slate-300 font-semibold text-xs transition-colors cursor-pointer"
          >
            Kembali ke Halaman Sebelumnya
          </button>
        </div>
      </div>
    </div>
  )
}
