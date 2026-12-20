"use client"

import { useState, useCallback, useEffect, useRef } from 'react'
import POSHub from './components/POSHub'
import POSWorkspace from './components/POSWorkspace'
import POSQuickBoardWorkspace from './fnb-beta/POSQuickBoardWorkspace'
import OrderHistoryModal from '../orders/pos/components/OrderHistoryModal'
import POSOrderDetailModal from './components/POSOrderDetailModal'
import { useUserContext } from '@/components/UserContext'
import { useModalBackHandler } from '@/hooks/useModalBackHandler'
import { resolvePosMode, getFnbTemplate } from '@/lib/pos/posMode'

export interface PreloadedPOSSession {
  activeShift: any | null
  cashierName?: string
  accounts?: any[]
  posRegisters?: any[]
}

export default function POSContainer() {
  const { activeBusiness, userProfile } = useUserContext()
  const [currentView, setCurrentView] = useState<'hub' | 'workspace' | 'fnb_beta'>('hub')
  const [preloadedSession, setPreloadedSession] = useState<PreloadedPOSSession | null>(null)

  // Single Unified Layanan Nota & Detail Modal State (shared by Hub & Workspace)
  const [isOrderHistoryOpen, setIsOrderHistoryOpen] = useState(false)
  const [selectedOrderForDetail, setSelectedOrderForDetail] = useState<any | null>(null)
  const [orderRefreshNonce, setOrderRefreshNonce] = useState(0)
  const [lastPatchedOrder, setLastPatchedOrder] = useState<(Record<string, any> & { id: string; _patchSeq?: number }) | null>(null)

  // Multi-Tenant Guard: close unified modals & clear preloaded session on business switch
  const prevBusinessIdRef = useRef<string | undefined>(activeBusiness?.id)
  useEffect(() => {
    if (prevBusinessIdRef.current && activeBusiness?.id && prevBusinessIdRef.current !== activeBusiness.id) {
      setIsOrderHistoryOpen(false)
      setSelectedOrderForDetail(null)
      setPreloadedSession(null)
      setLastPatchedOrder(null)
      setCurrentView((v) => (v === 'fnb_beta' ? 'hub' : v))
    }
    prevBusinessIdRef.current = activeBusiness?.id
  }, [activeBusiness?.id])

  const handleOpenWorkspace = useCallback((sessionData?: PreloadedPOSSession) => {
    if (sessionData) {
      setPreloadedSession(sessionData)
    }
    const modeInfo = resolvePosMode(activeBusiness)
    const template = getFnbTemplate(activeBusiness?.id)
    if (modeInfo.isFnb && template === 'quickboard') {
      setCurrentView('fnb_beta')
    } else {
      setCurrentView('workspace')
    }
  }, [activeBusiness])

  const handleBackToHub = useCallback((updatedSession?: Partial<PreloadedPOSSession>) => {
    if (updatedSession) {
      setPreloadedSession((prev) => (prev ? { ...prev, ...updatedSession } : null))
    }
    setCurrentView('hub')
  }, [])

  const handleOrderMutated = useCallback((patched?: { id: string; [key: string]: any }) => {
    setOrderRefreshNonce((n) => n + 1)
    if (patched?.id) {
      setLastPatchedOrder({ ...patched, _patchSeq: Date.now() })
    }
  }, [])

  // Manage LIFO back navigation so pressing Back in POS Workspace / QuickBoard Beta returns to POS Hub
  useModalBackHandler(currentView === 'workspace' || currentView === 'fnb_beta', handleBackToHub)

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

