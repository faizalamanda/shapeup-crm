"use client"

import { useState, useCallback, useEffect, useRef } from 'react'
import POSHub from './components/POSHub'
import POSWorkspace from './components/POSWorkspace'
import POSQuickBoardWorkspace from './fnb-beta/POSQuickBoardWorkspace'
import POSRetailQuickBoardWorkspace from './retail-quickboard/POSRetailQuickBoardWorkspace'
import OrderHistoryModal from '../orders/pos/components/OrderHistoryModal'
import POSOrderDetailModal from './components/POSOrderDetailModal'
import { useUserContext } from '@/components/UserContext'
import { useModalBackHandler } from '@/hooks/useModalBackHandler'
import { resolvePosMode, getFnbTemplate, getRetailTemplate } from '@/lib/pos/posMode'

export interface PreloadedPOSSession {
  activeShift: any | null
  cashierName?: string
  accounts?: any[]
  posRegisters?: any[]
}

const RETAIL_QB_URL_PARAM = 'retail_quickboard'
const HUB_CACHE_TTL_MS = 5 * 60_000

function isRetailQuickBoardUrlActive(): boolean {
  if (typeof window === 'undefined') return false
  try {
    return new URLSearchParams(window.location.search).get('view') === RETAIL_QB_URL_PARAM
  } catch {
    return false
  }
}

function syncRetailQuickBoardUrl(active: boolean): void {
  if (typeof window === 'undefined') return
  try {
    const url = new URL(window.location.href)
    if (active) {
      if (url.searchParams.get('view') === RETAIL_QB_URL_PARAM) return
      url.searchParams.set('view', RETAIL_QB_URL_PARAM)
    } else {
      if (url.searchParams.get('view') !== RETAIL_QB_URL_PARAM) return
      url.searchParams.delete('view')
    }
    const nextUrl = `${url.pathname}${url.search}${url.hash}`
    window.history.replaceState(window.history.state, '', nextUrl)
  } catch {}
}

function readCachedHubSessionForReload(
  businessId?: string,
  userId?: string
): PreloadedPOSSession | null {
  if (typeof window === 'undefined' || !businessId || !userId) return null
  const key = `su_pos_hub_v2_${businessId}`
  const isOffline = typeof navigator !== 'undefined' && navigator.onLine === false
  try {
    const raw = sessionStorage.getItem(key) || (window.localStorage ? localStorage.getItem(key) : null)
    if (!raw) return null
    const parsed = JSON.parse(raw)
    if (!parsed || !parsed.userId || parsed.userId !== userId) return null
    if (!isOffline && Date.now() - (parsed.ts || 0) > HUB_CACHE_TTL_MS) return null
    return {
      activeShift: parsed.activeShift ?? null,
      accounts: Array.isArray(parsed.accounts) ? parsed.accounts : [],
      posRegisters: Array.isArray(parsed.posRegisters) ? parsed.posRegisters : []
    }
  } catch {
    return null
  }
}

export default function POSContainer() {
  const { activeBusiness, userProfile } = useUserContext()
  const [currentView, setCurrentView] = useState<'hub' | 'workspace' | 'fnb_beta' | 'retail_quickboard'>('hub')
  const [preloadedSession, setPreloadedSession] = useState<PreloadedPOSSession | null>(null)
  const hasCheckedReloadUrlRef = useRef(false)

  // Single Unified Layanan Nota & Detail Modal State (shared by Hub & Workspace)
  const [isOrderHistoryOpen, setIsOrderHistoryOpen] = useState(false)
  const [selectedOrderForDetail, setSelectedOrderForDetail] = useState<any | null>(null)
  const [orderRefreshNonce, setOrderRefreshNonce] = useState(0)
  const [lastPatchedOrder, setLastPatchedOrder] = useState<(Record<string, any> & { id: string; _patchSeq?: number }) | null>(null)

  // Restore Retail QuickBoard on direct F5 reload of /pos?view=retail_quickboard
  // without causing Next.js SSR/client hydration mismatch, and hydrate L2 cache once userProfile.id is ready
  useEffect(() => {
    if (!activeBusiness?.id) return

    if (!hasCheckedReloadUrlRef.current) {
      hasCheckedReloadUrlRef.current = true
      if (!isRetailQuickBoardUrlActive()) return

      const modeInfo = resolvePosMode(activeBusiness)
      const retailTpl = getRetailTemplate(activeBusiness.id)
      if (!modeInfo.isRetail || retailTpl !== 'quickboard') {
        syncRetailQuickBoardUrl(false)
        return
      }
      setCurrentView('retail_quickboard')
    }

    if (currentView === 'retail_quickboard' && !preloadedSession && userProfile?.id) {
      const cached = readCachedHubSessionForReload(activeBusiness.id, userProfile.id)
      if (cached) {
        setPreloadedSession({
          ...cached,
          cashierName: cached.activeShift?.cashier_name || userProfile.full_name || 'Kasir'
        })
      }
    }
  }, [activeBusiness, currentView, preloadedSession, userProfile?.id, userProfile?.full_name])

  // Multi-Tenant Guard: close unified modals & clear preloaded session on business switch
  const prevBusinessIdRef = useRef<string | undefined>(activeBusiness?.id)
  useEffect(() => {
    if (prevBusinessIdRef.current && activeBusiness?.id && prevBusinessIdRef.current !== activeBusiness.id) {
      setIsOrderHistoryOpen(false)
      setSelectedOrderForDetail(null)
      setPreloadedSession(null)
      setLastPatchedOrder(null)
      syncRetailQuickBoardUrl(false)
      setCurrentView((v) => (v === 'fnb_beta' || v === 'retail_quickboard' ? 'hub' : v))
    }
    prevBusinessIdRef.current = activeBusiness?.id
  }, [activeBusiness?.id])

  const handleOpenWorkspace = useCallback((sessionData?: PreloadedPOSSession) => {
    if (sessionData) {
      setPreloadedSession(sessionData)
    }
    const modeInfo = resolvePosMode(activeBusiness)
    if (modeInfo.isFnb && getFnbTemplate(activeBusiness?.id) === 'quickboard') {
      syncRetailQuickBoardUrl(false)
      setCurrentView('fnb_beta')
    } else if (modeInfo.isRetail && getRetailTemplate(activeBusiness?.id) === 'quickboard') {
      setCurrentView('retail_quickboard')
    } else {
      syncRetailQuickBoardUrl(false)
      setCurrentView('workspace')
    }
  }, [activeBusiness])

  const handleBackToHub = useCallback((updatedSession?: Partial<PreloadedPOSSession>) => {
    if (updatedSession) {
      setPreloadedSession((prev) =>
        prev
          ? { ...prev, ...updatedSession }
          : {
              activeShift: updatedSession.activeShift ?? null,
              cashierName: updatedSession.cashierName,
              accounts: updatedSession.accounts,
              posRegisters: updatedSession.posRegisters
            }
      )
    }
    syncRetailQuickBoardUrl(false)
    setCurrentView('hub')
  }, [])

  const handleOrderMutated = useCallback((patched?: { id: string; [key: string]: any }) => {
    setOrderRefreshNonce((n) => n + 1)
    if (patched?.id) {
      setLastPatchedOrder({ ...patched, _patchSeq: Date.now() })
    }
  }, [])

  // Manage LIFO back navigation so pressing Back in POS Workspace / QuickBoard Beta returns to POS Hub
  useModalBackHandler(
    currentView === 'workspace' || currentView === 'fnb_beta' || currentView === 'retail_quickboard',
    handleBackToHub
  )

  // Sync ?view=retail_quickboard AFTER useModalBackHandler has pushed/popped its history entry.
  // Otherwise useModalBackHandler's 50ms cleanup history.back() lands on the prior entry with the stale query param.
  useEffect(() => {
    if (!hasCheckedReloadUrlRef.current && isRetailQuickBoardUrlActive()) return

    if (currentView === 'retail_quickboard') {
      syncRetailQuickBoardUrl(true)
      return
    }

    syncRetailQuickBoardUrl(false)
    const onPopState = () => syncRetailQuickBoardUrl(false)
    window.addEventListener('popstate', onPopState)
    const settleTimer = window.setTimeout(() => syncRetailQuickBoardUrl(false), 120)
    return () => {
      window.removeEventListener('popstate', onPopState)
      window.clearTimeout(settleTimer)
    }
  }, [currentView])

  const effectiveCashierName =
    preloadedSession?.cashierName ||
    preloadedSession?.activeShift?.cashier_name ||
    userProfile?.full_name ||
    'Kasir'

  return (
    <>
      {currentView === 'workspace' ? (
        <POSWorkspace
          onBackToHub={handleBackToHub}
          preloadedSession={preloadedSession || undefined}
          onOpenOrderHistory={() => setIsOrderHistoryOpen(true)}
          onOpenOrderDetail={(ord) => setSelectedOrderForDetail(ord)}
          orderRefreshNonce={orderRefreshNonce}
          hasExternalModalOpen={isOrderHistoryOpen || Boolean(selectedOrderForDetail)}
        />
      ) : currentView === 'fnb_beta' ? (
        <POSQuickBoardWorkspace
          onBackToHub={handleBackToHub}
          preloadedSession={preloadedSession || undefined}
          onOpenOrderHistory={() => setIsOrderHistoryOpen(true)}
          hasExternalModalOpen={isOrderHistoryOpen || Boolean(selectedOrderForDetail)}
        />
      ) : currentView === 'retail_quickboard' ? (
        <POSRetailQuickBoardWorkspace
          onBackToHub={handleBackToHub}
          preloadedSession={preloadedSession || undefined}
          onOpenOrderHistory={() => setIsOrderHistoryOpen(true)}
          hasExternalModalOpen={isOrderHistoryOpen || Boolean(selectedOrderForDetail)}
        />
      ) : (
        <POSHub
          onOpenWorkspace={handleOpenWorkspace}
          preloadedSession={preloadedSession || undefined}
          onOpenOrderHistory={() => setIsOrderHistoryOpen(true)}
          onOpenOrderDetail={(ord) => setSelectedOrderForDetail(ord)}
          orderRefreshNonce={orderRefreshNonce}
        />
      )}

      {/* Single Unified Pusat Layanan Nota & Piutang POS */}
      {isOrderHistoryOpen && activeBusiness?.id && (
        <OrderHistoryModal
          isOpen={isOrderHistoryOpen}
          onClose={() => setIsOrderHistoryOpen(false)}
          businessId={activeBusiness.id}
          timezone={activeBusiness.timezone}
          patchedOrder={lastPatchedOrder}
          onSelectOrder={(ord) => {
            setSelectedOrderForDetail(ord)
          }}
          onRefundCompleted={handleOrderMutated}
        />
      )}

      {/* Single Unified Detail Nota, Pelunasan, Retur/Tukar & Cetak Struk */}
      {selectedOrderForDetail && (
        <POSOrderDetailModal
          isOpen={Boolean(selectedOrderForDetail)}
          onClose={() => setSelectedOrderForDetail(null)}
          order={selectedOrderForDetail}
          businessId={activeBusiness?.id}
          timezone={activeBusiness?.timezone}
          businessName={activeBusiness?.name || 'ShapeUp Store'}
          cashierName={effectiveCashierName}
          currentShiftId={preloadedSession?.activeShift?.id || null}
          onRefundSuccess={handleOrderMutated}
          onOrderUpdated={handleOrderMutated}
        />
      )}
    </>
  )
}

