"use client"

import { useState, useEffect, useMemo, useCallback, useRef } from 'react'
import { createPortal } from 'react-dom'
import {
  ArrowLeft,
  ShapeUpBrandMark,
  Barcode,
  Search,
  RefreshCw,
  PauseCircle,
  FileText,
  Tag,
  StickyNote,
  Trash2,
  User,
  ChevronDown,
  Grid,
  CheckCircle2,
  AlertCircle,
  X,
  KeyRound,
  ShoppingBag,
  Plus
} from './RetailIcons'
import { supabase } from '@/lib/supabase'
import { useUserContext } from '@/components/UserContext'
import { usePosCatalog } from '@/lib/posCatalogStore'
import { useCustomerDirectory, matchesCustomerQuery, notifyCustomerDirectoryUpdate } from '@/lib/customerDirectoryStore'
import { useModalBackHandler } from '@/hooks/useModalBackHandler'
import { useComboboxNavigation } from '@/hooks/useComboboxNavigation'
import { rankProductsByQuery } from '@/lib/productSearchHelper'
import {
  playPosBeep,
  parseBarcodeQuantityPrefix,
  buildSkuIndexMap,
  findExactSkuFromIndex,
  findExactSkuMatch,
  getRemainingAllowedQty,
  getCartProductQty
} from '@/lib/pos/posScanAndStock'
import {
  computePosCartTotals,
  reIndexItemAuthorizations,
  collectCartAuthorizations,
  applyCartLineWholesale,
  isCartLinePriceGuarded,
  validatePosCartBeforePayment,
  openPosShiftRequest,
  closePosShiftRequest,
  fetchPosSessionBootstrap,
  fetchCustomerUnpaidReceivables,
  buildPriorDebtReceiptFields
} from '@/lib/pos/posWorkspaceEngine'
import {
  createCheckoutAttemptId,
  allocateLocalPosOrderNumber,
  hydrateLocalSequenceCounter,
  submitPosCheckout,
  flushOfflineOrderQueue,
  startOutboxBackgroundSync,
  getOutboxCountsSync,
  subscribeOutboxChanged
} from '@/lib/pos/posCheckoutService'
import {
  resolveInheritedItemCost,
  buildOrderItemsPayload,
  mapCartToSplitItems,
  normalizeHeldOrderCart,
  saveHoldOrderRequest,
  deleteHoldOrderRequest
} from '@/lib/pos/posCartPayloadHelper'
import { ReceiptData, warmUpBluetoothPrinter } from '@/lib/pos/printerAdapter'
import { buildReceiptDataFromOrder, buildHoldOrderReceiptData } from '@/lib/pos/receiptDataBuilder'
import RetailCartTable, { type RetailCartLine } from './RetailCartTable'
import RetailPriceCheckModal from './RetailPriceCheckModal'
import RetailCustomItemModal from './RetailCustomItemModal'
import VariantSelectorModal from '../components/VariantSelectorModal'
import CashPaymentModal, { type PaymentResult } from '../components/CashPaymentModal'
import PaymentSuccessView from '../components/PaymentSuccessView'
import ShiftModal from '../components/ShiftModal'
import HoldModal from '../components/HoldModal'
import ReceiptPreviewModal from '../components/ReceiptPreviewModal'
import CartItemEditModal from '../components/CartItemEditModal'
import GlobalDiscountModal from '../components/GlobalDiscountModal'
import OrderNoteModal from '../components/OrderNoteModal'
import PriceAuthorizationModal, { AuthorizationRecord } from '../components/PriceAuthorizationModal'
import { PriceGuardSettings, DEFAULT_PRICE_GUARD_SETTINGS } from '@/lib/priceGuard/types'
import AddCustomerModal from '../../orders/pos/components/AddCustomerModal'
import POSBluetoothStatusBar from '../components/POSBluetoothStatusBar'
import POSBluetoothQuickReconnectModal from '../components/POSBluetoothQuickReconnectModal'

const MAX_DROPDOWN_ITEMS = 50
const MAX_VISIBLE_CUSTOMERS = 50

interface POSRetailQuickBoardWorkspaceProps {
  onBackToHub: (updatedSession?: any) => void
  preloadedSession?: {
    activeShift?: any | null
    cashierName?: string
    accounts?: any[]
    posRegisters?: any[]
  }
  onOpenOrderHistory: () => void
  hasExternalModalOpen?: boolean
}

function formatIDR(val: number): string {
  return `Rp ${Math.round(Number(val) || 0).toLocaleString('id-ID')}`
}

export default function POSRetailQuickBoardWorkspace({
  onBackToHub,
  preloadedSession,
  onOpenOrderHistory,
  hasExternalModalOpen = false
}: POSRetailQuickBoardWorkspaceProps) {
  const { activeBusiness, userProfile: ctxProfile } = useUserContext()
  const businessId = activeBusiness?.id || ''

  const [activeShift, setActiveShift] = useState<any | null>(preloadedSession?.activeShift ?? null)
  const [accounts, setAccounts] = useState<any[]>(preloadedSession?.accounts || [])
  const [posRegisters, setPosRegisters] = useState<any[]>(preloadedSession?.posRegisters || [])
  const cashierName =
    preloadedSession?.cashierName ||
    activeShift?.cashier_name ||
    ctxProfile?.full_name ||
    'Kasir'

  // Reactive POS Catalog Store (0ms L1/L2 cache + BroadcastChannel)
  const {
    products,
    categories,
    loading: catalogLoading,
    isSyncing: catalogSyncing,
    refresh: refreshCatalog,
    updateLocalStock,
    searchServer: searchCatalogServer
  } = usePosCatalog(supabase, businessId)

  // Reactive Customer Directory (0ms L1/L2 cache + symmetric 08 <-> 628 search)
  const { customers } = useCustomerDirectory({ businessId })

  // Cart & Selection State
  const [cart, setCart] = useState<RetailCartLine[]>([])
  const [selectedCartIndex, setSelectedCartIndex] = useState<number | null>(null)
  const [selectedCustomer, setSelectedCustomer] = useState<any | null>(null)
  const [globalDiscountType, setGlobalDiscountType] = useState<'nominal' | 'percent'>('nominal')
  const [globalDiscountValue, setGlobalDiscountValue] = useState<string>('')
  const [orderNote, setOrderNote] = useState<string>('')
  const [activeHoldId, setActiveHoldId] = useState<string | null>(null)
  const [heldOrders, setHeldOrders] = useState<any[]>([])
  const [isHoldingOrder, setIsHoldingOrder] = useState(false)

  // Smart Scan / Search Bar State
  const [scanInput, setScanInput] = useState('')
  const [isSearchingServer, setIsSearchingServer] = useState(false)
  const [scanToast, setScanToast] = useState<{ kind: 'success' | 'error' | 'info'; message: string } | null>(null)
  const [orderLookupBanner, setOrderLookupBanner] = useState<string | null>(null)
  const scanInputRef = useRef<HTMLInputElement | null>(null)
  const scanToastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastBarcodeSubmitAtRef = useRef<number>(0)
  const silentRevalidateCooldownRef = useRef<Map<string, number>>(new Map())

  // Price Guard & Authorizations
  const [priceGuardSettings, setPriceGuardSettings] = useState<PriceGuardSettings>(DEFAULT_PRICE_GUARD_SETTINGS)
  const [authorizations, setAuthorizations] = useState<Map<string, AuthorizationRecord>>(new Map())
  const [authModalState, setAuthModalState] = useState<{
    isOpen: boolean
    type: 'line_item_price' | 'global_discount'
    title: string
    targetDescription: string
    productId?: string | null
    proposedPrice?: number
    currentPrice?: number
    discountApplied?: number
    itemIndex?: number
    onSuccessCallback?: (authRecord: AuthorizationRecord) => void
  }>({
    isOpen: false,
    type: 'line_item_price',
    title: '',
    targetDescription: ''
  })

  // Modals State
  const [variantModalProduct, setVariantModalProduct] = useState<any | null>(null)
  const [editCartIndex, setEditCartIndex] = useState<number | null>(null)
  const [isGlobalDiscountOpen, setIsGlobalDiscountOpen] = useState(false)
  const [isOrderNoteOpen, setIsOrderNoteOpen] = useState(false)
  const [isHoldModalOpen, setIsHoldModalOpen] = useState(false)
  const [isShiftModalOpen, setIsShiftModalOpen] = useState(false)
  const [isPaymentModalOpen, setIsPaymentModalOpen] = useState(false)
  const [isSuccessOpen, setIsSuccessOpen] = useState(false)
  const [isCustomerPickerOpen, setIsCustomerPickerOpen] = useState(false)
  const [customerSearch, setCustomerSearch] = useState('')
  const [isAddCustomerOpen, setIsAddCustomerOpen] = useState(false)
  const [isPreviewReceiptOpen, setIsPreviewReceiptOpen] = useState(false)
  const [previewReceipt, setPreviewReceipt] = useState<ReceiptData | null>(null)
  const [isBluetoothQuickOpen, setIsBluetoothQuickOpen] = useState(false)
  const [isClearConfirmOpen, setIsClearConfirmOpen] = useState(false)
  const [priceCheckModal, setPriceCheckModal] = useState<{
    isOpen: boolean
    tab: 'price_check' | 'catalog'
  }>({ isOpen: false, tab: 'price_check' })
  const [isCustomItemOpen, setIsCustomItemOpen] = useState(false)

  // Checkout / Receipt / Outbox State
  const [checkingOut, setCheckingOut] = useState(false)
  const [receiptData, setReceiptData] = useState<ReceiptData | null>(null)
  const [lastCreatedOrderId, setLastCreatedOrderId] = useState<string | null>(null)
  const [lastAttemptId, setLastAttemptId] = useState<string | null>(null)
  const [isSyncingOrderNumber, setIsSyncingOrderNumber] = useState(false)
  const [outboxCounts, setOutboxCounts] = useState({ pending: 0, failed: 0 })

  // Register nested sub-modals with LIFO back navigation
  useModalBackHandler(isCustomerPickerOpen, () => setIsCustomerPickerOpen(false))
  useModalBackHandler(isClearConfirmOpen, () => setIsClearConfirmOpen(false))

  // Sync preloadedSession changes (e.g., when POSContainer hydrates L2 cache on reload)
  useEffect(() => {
    if (!preloadedSession) return
    if (preloadedSession.activeShift !== undefined) {
      setActiveShift((prev: any) => prev ?? preloadedSession.activeShift ?? null)
    }
    if (Array.isArray(preloadedSession.accounts) && preloadedSession.accounts.length > 0) {
      setAccounts((prev) => (prev.length > 0 ? prev : preloadedSession.accounts!))
    }
    if (Array.isArray(preloadedSession.posRegisters) && preloadedSession.posRegisters.length > 0) {
      setPosRegisters((prev) => (prev.length > 0 ? prev : preloadedSession.posRegisters!))
    }
  }, [preloadedSession])

  const showToast = useCallback((kind: 'success' | 'error' | 'info', message: string) => {
    setScanToast({ kind, message })
    if (scanToastTimerRef.current) clearTimeout(scanToastTimerRef.current)
    scanToastTimerRef.current = setTimeout(() => {
      setScanToast(null)
    }, 2400)
  }, [])

  const focusScanInputOnDesktop = useCallback(() => {
    if (typeof window !== 'undefined' && window.innerWidth >= 768) {
      scanInputRef.current?.focus()
    }
  }, [])

  const [isModernDesktopGpu, setIsModernDesktopGpu] = useState(false)
  useEffect(() => {
    if (typeof window === 'undefined') return
    const reducedMotion = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    if (reducedMotion) return
    const cores = typeof navigator !== 'undefined' && typeof navigator.hardwareConcurrency === 'number'
      ? navigator.hardwareConcurrency
      : 4
    const mem = typeof navigator !== 'undefined' && typeof (navigator as any).deviceMemory === 'number'
      ? (navigator as any).deviceMemory
      : 4
    if (cores >= 4 && mem >= 4) {
      setIsModernDesktopGpu(true)
    }
  }, [])

  useEffect(() => {
    return () => {
      if (scanToastTimerRef.current) clearTimeout(scanToastTimerRef.current)
    }
  }, [])

  // O(1) Catalog Lookup Maps
  const productByIdMap = useMemo(() => {
    const map = new Map<string, any>()
    for (const p of products) {
      if (p?.id) map.set(p.id, p)
    }
    return map
  }, [products])

  const skuIndexMap = useMemo(() => buildSkuIndexMap(products), [products])

  // Customer Unpaid Receivables (FIFO Waterfall parity with Classic POS)
  const [customerUnpaidOrders, setCustomerUnpaidOrders] = useState<any[]>([])
  useEffect(() => {
    let cancelled = false
    const custId = selectedCustomer?.id
    if (!businessId || !custId || custId === 'guest') {
      setCustomerUnpaidOrders([])
      return
    }
    fetchCustomerUnpaidReceivables(businessId, custId).then((list) => {
      if (!cancelled) setCustomerUnpaidOrders(list)
    })
    return () => {
      cancelled = true
    }
  }, [businessId, selectedCustomer?.id])

  // Initial secondary hydration via shared posWorkspaceEngine (shift fallback, holds, price guard, outbox)
  useEffect(() => {
    if (!businessId) return
    let cancelled = false

    hydrateLocalSequenceCounter(businessId, activeBusiness?.timezone, cashierName).catch(() => {})
    startOutboxBackgroundSync(businessId)
    setOutboxCounts(getOutboxCountsSync(businessId))
    const unsubOutbox = subscribeOutboxChanged(businessId, () => {
      setOutboxCounts(getOutboxCountsSync(businessId))
    })

    fetchPosSessionBootstrap(supabase, businessId).then((boot) => {
      if (cancelled) return
      if (boot.activeShift !== undefined) setActiveShift(boot.activeShift)
      if (Array.isArray(boot.accounts) && boot.accounts.length > 0) setAccounts(boot.accounts)
      if (Array.isArray(boot.posRegisters) && boot.posRegisters.length > 0) setPosRegisters(boot.posRegisters)
      if (Array.isArray(boot.heldOrders)) setHeldOrders(boot.heldOrders)
      if (boot.priceGuardSettings) setPriceGuardSettings(boot.priceGuardSettings)
    })

    // Auto-focus scan input on desktop mount
    const focusTimer = setTimeout(() => {
      if (typeof window !== 'undefined' && window.innerWidth >= 768) {
        scanInputRef.current?.focus()
      }
    }, 80)

    return () => {
      cancelled = true
      clearTimeout(focusTimer)
      unsubOutbox()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [businessId])

  // Keep selectedCartIndex within bounds
  useEffect(() => {
    if (cart.length === 0) {
      setSelectedCartIndex(null)
    } else if (selectedCartIndex === null || selectedCartIndex >= cart.length) {
      setSelectedCartIndex(cart.length - 1)
    }
  }, [cart.length, selectedCartIndex])

  // Shared Price Guard & Wholesale Helpers (Single Source of Truth)
  const isItemGuarded = useCallback(
    (line: RetailCartLine) => isCartLinePriceGuarded(line, priceGuardSettings),
    [priceGuardSettings]
  )

  const getItemCostPrice = useCallback((line: RetailCartLine) => {
    return resolveInheritedItemCost(line.product, line.selectedVariant, line.selectedModifiers)
  }, [])

  const applyWholesalePricing = useCallback(
    (line: RetailCartLine, nextQty: number): RetailCartLine => applyCartLineWholesale(line, nextQty),
    []
  )

  // Silent background stock revalidation on stock rejection
  const triggerSilentStockRevalidate = useCallback(
    (product: any) => {
      if (!product?.id || (typeof navigator !== 'undefined' && navigator.onLine === false)) return
      const key = String(product.id)
      const now = Date.now()
      const last = silentRevalidateCooldownRef.current.get(key) || 0
      if (now - last < 10_000) return
      silentRevalidateCooldownRef.current.set(key, now)
      const q = String(product.sku || product.name || '').trim()
      if (q.length >= 2) {
        searchCatalogServer(q).catch(() => {})
      }
    },
    [searchCatalogServer]
  )

  // Add Product / Variant to Cart with Strict Stock Guard + Wholesale Tiering
  const addLineToCart = useCallback(
    (
      incomingProduct: any,
      selectedVariant: any | null = null,
      selectedModifiers: any[] = [],
      addQty = 1,
      note?: string,
      preferIncomingProduct = false
    ): boolean => {
      if (!incomingProduct) return false
      const freshProduct = preferIncomingProduct
        ? incomingProduct
        : productByIdMap.get(incomingProduct.id) || incomingProduct

      if (freshProduct.stock_type === 'unavailable') {
        playPosBeep('error')
        showToast('error', `${freshProduct.name} sedang tidak tersedia`)
        return false
      }

      const freshVariant =
        selectedVariant && !preferIncomingProduct && Array.isArray(freshProduct.product_variants)
          ? freshProduct.product_variants.find((v: any) => v.id === selectedVariant.id) || selectedVariant
          : selectedVariant

      const safeAddQty = Math.max(1, Math.floor(Number(addQty) || 1))
      const remaining = getRemainingAllowedQty(cart as any, freshProduct, freshVariant || null)
      if (remaining !== null && remaining < safeAddQty) {
        playPosBeep('error')
        showToast(
          'error',
          remaining <= 0
            ? `Stok habis: ${freshProduct.name}`
            : `Stok tersisa ${remaining} untuk ${freshProduct.name}`
        )
        triggerSilentStockRevalidate(freshProduct)
        return false
      }

      const modKey = JSON.stringify(
        (selectedModifiers || []).map((m) => m?.id || m?.option_name || m?.name).sort()
      )

      const matchLine = (line: RetailCartLine) => {
        if (line.product?.id !== freshProduct.id) return false
        if ((line.selectedVariant?.id || null) !== (freshVariant?.id || null)) return false
        if ((line.note || '') !== (note || '')) return false
        const lineModKey = JSON.stringify(
          (line.selectedModifiers || []).map((m) => m?.id || m?.option_name || m?.name).sort()
        )
        return lineModKey === modKey
      }

      const preExistingIdx = cart.findIndex(matchLine)
      const targetIndex = preExistingIdx >= 0 ? preExistingIdx : cart.length

      setCart((prev) => {
        const existingIdx = prev.findIndex(matchLine)
        if (existingIdx >= 0) {
          return prev.map((line, i) =>
            i === existingIdx ? applyWholesalePricing(line, line.quantity + safeAddQty) : line
          )
        }

        const basePrice = freshVariant
          ? Number(freshVariant.price ?? freshProduct.price ?? 0)
          : Number(freshProduct.price ?? 0)
        const newLine: RetailCartLine = applyWholesalePricing(
          {
            product: freshProduct,
            selectedVariant: freshVariant || null,
            selectedModifiers: selectedModifiers || [],
            quantity: safeAddQty,
            finalPrice: basePrice,
            discount: 0,
            note: note || undefined
          },
          safeAddQty
        )
        return [...prev, newLine]
      })

      setSelectedCartIndex(targetIndex)
      playPosBeep('success')
      const label = freshVariant?.name ? `${freshProduct.name} - ${freshVariant.name}` : freshProduct.name
      showToast('success', `+${safeAddQty} ${label}`)
      return true
    },
    [cart, productByIdMap, applyWholesalePricing, showToast, triggerSilentStockRevalidate]
  )

  // Handle clicking/selecting a product from dropdown or catalog modal
  const handleSelectCatalogProduct = useCallback(
    (product: any, matchedVariant: any | null = null, qty = 1, preferIncomingProduct = false) => {
      if (!product) return
      const fresh = preferIncomingProduct ? product : productByIdMap.get(product.id) || product

      if (fresh.stock_type === 'unavailable') {
        playPosBeep('error')
        showToast('error', `${fresh.name} sedang tidak tersedia`)
        return
      }

      const hasRequiredModifiers =
        Array.isArray(fresh.product_modifiers) && fresh.product_modifiers.some((m: any) => Boolean(m?.required))
      const variants = Array.isArray(fresh.product_variants) ? fresh.product_variants : []

      // Direct variant SKU resolution if no required modifiers (Contract #12)
      if (matchedVariant && !hasRequiredModifiers) {
        addLineToCart(fresh, matchedVariant, [], qty, undefined, preferIncomingProduct)
        return
      }

      if ((fresh.has_variants || variants.length > 0 || hasRequiredModifiers) && !matchedVariant) {
        setVariantModalProduct(fresh)
        return
      }

      if (hasRequiredModifiers) {
        setVariantModalProduct(fresh)
        return
      }

      addLineToCart(fresh, null, [], qty, undefined, preferIncomingProduct)
    },
    [productByIdMap, addLineToCart, showToast]
  )

  // Update quantity on a cart row (+ / -) with Stock Guard + Wholesale Tiering
  const handleUpdateQty = useCallback(
    (index: number, delta: number) => {
      const line = cart[index]
      if (!line) return
      const nextQty = line.quantity + delta
      if (nextQty <= 0) {
        setAuthorizations((prev) => reIndexItemAuthorizations(prev, index))
        setCart((prev) => prev.filter((_, i) => i !== index))
        return
      }

      if (delta > 0) {
        const fresh = productByIdMap.get(line.product?.id) || line.product
        const freshVariant =
          line.selectedVariant && Array.isArray(fresh?.product_variants)
            ? fresh.product_variants.find((v: any) => v.id === line.selectedVariant.id) || line.selectedVariant
            : line.selectedVariant
        const remaining = getRemainingAllowedQty(cart as any, fresh, freshVariant || null)
        if (remaining !== null && remaining < delta) {
          playPosBeep('error')
          showToast('error', `Stok maksimal tercapai untuk ${line.product?.name}`)
          triggerSilentStockRevalidate(fresh)
          return
        }
      }

      setCart((prev) =>
        prev.map((item, i) => (i === index ? applyWholesalePricing(item, nextQty) : item))
      )
    },
    [cart, productByIdMap, applyWholesalePricing, showToast, triggerSilentStockRevalidate]
  )

  const handleRemoveCartRow = useCallback((index: number) => {
    setAuthorizations((prev) => reIndexItemAuthorizations(prev, index))
    setCart((prev) => prev.filter((_, i) => i !== index))
  }, [])

  // Custom Item / Biaya Lain (100% aligned with legacy POSWorkspace schema)
  const handleAddCustomItem = useCallback(
    (name: string, price: number) => {
      const cleanName = name.trim() || 'Item Manual / Custom'
      const cleanPrice = Math.max(0, Math.round(Number(price || 0)))
      if (cleanPrice <= 0) return

      const targetIndex = cart.length
      setCart((prev) => [
        ...prev,
        {
          product: {
            id: `custom-${Date.now()}`,
            name: cleanName,
            sku: 'CUSTOM',
            type: 'service',
            stock_type: 'available',
            price: cleanPrice
          },
          quantity: 1,
          finalPrice: cleanPrice,
          discount: 0
        }
      ])
      setSelectedCartIndex(targetIndex)
      playPosBeep('success')
      showToast('success', `+1 ${cleanName}`)
    },
    [cart.length, showToast]
  )

  const sellableProducts = useMemo(
    () => products.filter((p) => p && p.is_sellable !== false),
    [products]
  )

  // Inline Search Dropdown Candidates (BM25F ranked, DOM Windowed max 50)
  const searchDropdownResults = useMemo(() => {
    const raw = scanInput.trim()
    if (!raw) return []
    const parsed = parseBarcodeQuantityPrefix(raw)
    const q = parsed.code
    if (q.length < 1) return []
    return rankProductsByQuery(sellableProducts, q).slice(0, MAX_DROPDOWN_ITEMS)
  }, [scanInput, sellableProducts])

  const parsedScanPreview = useMemo(() => parseBarcodeQuantityPrefix(scanInput), [scanInput])

  // Combobox Navigation for Inline Dropdown (Zero-Latency UX §2)
  const {
    isOpen: isDropdownOpen,
    setIsOpen: setIsDropdownOpen,
    activeIndex: dropdownActiveIndex,
    setActiveIndex: setDropdownActiveIndex,
    dropdownStyle,
    containerRef: searchContainerRef,
    dropdownRef: searchDropdownRef,
    itemRefs: searchItemRefs
  } = useComboboxNavigation({
    itemCount: searchDropdownResults.length,
    searchQuery: scanInput,
    minWidth: 360,
    onSelectIndex: (idx) => {
      const target = searchDropdownResults[idx]
      if (!target) return
      const qty = parsedScanPreview.hasPrefix ? parsedScanPreview.quantity : 1
      handleSelectCatalogProduct(target, null, qty)
      setScanInput('')
      setIsDropdownOpen(false)
      setOrderLookupBanner(null)
      scanInputRef.current?.focus()
    },
    onEscape: () => {
      setIsDropdownOpen(false)
      setScanInput('')
      setOrderLookupBanner(null)
    }
  })

  // LIFO Back Navigation for inline product search dropdown on mobile/tablet
  useModalBackHandler(isDropdownOpen, () => setIsDropdownOpen(false))
  const hasUserNavigatedDropdownRef = useRef(false)
  const hidBufferRef = useRef('')
  const hidLastKeyTimeRef = useRef(0)
  const scanRequestSeqRef = useRef(0)
  const isHoldingRef = useRef(false)
  const isCheckingOutRef = useRef(false)

  // Fast 0ms Exact-SKU Barcode Handler (supports qty*SKU + online server fallback on miss)
  const handleBarcodeOrSkuSubmit = useCallback(
    async (rawQuery: string, source: 'input_enter' | 'global_scanner') => {
      const trimmed = String(rawQuery || '').trim()
      if (!trimmed) return

      const reqSeq = ++scanRequestSeqRef.current
      lastBarcodeSubmitAtRef.current = Date.now()
      setOrderLookupBanner(null)

      const { quantity, code } = parseBarcodeQuantityPrefix(trimmed)
      if (!code) return

      // 1. O(1) synchronous exact SKU lookup in RAM
      const localMatch = findExactSkuFromIndex(skuIndexMap, code)
      if (localMatch.status === 'single') {
        handleSelectCatalogProduct(localMatch.product, localMatch.matchedVariant, quantity)
        if (source === 'input_enter') {
          setScanInput('')
          setIsDropdownOpen(false)
          scanInputRef.current?.focus()
        }
        return
      }

      if (localMatch.status === 'multiple') {
        playPosBeep('error')
        showToast('error', `Ditemukan ${localMatch.count} produk dengan SKU "${code}". Pilih manual dari daftar.`)
        if (source === 'input_enter') setIsDropdownOpen(true)
        return
      }

      // 2. Check if looks like a POS Order Number (POS-... or #1234+)
      if (/^(pos-|#?\d{4,})$/i.test(code) && !/\s/.test(code)) {
        const isDefinitelyOrder = /^pos-/i.test(code)
        if (isDefinitelyOrder) {
          setOrderLookupBanner(code)
          setIsDropdownOpen(false)
          return
        }
      }

      // 3. Online Server Fallback on Scan Miss (only if no spaces & len >= 3)
      const isOnline = typeof navigator === 'undefined' || navigator.onLine !== false
      if (isOnline && !/\s/.test(code) && code.length >= 3) {
        setIsSearchingServer(true)
        try {
          const serverItems = await searchCatalogServer(code)
          // Drop stale response if a newer scan happened or a dialog opened in the meantime
          if (reqSeq !== scanRequestSeqRef.current) return
          if (typeof document !== 'undefined' && document.querySelector('[role="dialog"], .su-modal-dialog')) {
            return
          }
          const serverMatch = findExactSkuMatch(serverItems || [], code)
          if (serverMatch.status === 'single') {
            handleSelectCatalogProduct(serverMatch.product, serverMatch.matchedVariant, quantity, true)
            if (source === 'input_enter') {
              setScanInput('')
              setIsDropdownOpen(false)
              scanInputRef.current?.focus()
            }
            return
          }
        } catch {
          // fall through to not found
        } finally {
          if (reqSeq === scanRequestSeqRef.current) {
            setIsSearchingServer(false)
          }
        }
      }

      if (reqSeq !== scanRequestSeqRef.current) return

      // 4. Not found
      playPosBeep('error')
      showToast('error', `Barcode / SKU "${code}" tidak ditemukan`)
      if (source === 'input_enter') {
        scanInputRef.current?.select()
      }
    },
    [skuIndexMap, handleSelectCatalogProduct, searchCatalogServer, setIsDropdownOpen, showToast]
  )

  const barcodeSubmitRef = useRef(handleBarcodeOrSkuSubmit)
  barcodeSubmitRef.current = handleBarcodeOrSkuSubmit

  // Totals Calculation (Single Source of Truth per §13.3)
  const { grossSubtotal, itemDiscountTotal, netSubtotal, globalDiscountAmount, grandTotal, totalPcs } =
    useMemo(
      () => computePosCartTotals(cart, globalDiscountType, globalDiscountValue),
      [cart, globalDiscountType, globalDiscountValue]
    )

  // Pre-Payment Cart Validation (Single Source of Truth: Stock + Variant Stock + HPP + Global Discount)
  const validateCartGuards = useCallback((): boolean => {
    const result = validatePosCartBeforePayment({
      cart,
      productByIdMap,
      priceGuardSettings,
      authorizations,
      globalDiscountAmount
    })
    if (result.ok) return true
    playPosBeep('error')
    showToast('error', result.message)
    if (result.kind === 'stock') triggerSilentStockRevalidate(result.product)
    else if (result.kind === 'price_floor') setEditCartIndex(result.itemIndex)
    else if (result.kind === 'global_discount') setIsGlobalDiscountOpen(true)
    return false
  }, [cart, productByIdMap, priceGuardSettings, authorizations, globalDiscountAmount, showToast, triggerSilentStockRevalidate])

  // Single Entrypoint: Open Payment (Strict Session Gating + Cart Guards + BT Warmup)
  const handleOpenPayment = useCallback(() => {
    if (!activeShift) {
      setIsShiftModalOpen(true)
      return
    }
    if (cart.length === 0) {
      showToast('info', 'Keranjang masih kosong')
      return
    }
    if (!validateCartGuards()) return
    warmUpBluetoothPrinter()
    setIsPaymentModalOpen(true)
  }, [activeShift, cart.length, validateCartGuards, showToast])

  // Hold / Update Hold Order (Contract #2 + synchronous double-submit guard)
  const handleHoldOrder = useCallback(async () => {
    if (cart.length === 0 || isHoldingRef.current) return
    isHoldingRef.current = true
    setIsHoldingOrder(true)
    try {
      const { heldOrder } = await saveHoldOrderRequest({
        businessId,
        holdId: activeHoldId,
        customerId: selectedCustomer?.id || null,
        customerName: selectedCustomer?.name || 'Walk-in',
        cart,
        grandTotal,
        note: orderNote.trim() || undefined
      })
      setHeldOrders((prev) => {
        const filtered = prev.filter((h) => h.id !== heldOrder.id)
        return [heldOrder, ...filtered]
      })
      setCart([])
      setSelectedCustomer(null)
      setGlobalDiscountValue('')
      setOrderNote('')
      setActiveHoldId(null)
      setAuthorizations(new Map())
      showToast('success', activeHoldId ? 'Draft hold diperbarui' : 'Transaksi ditahan (Hold)')
      scanInputRef.current?.focus()
    } catch (err: any) {
      showToast('error', err?.message || 'Gagal menahan transaksi')
    } finally {
      isHoldingRef.current = false
      setIsHoldingOrder(false)
    }
  }, [cart, businessId, activeHoldId, selectedCustomer, grandTotal, orderNote, showToast])

  const handleResumeHold = useCallback(
    (h: any) => {
      const normalized = normalizeHeldOrderCart<RetailCartLine>(h?.cart_json).filter(
        (it) => Boolean(it && it.product && it.product.id)
      )
      setCart(normalized)
      setActiveHoldId(h?.id || null)
      setOrderNote(h?.note || '')
      if (h?.customer_id) {
        const found = customers.find((c) => c.id === h.customer_id)
        setSelectedCustomer(found || { id: h.customer_id, name: h.customer_name || 'Pelanggan' })
      } else {
        setSelectedCustomer(null)
      }
      setGlobalDiscountValue('')
      setAuthorizations(new Map())
      setIsHoldModalOpen(false)
      showToast('info', 'Draft hold dimuat kembali')
      scanInputRef.current?.focus()
    },
    [customers, showToast]
  )

  const handleDeleteHold = useCallback(
    async (holdId: string) => {
      await deleteHoldOrderRequest({ businessId, holdId })
      setHeldOrders((prev) => prev.filter((h) => h.id !== holdId))
      if (activeHoldId === holdId) setActiveHoldId(null)
    },
    [businessId, activeHoldId]
  )

  // Shift Handlers (Single Source of Truth via posWorkspaceEngine)
  const handleOpenShift = useCallback(
    async (
      initialCash: number,
      note: string,
      sourceAccountCode: string,
      registerId?: string | null
    ) => {
      const shift = await openPosShiftRequest({
        businessId,
        initialCash,
        note,
        sourceAccountCode,
        registerId
      })
      setActiveShift(shift)
      setIsShiftModalOpen(false)
      showToast('success', 'Shift kasir dibuka')
      scanInputRef.current?.focus()
    },
    [businessId, showToast]
  )

  const handleCloseShift = useCallback(
    async (
      shiftId: string,
      actualCash: number,
      note: string,
      targetAccountCode: string
    ) => {
      await closePosShiftRequest({
        businessId,
        shiftId,
        actualCash,
        note,
        targetAccountCode
      })
      setActiveShift(null)
      setIsShiftModalOpen(false)
      onBackToHub({ activeShift: null })
    },
    [businessId, onBackToHub]
  )

  // Confirm Payment -> 0ms Optimistic Local-First Checkout (Contracts #1, #3, #5, #6, #8 + sync ref guard)
  const handleConfirmPayment = useCallback(
    async (paymentResult: PaymentResult) => {
      if (isCheckingOutRef.current || cart.length === 0 || !businessId || !activeShift) return
      isCheckingOutRef.current = true
      setCheckingOut(true)

      try {
        const snapshotCart = [...cart]
        const completedHoldId = activeHoldId
        const effectiveOrderNote = orderNote.trim() || undefined
        const effectiveCustomerId = selectedCustomer?.id || 'guest'
        const effectiveCustomerName = selectedCustomer?.name || 'Walk-in Customer'
        const attemptId = createCheckoutAttemptId()
        const localSeq = allocateLocalPosOrderNumber(businessId, activeBusiness?.timezone, cashierName)
        const nowIso = new Date().toISOString()

        const itemsPayload = buildOrderItemsPayload(snapshotCart)
        const totalDiscount = itemDiscountTotal + globalDiscountAmount
        const hasPriorAllocations = Boolean(
          paymentResult.priorOrderAllocations && paymentResult.priorOrderAllocations.length > 0
        )
        const newOrderAmountPaid =
          paymentResult.newOrderAmountPaid !== undefined
            ? paymentResult.newOrderAmountPaid
            : paymentResult.amountPaid
        const newOrderPayments =
          paymentResult.newOrderPayments !== undefined
            ? paymentResult.newOrderPayments
            : paymentResult.payments

        const debtReceiptFields = buildPriorDebtReceiptFields(customerUnpaidOrders, paymentResult)

        // Build instant 0ms receipt (100% parity with Classic POS incl. FIFO Waterfall & Piutang Lain)
        const instantReceipt = buildReceiptDataFromOrder(
          {
            order_number: localSeq.orderNumber,
            order_date: nowIso,
            customer_name: effectiveCustomerName,
            customer_phone: selectedCustomer?.phone || '',
            items_json: itemsPayload,
            subtotal: grossSubtotal,
            discount_amount: totalDiscount,
            tax_amount: 0,
            grand_total: grandTotal,
            amount_paid: newOrderAmountPaid,
            payment_status:
              newOrderAmountPaid >= grandTotal ? 'paid' : newOrderAmountPaid > 0 ? 'partial' : 'unpaid',
            payment_method: paymentResult.method || 'cash',
            order_note: effectiveOrderNote,
            order_payments: (newOrderPayments || []).map((p) => ({
              payment_kind: 'payment',
              status: 'confirmed',
              amount: p.amount,
              payment_method: p.method,
              account_name:
                accounts.find((a) => a.id === p.account_id)?.name || p.method,
              created_at: nowIso
            }))
          },
          {
            businessName: activeBusiness?.name || 'ShapeUp Store',
            cashierName,
            timezone: activeBusiness?.timezone,
            cashReceived: paymentResult.cashReceived,
            changeAmount: paymentResult.changeAmount,
            ...debtReceiptFields
          }
        )

        // Optimistic Local Stock Decrement (Contract #1: { productId, variantId, quantity })
        updateLocalStock(
          snapshotCart
            .filter((item) => item.product?.id && !String(item.product.id).startsWith('custom-'))
            .map((item) => ({
              productId: item.product.id,
              variantId: item.selectedVariant?.id || undefined,
              quantity: Number(item.quantity || 1)
            }))
        )

        // Clear workspace state immediately (0ms)
        setIsPaymentModalOpen(false)
        setCart([])
        setSelectedCartIndex(null)
        setSelectedCustomer(null)
        setGlobalDiscountValue('')
        setOrderNote('')
        setActiveHoldId(null)
        setAuthorizations(new Map())
        setReceiptData(instantReceipt)
        setLastCreatedOrderId(null)
        setLastAttemptId(attemptId)
        setIsSyncingOrderNumber(false)
        setIsSuccessOpen(true)

        // Persist transient completion snapshot (§19.6)
        try {
          sessionStorage.setItem(
            'su_last_pos_completed_order',
            JSON.stringify({
              orderNumber: localSeq.orderNumber,
              grandTotal,
              changeAmount: paymentResult.changeAmount,
              customerName: effectiveCustomerName,
              paymentMethod: paymentResult.method || 'cash',
              timestamp: Date.now()
            })
          )
        } catch {}

        // Auto-cleanup completed Hold Order (fire-and-forget)
        if (completedHoldId) {
          setHeldOrders((prev) => prev.filter((h) => h.id !== completedHoldId))
          deleteHoldOrderRequest({ businessId, holdId: completedHoldId }).catch(() => {})
        }

        const authValues = collectCartAuthorizations(authorizations, snapshotCart)

        // Durable Outbox + Background Server Sync (Contract #8)
        submitPosCheckout({
          businessId,
          timezone: activeBusiness?.timezone,
          cashierName,
          attemptId,
          orderNumber: localSeq.orderNumber,
          queueNumber: localSeq.queueNumber,
          deviceTag: localSeq.deviceTag,
          createdAt: nowIso,
          payload: {
            customer_id: effectiveCustomerId,
            items: itemsPayload,
            payment_method: paymentResult.method,
            payments: newOrderPayments,
            amount_paid: newOrderAmountPaid,
            prior_order_allocations: hasPriorAllocations ? paymentResult.priorOrderAllocations : undefined,
            total_customer_remaining_debt: paymentResult.totalCustomerRemainingDebt,
            subtotal: grossSubtotal,
            discount_amount: totalDiscount,
            global_discount_amount: globalDiscountAmount,
            grand_total: grandTotal,
            cash_received: paymentResult.cashReceived,
            change_amount: paymentResult.changeAmount,
            shift_id: activeShift.id,
            register_id: activeShift.register_id || null,
            order_note: effectiveOrderNote,
            authorizations: authValues
          },
          onSynced: (syncRes) => {
            if (syncRes.orderId) setLastCreatedOrderId(syncRes.orderId)
            if (syncRes.orderNumber && syncRes.orderNumber !== localSeq.orderNumber) {
              setReceiptData((prev) =>
                prev
                  ? {
                      ...prev,
                      orderNumber: syncRes.orderNumber
                    }
                  : prev
              )
            }
          }
        }).catch(() => {})
      } finally {
        isCheckingOutRef.current = false
        setCheckingOut(false)
      }
    },
    [
      checkingOut,
      cart,
      activeHoldId,
      orderNote,
      selectedCustomer,
      businessId,
      cashierName,
      itemDiscountTotal,
      globalDiscountAmount,
      grossSubtotal,
      grandTotal,
      activeBusiness?.name,
      activeBusiness?.timezone,
      updateLocalStock,
      authorizations,
      activeShift,
      accounts,
      customerUnpaidOrders
    ]
  )

  // Modal Open Guard (Bab 33: includes external modals + customer dropdown + DOM dialog check)
  const isAnyModalOpen =
    Boolean(variantModalProduct) ||
    editCartIndex !== null ||
    isGlobalDiscountOpen ||
    isOrderNoteOpen ||
    isHoldModalOpen ||
    isShiftModalOpen ||
    isPaymentModalOpen ||
    isSuccessOpen ||
    isCustomerPickerOpen ||
    isAddCustomerOpen ||
    isPreviewReceiptOpen ||
    isBluetoothQuickOpen ||
    isClearConfirmOpen ||
    priceCheckModal.isOpen ||
    isCustomItemOpen ||
    authModalState.isOpen ||
    Boolean(hasExternalModalOpen)

  // Global Keyboard Shortcuts + Hands-Free HID Barcode Scanner Listener
  useEffect(() => {
    const handleGlobalKeyDown = (e: KeyboardEvent) => {
      if (isAnyModalOpen) return
      if (typeof document !== 'undefined' && document.querySelector('[role="dialog"], .su-modal-dialog')) {
        return
      }

      const target = e.target as HTMLElement | null
      const tag = target?.tagName?.toLowerCase()
      const isEditable =
        tag === 'input' || tag === 'textarea' || tag === 'select' || Boolean(target?.isContentEditable)

      // Function Key Shortcuts (work even when focused on scanInput!)
      if (e.key === 'F2') {
        e.preventDefault()
        scanInputRef.current?.focus()
        scanInputRef.current?.select()
        return
      }
      if (e.key === 'F4') {
        e.preventDefault()
        setIsDropdownOpen(false)
        if (cart.length > 0) {
          const idx = selectedCartIndex !== null && cart[selectedCartIndex] ? selectedCartIndex : cart.length - 1
          setEditCartIndex(idx)
        }
        return
      }
      if (e.key === 'F6') {
        e.preventDefault()
        setIsDropdownOpen(false)
        setPriceCheckModal({ isOpen: true, tab: 'price_check' })
        return
      }
      if (e.key === 'F7') {
        e.preventDefault()
        setIsDropdownOpen(false)
        setIsCustomItemOpen(true)
        return
      }
      if (e.key === 'F8') {
        e.preventDefault()
        setIsDropdownOpen(false)
        if (cart.length > 0) handleHoldOrder()
        else setIsHoldModalOpen(true)
        return
      }
      if (e.key === 'F9') {
        e.preventDefault()
        setIsDropdownOpen(false)
        handleOpenPayment()
        return
      }
      if (e.key === 'F10') {
        e.preventDefault()
        setIsDropdownOpen(false)
        setPriceCheckModal({ isOpen: true, tab: 'catalog' })
        return
      }

      // Skip remaining shortcuts if user is typing in an input
      if (isEditable) return

      const now = Date.now()

      // Global Hands-Free HID Barcode Scanner capture (< 65ms inter-keystroke)
      if (e.key === 'Enter' || e.code === 'NumpadEnter') {
        if (hidBufferRef.current.length >= 3 && now - hidLastKeyTimeRef.current < 120) {
          e.preventDefault()
          const scanned = hidBufferRef.current
          hidBufferRef.current = ''
          barcodeSubmitRef.current(scanned, 'global_scanner')
          return
        }
        hidBufferRef.current = ''

        // Empty-search Enter -> Open Payment (respecting 350ms post-scan cooldown & no repeat)
        if (
          !e.repeat &&
          !e.ctrlKey &&
          !e.metaKey &&
          !e.altKey &&
          !e.shiftKey &&
          !isSearchingServer &&
          !checkingOut &&
          cart.length > 0 &&
          now - lastBarcodeSubmitAtRef.current >= 350
        ) {
          e.preventDefault()
          if (document.activeElement instanceof HTMLElement) {
            document.activeElement.blur()
          }
          handleOpenPayment()
        }
        return
      }

      if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
        if (now - hidLastKeyTimeRef.current > 65) {
          hidBufferRef.current = ''
        }
        hidBufferRef.current += e.key
        hidLastKeyTimeRef.current = now

        // Single-key +/- qty adjustment on selected row (only when not in a rapid scanner burst)
        if ((e.key === '+' || e.key === '=') && hidBufferRef.current.length === 1 && selectedCartIndex !== null) {
          e.preventDefault()
          hidBufferRef.current = ''
          handleUpdateQty(selectedCartIndex, 1)
          return
        }
        if (e.key === '-' && hidBufferRef.current.length === 1 && selectedCartIndex !== null) {
          e.preventDefault()
          hidBufferRef.current = ''
          handleUpdateQty(selectedCartIndex, -1)
          return
        }
        return
      }

      // Row navigation & deletion when not in an input
      if (e.key === 'ArrowDown' && cart.length > 0) {
        e.preventDefault()
        setSelectedCartIndex((prev) => (prev === null ? 0 : Math.min(cart.length - 1, prev + 1)))
        return
      }
      if (e.key === 'ArrowUp' && cart.length > 0) {
        e.preventDefault()
        setSelectedCartIndex((prev) => (prev === null ? cart.length - 1 : Math.max(0, prev - 1)))
        return
      }
      if (e.key === 'Delete' && selectedCartIndex !== null && cart[selectedCartIndex]) {
        e.preventDefault()
        handleRemoveCartRow(selectedCartIndex)
      }
    }

    // Capture-phase Escape guard: prevent Escape from bubbling to useModalBackHandler
    // and exiting the POS workspace when closing SKU dropdown or clearing scan input.
    const handleCaptureEscape = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || isAnyModalOpen) return
      const isScanFocused =
        typeof document !== 'undefined' && document.activeElement === scanInputRef.current
      if (isDropdownOpen || scanInput.length > 0 || orderLookupBanner !== null || isScanFocused) {
        e.preventDefault()
        e.stopImmediatePropagation()
        hasUserNavigatedDropdownRef.current = false
        setIsDropdownOpen(false)
        setScanInput('')
        setOrderLookupBanner(null)
      }
    }

    window.addEventListener('keydown', handleCaptureEscape, true)
    window.addEventListener('keydown', handleGlobalKeyDown)
    return () => {
      window.removeEventListener('keydown', handleCaptureEscape, true)
      window.removeEventListener('keydown', handleGlobalKeyDown)
    }
  }, [
    isAnyModalOpen,
    isDropdownOpen,
    scanInput,
    orderLookupBanner,
    setIsDropdownOpen,
    cart,
    selectedCartIndex,
    isSearchingServer,
    checkingOut,
    handleHoldOrder,
    handleOpenPayment,
    handleUpdateQty,
    handleRemoveCartRow
  ])

  // Filtered customers for Customer Picker Modal (DOM Windowed 50)
  const filteredCustomers = useMemo(() => {
    const q = customerSearch.trim()
    if (!q) return customers.slice(0, MAX_VISIBLE_CUSTOMERS)
    return customers.filter((c) => matchesCustomerQuery(c, q)).slice(0, MAX_VISIBLE_CUSTOMERS)
  }, [customers, customerSearch])

  return (
    <div
      data-modern-gpu={isModernDesktopGpu ? '1' : '0'}
      className="su-pos-brand-frame h-[100dvh] w-full flex flex-col text-slate-900 overflow-hidden select-none lg:px-1.5 lg:pb-1.5"
      style={{
        overscrollBehavior: 'none',
        touchAction: 'pan-y'
      }}
    >
      {/* Top Brand Chrome (Compact 40px desktop height matching 6px outer frame) */}
      <header className="h-11 lg:h-10 shrink-0 bg-[#1D4ED8] lg:bg-transparent text-white px-2.5 lg:px-0.5 flex items-end justify-between gap-2">
        <div className="flex items-end gap-2 min-w-0 h-full pb-1.5 lg:pb-0">
          <div className="flex items-center gap-1.5 self-center shrink-0">
            <ShapeUpBrandMark className="w-6 h-6 shrink-0 rounded-md ring-1 ring-white/30" aria-hidden="true" />
            <button
              type="button"
              onClick={() =>
                onBackToHub({
                  activeShift,
                  accounts,
                  posRegisters,
                  cashierName
                })
              }
              className="h-8 lg:h-7 px-2.5 rounded-lg bg-white/15 hover:bg-white/25 border border-white/20 text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer shrink-0 transition-colors"
            >
              <ArrowLeft className="w-3.5 h-3.5 text-amber-300" />
              <span className="hidden sm:inline">Hub</span>
            </button>
          </div>

          {/* Active Workspace Folder-Tab (34px height leaves 6px top breathing room matching 6px side frame) */}
          <div className="flex items-center gap-2 min-w-0 h-8 lg:h-[34px] px-3 rounded-lg lg:rounded-b-none lg:rounded-t-xl bg-white text-slate-900 shadow-xs self-center lg:self-end">
            <span className="w-2 h-2 rounded-full bg-amber-500 shrink-0" aria-hidden="true" />
            <span className="text-xs sm:text-[13px] font-bold tracking-tight text-slate-900 truncate">
              {activeBusiness?.name || 'Retail QuickBoard'}
            </span>
            <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-blue-50 text-blue-700 border border-blue-200 shrink-0">
              RETAIL
            </span>
          </div>

          <button
            type="button"
            onClick={() => setIsShiftModalOpen(true)}
            className={`self-center inline-flex items-center gap-1.5 h-8 lg:h-7 px-2.5 rounded-lg text-[11px] font-semibold cursor-pointer shrink-0 border transition-colors ${
              activeShift
                ? 'bg-white/15 text-white border-white/20 hover:bg-white/25'
                : 'bg-amber-400 text-slate-950 border-amber-300 hover:bg-amber-300'
            }`}
            title={activeShift ? `Shift Aktif: ${cashierName}` : 'Buka Shift Kasir'}
          >
            <span
              className={`w-2 h-2 rounded-full ${activeShift ? 'bg-emerald-300' : 'bg-slate-900'}`}
            />
            <span className="md:hidden">{activeShift ? 'Shift' : 'Buka'}</span>
            <span className="hidden md:inline">
              {activeShift ? `Shift: ${cashierName}` : 'Shift Belum Buka'}
            </span>
          </button>
        </div>

        <div className="flex items-center gap-1.5 shrink-0 self-center">
          {(outboxCounts.pending > 0 || outboxCounts.failed > 0) && (
            <button
              type="button"
              onClick={() => {
                flushOfflineOrderQueue(businessId)
                onOpenOrderHistory()
              }}
              className={`h-8 lg:h-7 px-2.5 rounded-lg text-[11px] font-bold inline-flex items-center gap-1 cursor-pointer border ${
                outboxCounts.failed > 0
                  ? 'bg-rose-500 text-white border-rose-400 hover:bg-rose-600'
                  : 'bg-amber-400 text-slate-950 border-amber-300 hover:bg-amber-300'
              }`}
              title="Antrean sinkronisasi offline"
            >
              <AlertCircle className="w-3.5 h-3.5" />
              <span>{outboxCounts.failed > 0 ? `${outboxCounts.failed} Gagal` : `${outboxCounts.pending} Antre`}</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => setIsHoldModalOpen(true)}
            className="h-8 lg:h-7 px-2.5 rounded-lg bg-white/15 hover:bg-white/25 border border-white/20 text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer transition-colors"
            title="Daftar Transaksi Ditahan (Hold)"
          >
            <PauseCircle className="w-3.5 h-3.5 text-amber-300" />
            <span className="hidden sm:inline">Hold</span>
            {heldOrders.length > 0 && (
              <span className="px-1.5 py-0.5 rounded-full bg-amber-400 text-slate-950 text-[10px] font-bold tabular-nums">
                {heldOrders.length}
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={onOpenOrderHistory}
            className="h-8 lg:h-7 px-2.5 rounded-lg bg-white/15 hover:bg-white/25 border border-white/20 text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer transition-colors"
            title="Pusat Layanan Nota, Piutang & Retur"
          >
            <FileText className="w-3.5 h-3.5 text-blue-100" />
            <span className="hidden sm:inline">Nota</span>
          </button>

          <button
            type="button"
            onClick={() => refreshCatalog()}
            className="h-8 w-8 lg:h-7 lg:w-7 rounded-lg bg-white/15 hover:bg-white/25 border border-white/20 text-white flex items-center justify-center cursor-pointer transition-colors"
            title="Sinkronkan Katalog Produk"
            aria-label="Sinkronkan Katalog"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${catalogSyncing ? 'animate-spin text-amber-300' : ''}`} />
          </button>
        </div>
      </header>

      {/* Inner Crisp White Workspace Canvas (Framed on Desktop lg+) */}
      <div className="flex-1 min-h-0 flex flex-col bg-white lg:rounded-xl overflow-hidden shadow-sm">
        {/* Floating Bluetooth Printer Status Bar (only renders when BT configured) */}
        <POSBluetoothStatusBar onOpenQuickModal={() => setIsBluetoothQuickOpen(true)} />

        {/* Main Split Workspace: 68% Left Table + 32% Right Action & Total Rail */}
        <div className="flex-1 min-h-0 flex flex-col md:flex-row overflow-hidden">
        {/* LEFT PANE: Smart Barcode/Search Bar + High-Density Retail Cart Table */}
        <section className="flex-1 min-w-0 min-h-0 flex flex-col bg-white">
          {/* Smart Scan & Search Bar */}
          <div className="p-2.5 sm:p-3 bg-white border-b border-slate-200 shrink-0">
            <div ref={searchContainerRef} className="flex items-center gap-2">
              <div className="relative flex-1 min-w-0">
                <Barcode className="w-[18px] h-[18px] text-blue-600 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  ref={scanInputRef}
                  type="text"
                  value={scanInput}
                  autoComplete="off"
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  onChange={(e) => {
                    const val = e.target.value
                    setScanInput(val)
                    setOrderLookupBanner(null)
                    hasUserNavigatedDropdownRef.current = false
                    setIsDropdownOpen(val.trim().length > 0)
                    setDropdownActiveIndex(0)
                  }}
                  onFocus={() => {
                    if (scanInput.trim().length > 0) setIsDropdownOpen(true)
                  }}
                  onKeyDown={(e) => {
                    // iPOS Minimarket Reflex: when scan bar is empty & dropdown closed,
                    // allow immediate ↑/↓ row selection and +/- qty adjustment on active row
                    if (
                      !scanInput &&
                      !isDropdownOpen &&
                      cart.length > 0 &&
                      !e.ctrlKey &&
                      !e.metaKey &&
                      !e.altKey
                    ) {
                      if (e.key === 'ArrowDown') {
                        e.preventDefault()
                        setSelectedCartIndex((prev) => (prev === null ? 0 : Math.min(cart.length - 1, prev + 1)))
                        return
                      }
                      if (e.key === 'ArrowUp') {
                        e.preventDefault()
                        setSelectedCartIndex((prev) => (prev === null ? cart.length - 1 : Math.max(0, prev - 1)))
                        return
                      }
                      if ((e.key === '+' || e.key === '=') && selectedCartIndex !== null) {
                        e.preventDefault()
                        handleUpdateQty(selectedCartIndex, 1)
                        return
                      }
                      if (e.key === '-' && selectedCartIndex !== null) {
                        e.preventDefault()
                        handleUpdateQty(selectedCartIndex, -1)
                        return
                      }
                    }

                    if (e.key === 'ArrowDown' && isDropdownOpen && searchDropdownResults.length > 0) {
                      e.preventDefault()
                      hasUserNavigatedDropdownRef.current = true
                      const next = (dropdownActiveIndex + 1) % searchDropdownResults.length
                      setDropdownActiveIndex(next)
                      searchItemRefs.current[next]?.scrollIntoView({ block: 'nearest' })
                      return
                    }
                    if (e.key === 'ArrowUp' && isDropdownOpen && searchDropdownResults.length > 0) {
                      e.preventDefault()
                      hasUserNavigatedDropdownRef.current = true
                      const prev =
                        (dropdownActiveIndex - 1 + searchDropdownResults.length) % searchDropdownResults.length
                      setDropdownActiveIndex(prev)
                      searchItemRefs.current[prev]?.scrollIntoView({ block: 'nearest' })
                      return
                    }
                    if (e.key === 'Escape') {
                      e.preventDefault()
                      hasUserNavigatedDropdownRef.current = false
                      setIsDropdownOpen(false)
                      setScanInput('')
                      setOrderLookupBanner(null)
                      return
                    }
                    if (e.key === 'Enter' || e.code === 'NumpadEnter') {
                      e.preventDefault()
                      const trimmed = scanInput.trim()

                      // Empty input -> trigger Payment (respecting 350ms post-scan cooldown)
                      if (!trimmed) {
                        if (
                          !e.repeat &&
                          !isSearchingServer &&
                          !checkingOut &&
                          cart.length > 0 &&
                          Date.now() - lastBarcodeSubmitAtRef.current >= 350
                        ) {
                          handleOpenPayment()
                        }
                        return
                      }

                      // 1. Check O(1) exact SKU match first (always wins over dropdown!)
                      const { code } = parseBarcodeQuantityPrefix(trimmed)
                      const exact = findExactSkuFromIndex(skuIndexMap, code)
                      if (exact.status === 'single') {
                        hasUserNavigatedDropdownRef.current = false
                        handleBarcodeOrSkuSubmit(trimmed, 'input_enter')
                        return
                      }

                      // 2. If dropdown open and user navigated with arrows or typed multi-word name, select active row
                      if (
                        isDropdownOpen &&
                        searchDropdownResults[dropdownActiveIndex] &&
                        (hasUserNavigatedDropdownRef.current || /\s/.test(code))
                      ) {
                        const target = searchDropdownResults[dropdownActiveIndex]
                        const qty = parsedScanPreview.hasPrefix ? parsedScanPreview.quantity : 1
                        handleSelectCatalogProduct(target, null, qty)
                        setScanInput('')
                        setIsDropdownOpen(false)
                        hasUserNavigatedDropdownRef.current = false
                        return
                      }

                      // 3. Otherwise run full barcode/SKU submit (includes online server fallback)
                      hasUserNavigatedDropdownRef.current = false
                      handleBarcodeOrSkuSubmit(trimmed, 'input_enter')
                    }
                  }}
                  placeholder={
                    catalogLoading
                      ? 'Memuat katalog produk...'
                      : 'Scan barcode / ketik 5*SKU / cari nama produk... (F2)'
                  }
                  className="w-full h-10 sm:h-11 pl-10 pr-16 rounded-lg border-[1.5px] border-blue-500 bg-[#F8FAFF] focus:bg-white text-base sm:text-sm font-medium text-slate-900 placeholder:text-slate-500 outline-none focus:border-blue-600 focus:ring-2 focus:ring-blue-500/15"
                />

                <div className="absolute right-2.5 top-1/2 -translate-y-1/2 flex items-center gap-1">
                  {parsedScanPreview.hasPrefix && (
                    <span className="px-1.5 py-0.5 rounded bg-blue-100 text-blue-800 text-[11px] font-mono font-bold">
                      {parsedScanPreview.quantity}×
                    </span>
                  )}
                  {scanInput && (
                    <button
                      type="button"
                      onClick={() => {
                        setScanInput('')
                        setIsDropdownOpen(false)
                        setOrderLookupBanner(null)
                        scanInputRef.current?.focus()
                      }}
                      className="p-1 text-slate-500 hover:text-slate-800 cursor-pointer"
                      aria-label="Hapus pencarian"
                    >
                      <X className="w-4 h-4" />
                    </button>
                  )}
                </div>
              </div>

              <button
                type="button"
                onClick={() => setPriceCheckModal({ isOpen: true, tab: 'price_check' })}
                className="h-10 sm:h-11 px-3 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-slate-800 text-[13px] font-semibold inline-flex items-center gap-1.5 shrink-0 cursor-pointer"
                title="Cek Harga Cepat (F6)"
              >
                <Search className="w-4 h-4 text-teal-600" />
                <span className="hidden lg:inline">Cek Harga</span>
                <kbd className="hidden xl:inline px-1.5 py-0.5 rounded bg-slate-50 border border-slate-200 text-[10px] font-mono font-semibold text-slate-600">
                  F6
                </kbd>
              </button>

              <button
                type="button"
                onClick={() => setPriceCheckModal({ isOpen: true, tab: 'catalog' })}
                className="h-10 sm:h-11 px-3 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-slate-800 text-[13px] font-semibold inline-flex items-center gap-1.5 shrink-0 cursor-pointer"
                title="Browse Katalog & Barang Non-Barcode (F10)"
              >
                <Grid className="w-4 h-4 text-indigo-600" />
                <span className="hidden lg:inline">Katalog</span>
                <kbd className="hidden xl:inline px-1.5 py-0.5 rounded bg-slate-50 border border-slate-200 text-[10px] font-mono font-semibold text-slate-600">
                  F10
                </kbd>
              </button>
            </div>

            {/* Order Number Lookup Helper Banner */}
            {orderLookupBanner && (
              <div className="mt-2 px-3 py-2 rounded-lg bg-blue-50 border border-blue-200 flex items-center justify-between gap-2 text-xs">
                <span className="text-blue-900 font-medium">
                  Mencari nomor nota <span className="font-mono font-bold">{orderLookupBanner}</span>?
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setOrderLookupBanner(null)
                    setScanInput('')
                    onOpenOrderHistory()
                  }}
                  className="px-2.5 py-1 rounded bg-blue-600 text-white font-bold cursor-pointer shrink-0"
                >
                  Buka Layanan Nota
                </button>
              </div>
            )}
          </div>

          {/* Portal Dropdown for Inline Product Search (DOM Windowed max 50) */}
          {isDropdownOpen &&
            dropdownStyle &&
            typeof document !== 'undefined' &&
            createPortal(
              <div
                ref={searchDropdownRef}
                style={{
                  position: 'fixed',
                  top: dropdownStyle.top,
                  left: dropdownStyle.left,
                  width: dropdownStyle.width,
                  zIndex: 60
                }}
                className="bg-white border border-slate-200 rounded-xl shadow-lg overflow-hidden"
              >
                {searchDropdownResults.length === 0 ? (
                  <div className="px-4 py-4 text-xs text-slate-600 text-center">
                    {isSearchingServer
                      ? 'Mencari di server...'
                      : 'Produk tidak ditemukan di katalog lokal. Tekan Enter untuk cek barcode di server.'}
                  </div>
                ) : (
                  <>
                    <div className="max-h-72 overflow-y-auto divide-y divide-slate-100">
                      {searchDropdownResults.map((p, idx) => {
                        const isActive = idx === dropdownActiveIndex
                        const isTracked = p.stock_type === 'tracked'
                        const isOut = isTracked && Number(p.stock_quantity ?? 0) <= 0
                        const hasVars = Array.isArray(p.product_variants) && p.product_variants.length > 0
                        return (
                          <button
                            key={p.id}
                            ref={(el) => {
                              searchItemRefs.current[idx] = el
                            }}
                            type="button"
                            onMouseDown={(e) => {
                              e.preventDefault()
                              const qty = parsedScanPreview.hasPrefix ? parsedScanPreview.quantity : 1
                              handleSelectCatalogProduct(p, null, qty)
                              setScanInput('')
                              setIsDropdownOpen(false)
                              scanInputRef.current?.focus()
                            }}
                            onMouseEnter={() => setDropdownActiveIndex(idx)}
                            className={`w-full px-3.5 py-2.5 text-left flex items-center justify-between gap-3 cursor-pointer ${
                              isActive ? 'bg-blue-50 text-blue-950' : 'bg-white hover:bg-slate-50'
                            }`}
                          >
                            <div className="min-w-0 flex-1">
                              <div className="text-sm font-medium text-slate-900 truncate">{p.name}</div>
                              <div className="flex items-center gap-2 text-xs text-slate-500 mt-0.5 tabular-nums">
                                {p.sku && <span className="font-mono text-slate-600">{p.sku}</span>}
                                {isTracked && (
                                  <span className={isOut ? 'text-rose-600 font-bold' : ''}>
                                    Stok: {p.stock_quantity ?? 0}
                                  </span>
                                )}
                                {hasVars && (
                                  <span className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 font-semibold">
                                    {p.product_variants?.length} Varian
                                  </span>
                                )}
                              </div>
                            </div>
                            <div className="text-right shrink-0">
                              <div className="text-[13px] font-mono font-bold text-slate-900 tabular-nums">
                                {formatIDR(Number(p.price || 0))}
                              </div>
                              {p.unit && <div className="text-[11px] text-slate-500">/{p.unit}</div>}
                            </div>
                          </button>
                        )
                      })}
                    </div>
                    <div className="px-3.5 py-1.5 bg-slate-50 border-t border-slate-100 flex items-center justify-between text-[11px] text-slate-600">
                      <span>
                        Menampilkan {searchDropdownResults.length} hasil teratas — gunakan ↑/↓ atau klik untuk memilih
                      </span>
                      <span className="font-mono text-slate-500">Esc tutup</span>
                    </div>
                  </>
                )}
              </div>,
              document.body
            )}

          {/* High-Density Retail Cart Table */}
          <RetailCartTable
            cart={cart}
            selectedIndex={selectedCartIndex}
            onSelectIndex={setSelectedCartIndex}
            onUpdateQty={handleUpdateQty}
            onEditItem={(idx) => setEditCartIndex(idx)}
            onRemoveItem={handleRemoveCartRow}
            formatIDR={formatIDR}
          />
        </section>

        {/* RIGHT RAIL: Zoho Crisp 60-30-10 Summary & Hero Total */}
        <aside className="w-full md:w-[330px] lg:w-[365px] xl:w-[395px] shrink-0 bg-white border-t md:border-t-0 md:border-l border-slate-200 flex flex-col overflow-hidden">
          {/* Hero Grand Total Display (Desktop/Tablet — Light Crisp Surface + Top Blue Accent) */}
          <div className="hidden md:block bg-[#F8FAFF] border-t-[3px] border-t-blue-600 border-b border-slate-200 px-5 py-4 shrink-0">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
                Total Tagihan
              </span>
              <span className="px-2 py-0.5 rounded-full bg-emerald-50 border border-emerald-200 font-mono text-[11px] font-semibold tabular-nums text-emerald-700">
                {cart.length} item • {totalPcs} pcs
              </span>
            </div>
            <div
              className={`text-3xl lg:text-4xl font-mono font-extrabold tracking-tight tabular-nums mt-1.5 text-right truncate ${
                grandTotal > 0 ? 'text-blue-700' : 'text-slate-900'
              }`}
            >
              {formatIDR(grandTotal)}
            </div>
          </div>

          {/* Active Hold Draft Indicator */}
          {activeHoldId && (
            <div className="px-4 py-2 bg-amber-50 border-b border-amber-200 flex items-center justify-between gap-2 text-xs shrink-0">
              <span className="font-bold text-amber-900">Mengedit Draft Hold</span>
              <button
                type="button"
                onClick={() => setActiveHoldId(null)}
                className="text-[11px] font-semibold text-amber-700 hover:underline cursor-pointer"
              >
                Lepas
              </button>
            </div>
          )}

          {/* Customer Selector & Bill Details (Scrollable if needed on small landscape screens) */}
          <div className="hidden md:flex flex-1 min-h-0 flex-col p-4 gap-3.5 overflow-y-auto">
            {/* Customer / Member Picker */}
            <button
              type="button"
              onClick={() => {
                setCustomerSearch('')
                setIsCustomerPickerOpen(true)
              }}
              className="w-full px-3 py-2.5 rounded-lg border border-slate-200 hover:border-slate-300 bg-white hover:bg-slate-50 flex items-center justify-between gap-2 text-left cursor-pointer"
            >
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="w-9 h-9 rounded-full bg-blue-50 border border-blue-100 flex items-center justify-center text-blue-600 shrink-0">
                  <User className="w-4 h-4" />
                </div>
                <div className="min-w-0">
                  <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                    Pelanggan
                  </div>
                  <div className="text-[13px] font-bold text-slate-900 truncate">
                    {selectedCustomer?.name || 'Pelanggan Umum (Walk-in)'}
                  </div>
                </div>
              </div>
              <ChevronDown className="w-4 h-4 text-slate-500 shrink-0" />
            </button>

            {/* Lean Bill Summary (§13.3: Net Subtotal + Global Discount only) */}
            <div className="rounded-xl border border-slate-200 bg-[#F8FAFC] p-3.5 space-y-2.5 text-[13px]">
              <div className="flex items-center justify-between text-slate-700">
                <span>Sub-Total ({totalPcs} pcs)</span>
                <span className="font-mono font-semibold text-slate-900 tabular-nums">
                  {formatIDR(netSubtotal)}
                </span>
              </div>

              <div className="flex items-center justify-between">
                <button
                  type="button"
                  onClick={() => setIsGlobalDiscountOpen(true)}
                  className="inline-flex items-center gap-1.5 text-emerald-700 hover:text-emerald-800 font-semibold cursor-pointer"
                >
                  <Tag className="w-4 h-4" />
                  <span>{globalDiscountAmount > 0 ? 'Diskon Global' : '+ Diskon Global'}</span>
                </button>
                <span
                  className={`font-mono font-semibold tabular-nums ${
                    globalDiscountAmount > 0 ? 'text-rose-600' : 'text-slate-500'
                  }`}
                >
                  {globalDiscountAmount > 0 ? `-${formatIDR(globalDiscountAmount)}` : 'Rp 0'}
                </span>
              </div>

              <div className="pt-2 border-t border-slate-200/80 flex items-center justify-between">
                <button
                  type="button"
                  onClick={() => setIsCustomItemOpen(true)}
                  className="inline-flex items-center gap-1.5 text-blue-700 hover:text-blue-800 font-semibold cursor-pointer"
                >
                  <Plus className="w-4 h-4" />
                  <span>Biaya Lain / Item Manual</span>
                </button>
                <kbd className="px-1.5 py-0.5 rounded bg-white border border-slate-200 text-[10px] font-mono font-semibold text-slate-500">
                  F7
                </kbd>
              </div>

              {orderNote && (
                <div className="pt-2 border-t border-slate-200/80 text-xs text-slate-700 break-words">
                  <span className="font-semibold text-slate-800">Catatan:</span> {orderNote}
                </div>
              )}
            </div>

            {/* Transaction Action Grid (Icon-Tinted Neutral Buttons — 60-30-10) */}
            <div className="grid grid-cols-2 gap-2 mt-auto">
              <button
                type="button"
                disabled={cart.length === 0 || isHoldingOrder}
                onClick={handleHoldOrder}
                className={`h-10 px-3 rounded-lg border text-[13px] font-semibold inline-flex items-center justify-center gap-1.5 transition-colors ${
                  cart.length === 0
                    ? 'border-slate-200 bg-slate-50 text-slate-400 cursor-not-allowed'
                    : activeHoldId
                      ? 'border-amber-300 bg-amber-50 text-amber-800 hover:bg-amber-100 cursor-pointer'
                      : 'border-slate-200 bg-white text-slate-800 hover:bg-slate-50 cursor-pointer'
                }`}
              >
                <PauseCircle className={`w-4 h-4 ${cart.length === 0 ? 'text-slate-400' : 'text-amber-600'}`} />
                <span>{activeHoldId ? 'Update Hold' : 'Hold (F8)'}</span>
              </button>

              <button
                type="button"
                onClick={() => setIsOrderNoteOpen(true)}
                className="h-10 px-3 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-slate-800 text-[13px] font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <StickyNote className="w-4 h-4 text-blue-600" />
                <span>{orderNote ? 'Edit Catatan' : 'Catatan'}</span>
              </button>

              <button
                type="button"
                onClick={() => setIsGlobalDiscountOpen(true)}
                className="h-10 px-3 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-slate-800 text-[13px] font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <Tag className="w-4 h-4 text-emerald-600" />
                <span>Diskon</span>
              </button>

              <button
                type="button"
                disabled={cart.length === 0}
                onClick={() => setIsClearConfirmOpen(true)}
                className={`h-10 px-3 rounded-lg border text-[13px] font-semibold inline-flex items-center justify-center gap-1.5 ${
                  cart.length === 0
                    ? 'border-slate-200 bg-slate-50 text-slate-400 cursor-not-allowed'
                    : 'border-slate-200 bg-white text-rose-600 hover:bg-rose-50 hover:border-rose-200 cursor-pointer'
                }`}
              >
                <Trash2 className={`w-4 h-4 ${cart.length === 0 ? 'text-slate-400' : 'text-rose-500'}`} />
                <span>Kosongkan</span>
              </button>
            </div>
          </div>

          {/* Primary Checkout Footer (Always Sticky at Bottom on Mobile & Desktop) */}
          <div className="p-3 sm:p-4 border-t border-slate-200 bg-white shrink-0 space-y-2">
            {/* Mobile Compact Summary Strip */}
            <div className="flex md:hidden items-center justify-between gap-2 text-xs">
              <button
                type="button"
                onClick={() => {
                  setCustomerSearch('')
                  setIsCustomerPickerOpen(true)
                }}
                className="inline-flex items-center gap-1.5 text-slate-800 font-semibold truncate max-w-[42%]"
              >
                <User className="w-4 h-4 shrink-0 text-blue-600" />
                <span className="truncate">{selectedCustomer?.name || 'Walk-in'}</span>
              </button>
              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  onClick={() => setIsCustomItemOpen(true)}
                  className="px-2 py-1 rounded-md border border-slate-200 bg-white text-xs font-semibold text-blue-700"
                >
                  +Biaya
                </button>
                <button
                  type="button"
                  disabled={cart.length === 0 || isHoldingOrder}
                  onClick={handleHoldOrder}
                  className="px-2 py-1 rounded-md border border-slate-200 bg-white text-xs font-semibold text-slate-700 disabled:opacity-40"
                >
                  Hold
                </button>
                <button
                  type="button"
                  onClick={() => setIsOrderNoteOpen(true)}
                  className="px-2 py-1 rounded-md border border-slate-200 bg-white text-xs font-semibold text-slate-700"
                >
                  Catatan
                </button>
                <button
                  type="button"
                  onClick={() => setIsGlobalDiscountOpen(true)}
                  className="px-2 py-1 rounded-md border border-slate-200 bg-white text-xs font-semibold text-emerald-700"
                >
                  Diskon
                </button>
              </div>
            </div>

            {!activeShift ? (
              <button
                type="button"
                onClick={() => setIsShiftModalOpen(true)}
                className="w-full h-12 rounded-xl bg-amber-600 hover:bg-amber-700 active:bg-amber-800 text-white text-[15px] font-bold flex items-center justify-center gap-2 cursor-pointer"
              >
                <KeyRound className="w-[18px] h-[18px]" />
                <span>Buka Shift Dulu</span>
              </button>
            ) : (
              <button
                type="button"
                disabled={cart.length === 0 || checkingOut}
                onClick={handleOpenPayment}
                className={`w-full h-12 px-4 rounded-xl text-[15px] font-bold flex items-center justify-between gap-2 transition-colors ${
                  cart.length === 0 || checkingOut
                    ? 'bg-slate-100 border border-slate-200 text-slate-400 cursor-not-allowed'
                    : 'bg-blue-600 hover:bg-blue-700 active:bg-blue-800 text-white cursor-pointer'
                }`}
              >
                <span className="inline-flex items-center gap-2">
                  <ShoppingBag className="w-[18px] h-[18px]" />
                  <span>Bayar</span>
                </span>
                <span
                  className={`px-2.5 py-1 rounded-lg font-mono text-sm font-bold tabular-nums ${
                    cart.length === 0 ? 'bg-slate-200/70 text-slate-500' : 'bg-blue-700 text-white'
                  }`}
                >
                  {formatIDR(grandTotal)}
                </span>
              </button>
            )}
          </div>
        </aside>
      </div>

      {/* Desktop Keyboard Shortcut Hint Bar (Light Surface + Physical Keycaps) */}
      <footer className="hidden md:flex h-8 shrink-0 bg-[#F8FAFC] text-slate-600 px-3.5 items-center justify-between text-[11px] border-t border-slate-200">
        <div className="flex items-center gap-3 overflow-x-auto [scrollbar-width:none]">
          <span className="inline-flex items-center gap-1">
            <kbd className="px-1.5 py-0.5 rounded bg-white border border-slate-300 border-b-2 font-mono text-[10px] font-bold text-slate-700">
              F2
            </kbd>
            Scan
          </span>
          <span className="inline-flex items-center gap-1">
            <kbd className="px-1.5 py-0.5 rounded bg-white border border-slate-300 border-b-2 font-mono text-[10px] font-bold text-slate-700">
              F4
            </kbd>
            Edit Item
          </span>
          <span className="inline-flex items-center gap-1">
            <kbd className="px-1.5 py-0.5 rounded bg-white border border-slate-300 border-b-2 font-mono text-[10px] font-bold text-slate-700">
              F6
            </kbd>
            Cek Harga
          </span>
          <span className="inline-flex items-center gap-1">
            <kbd className="px-1.5 py-0.5 rounded bg-white border border-slate-300 border-b-2 font-mono text-[10px] font-bold text-slate-700">
              F7
            </kbd>
            Biaya Lain
          </span>
          <span className="inline-flex items-center gap-1">
            <kbd className="px-1.5 py-0.5 rounded bg-white border border-slate-300 border-b-2 font-mono text-[10px] font-bold text-slate-700">
              F8
            </kbd>
            Hold
          </span>
          <span className="inline-flex items-center gap-1">
            <kbd className="px-1.5 py-0.5 rounded bg-white border border-slate-300 border-b-2 font-mono text-[10px] font-bold text-slate-700">
              F9 / Enter
            </kbd>
            Bayar
          </span>
          <span className="inline-flex items-center gap-1">
            <kbd className="px-1.5 py-0.5 rounded bg-white border border-slate-300 border-b-2 font-mono text-[10px] font-bold text-slate-700">
              F10
            </kbd>
            Katalog
          </span>
          <span className="inline-flex items-center gap-1">
            <kbd className="px-1.5 py-0.5 rounded bg-white border border-slate-300 border-b-2 font-mono text-[10px] font-bold text-slate-700">
              ↑↓
            </kbd>
            Baris
          </span>
          <span className="inline-flex items-center gap-1">
            <kbd className="px-1.5 py-0.5 rounded bg-white border border-slate-300 border-b-2 font-mono text-[10px] font-bold text-slate-700">
              +/-
            </kbd>
            Qty
          </span>
          <span className="inline-flex items-center gap-1">
            <kbd className="px-1.5 py-0.5 rounded bg-white border border-slate-300 border-b-2 font-mono text-[10px] font-bold text-slate-700">
              Del
            </kbd>
            Hapus
          </span>
        </div>
        <div className="text-[11px] font-mono text-slate-500 shrink-0 tabular-nums">
          {products.length.toLocaleString('id-ID')} SKU aktif
        </div>
      </footer>
      </div>

      {/* Non-Blocking Scan Micro-Toast */}
      {scanToast && (
        <div className="fixed bottom-16 md:bottom-11 left-1/2 -translate-x-1/2 z-50 pointer-events-none">
          <div
            className={`px-3.5 py-2 rounded-lg shadow-md text-xs font-bold inline-flex items-center gap-2 border ${
              scanToast.kind === 'success'
                ? 'bg-emerald-600 text-white border-emerald-700'
                : scanToast.kind === 'error'
                  ? 'bg-rose-600 text-white border-rose-700'
                  : 'bg-blue-600 text-white border-blue-700'
            }`}
          >
            {scanToast.kind === 'success' ? (
              <CheckCircle2 className="w-3.5 h-3.5 text-white shrink-0" />
            ) : (
              <AlertCircle className="w-3.5 h-3.5 shrink-0" />
            )}
            <span>{scanToast.message}</span>
          </div>
        </div>
      )}

      {/* Clear Cart Confirmation Dialog (Zero window.confirm, LIFO Back Handled) */}
      {isClearConfirmOpen && (
        <div
          role="dialog"
          aria-modal="true"
          className="su-modal-dialog fixed inset-0 z-50 bg-slate-950/60 flex items-center justify-center p-4"
          onClick={() => setIsClearConfirmOpen(false)}
        >
          <div
            className="w-full max-w-sm rounded-xl bg-white border border-slate-200 p-5 space-y-4 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div>
              <h3 className="text-sm font-bold text-slate-900">Kosongkan Keranjang?</h3>
              <p className="text-xs text-slate-600 mt-1">
                Seluruh {cart.length} item ({totalPcs} pcs) di keranjang akan dihapus dari transaksi ini.
              </p>
            </div>
            <div className="flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setIsClearConfirmOpen(false)}
                className="min-h-[40px] px-4 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold cursor-pointer"
              >
                Batal
              </button>
              <button
                type="button"
                onClick={() => {
                  setCart([])
                  setSelectedCartIndex(null)
                  setGlobalDiscountValue('')
                  setOrderNote('')
                  setActiveHoldId(null)
                  setAuthorizations(new Map())
                  setIsClearConfirmOpen(false)
                  focusScanInputOnDesktop()
                }}
                className="min-h-[40px] px-4 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold cursor-pointer"
              >
                Ya, Kosongkan
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Customer Picker Dialog (DOM Windowed 50, LIFO Back Handled) */}
      {isCustomerPickerOpen && (
        <div
          role="dialog"
          aria-modal="true"
          className="su-modal-dialog fixed inset-0 z-50 bg-slate-950/60 flex items-center justify-center p-4"
          onClick={() => setIsCustomerPickerOpen(false)}
        >
          <div
            className="w-full max-w-md max-h-[80dvh] rounded-xl bg-white border border-slate-200 flex flex-col overflow-hidden shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="p-3.5 border-b border-slate-200 flex items-center justify-between gap-2">
              <h3 className="text-sm font-bold text-slate-900">Pilih Pelanggan</h3>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setIsCustomerPickerOpen(false)
                    setIsAddCustomerOpen(true)
                  }}
                  className="px-2.5 py-1.5 rounded-md bg-blue-600 text-white text-xs font-bold cursor-pointer"
                >
                  + Baru
                </button>
                <button
                  type="button"
                  onClick={() => setIsCustomerPickerOpen(false)}
                  className="px-2.5 py-1.5 rounded-md bg-slate-100 text-slate-700 text-xs font-bold cursor-pointer"
                >
                  Tutup
                </button>
              </div>
            </div>
            <div className="p-3 border-b border-slate-100">
              <input
                type="text"
                autoFocus
                value={customerSearch}
                onChange={(e) => setCustomerSearch(e.target.value)}
                placeholder="Cari nama atau nomor HP (08 / 628)..."
                className="w-full px-3 py-2 rounded-lg border border-slate-300 text-base sm:text-xs font-medium outline-none focus:border-blue-600"
              />
            </div>
            <div className="flex-1 overflow-y-auto divide-y divide-slate-100">
              <button
                type="button"
                onClick={() => {
                  setSelectedCustomer(null)
                  setIsCustomerPickerOpen(false)
                }}
                className="w-full px-4 py-2.5 text-left text-xs font-bold text-slate-700 hover:bg-slate-50 cursor-pointer"
              >
                Pelanggan Umum (Walk-in)
              </button>
              {filteredCustomers.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => {
                    setSelectedCustomer(c)
                    setIsCustomerPickerOpen(false)
                  }}
                  className="w-full px-4 py-2.5 text-left hover:bg-blue-50 cursor-pointer"
                >
                  <div className="text-xs font-bold text-slate-900">{c.name}</div>
                  {c.phone && <div className="text-[11px] text-slate-500 font-mono">{c.phone}</div>}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* Price Check (F6) & Category Catalog Browse (F10) Modal */}
      <RetailPriceCheckModal
        isOpen={priceCheckModal.isOpen}
        initialTab={priceCheckModal.tab}
        onClose={() => {
          setPriceCheckModal((prev) => ({ ...prev, isOpen: false }))
          focusScanInputOnDesktop()
        }}
        products={products}
        categories={categories}
        skuIndexMap={skuIndexMap}
        onSelectProduct={(p, v) => handleSelectCatalogProduct(p, v, 1)}
        formatIDR={formatIDR}
      />

      {/* Shared POS Operational Modals (100% Reused — 13 Anti-Miss Contracts) */}
      <VariantSelectorModal
        isOpen={Boolean(variantModalProduct)}
        onClose={() => setVariantModalProduct(null)}
        product={variantModalProduct}
        salesType="basic"
        existingProductQtyInCart={
          variantModalProduct?.id ? getCartProductQty(cart as any, variantModalProduct.id) : 0
        }
        existingVariantQtyMap={
          variantModalProduct?.id
            ? cart.reduce<Record<string, number>>((acc, item) => {
                if (item?.product?.id === variantModalProduct.id && item?.selectedVariant?.id) {
                  acc[item.selectedVariant.id] =
                    (acc[item.selectedVariant.id] || 0) + Math.max(0, Number(item.quantity) || 0)
                }
                return acc
              }, {})
            : {}
        }
        onAddToCart={(item) => {
          addLineToCart(
            item.product,
            item.selectedVariant || null,
            item.selectedModifiers || [],
            item.quantity || 1,
            item.note || undefined
          )
          setVariantModalProduct(null)
          focusScanInputOnDesktop()
        }}
      />

      <CartItemEditModal
        isOpen={editCartIndex !== null}
        onClose={() => {
          setEditCartIndex(null)
          focusScanInputOnDesktop()
        }}
        item={editCartIndex !== null ? cart[editCartIndex] : null}
        salesType="basic"
        maxQuantity={
          editCartIndex !== null &&
          cart[editCartIndex] &&
          !String(cart[editCartIndex].product?.id || '').startsWith('custom-')
            ? (() => {
                const line = cart[editCartIndex]
                const fresh = productByIdMap.get(line.product?.id) || line.product
                return getRemainingAllowedQty(cart as any, fresh, line.selectedVariant || null, editCartIndex)
              })()
            : null
        }
        isGuarded={editCartIndex !== null && cart[editCartIndex] ? isItemGuarded(cart[editCartIndex]) : false}
        costPrice={editCartIndex !== null && cart[editCartIndex] ? getItemCostPrice(cart[editCartIndex]) : 0}
        allowOverride={Boolean(priceGuardSettings.require_approver_pin || priceGuardSettings.require_reason)}
        existingAuthorization={
          editCartIndex !== null
            ? authorizations.get(`item_${editCartIndex}`) || cart[editCartIndex]?.authorization
            : undefined
        }
        onRequestAuthorization={(data) => {
          if (editCartIndex === null) return
          const targetIdx = editCartIndex
          const currentItem = cart[targetIdx]
          if (!currentItem) return
          setAuthModalState({
            isOpen: true,
            type: 'line_item_price',
            title: 'Otorisasi Batas Harga',
            targetDescription: `${currentItem.product.name} (Harga Diminta: ${formatIDR(data.proposedPrice)})`,
            productId: currentItem.product.id || null,
            proposedPrice: data.proposedPrice,
            currentPrice: data.currentPrice,
            discountApplied: data.discountApplied,
            itemIndex: targetIdx,
            onSuccessCallback: (authRecord) => {
              setAuthorizations((prev) => {
                const next = new Map(prev)
                next.set(`item_${targetIdx}`, authRecord)
                return next
              })
              setCart((prev) =>
                prev.map((line, i) =>
                  i === targetIdx
                    ? {
                        ...line,
                        finalPrice: data.proposedPrice + (data.discountApplied || 0),
                        discount: data.discountApplied || 0,
                        authorization: authRecord,
                        isManualPriceOverride: true
                      }
                    : line
                )
              )
              setAuthModalState((prev) => ({ ...prev, isOpen: false }))
              setEditCartIndex(null)
              focusScanInputOnDesktop()
            }
          })
        }}
        onSave={(updates: any) => {
          if (editCartIndex === null) return
          setCart((prev) =>
            prev.map((line, i) => {
              if (i !== editCartIndex) return line
              const rawQty = Number(updates?.quantity ?? line.quantity)
              const nextQty = Number.isFinite(rawQty) ? Math.max(1, Math.floor(rawQty)) : line.quantity
              const rawPrice = Number(updates?.finalPrice ?? line.finalPrice)
              const nextPrice = Number.isFinite(rawPrice) ? Math.max(0, rawPrice) : line.finalPrice
              const rawDisc = Number(updates?.discount ?? line.discount)
              const nextDisc = Number.isFinite(rawDisc)
                ? Math.max(0, Math.min(nextPrice, rawDisc))
                : line.discount
              const priceChanged = updates?.finalPrice !== undefined && nextPrice !== Number(line.finalPrice)
              const updated: RetailCartLine = {
                ...line,
                quantity: nextQty,
                finalPrice: nextPrice,
                discount: nextDisc,
                note: updates?.note !== undefined ? updates.note : line.note,
                isManualPriceOverride: priceChanged ? true : line.isManualPriceOverride
              }
              return priceChanged ? updated : applyWholesalePricing(updated, nextQty)
            })
          )
          setEditCartIndex(null)
          focusScanInputOnDesktop()
        }}
        onRemove={() => {
          if (editCartIndex === null) return
          handleRemoveCartRow(editCartIndex)
          setEditCartIndex(null)
          focusScanInputOnDesktop()
        }}
      />

      <GlobalDiscountModal
        isOpen={isGlobalDiscountOpen}
        onClose={() => {
          setIsGlobalDiscountOpen(false)
          focusScanInputOnDesktop()
        }}
        currentDiscountType={globalDiscountType}
        currentDiscountValue={globalDiscountValue}
        subtotal={netSubtotal}
        requireAuth={Boolean(priceGuardSettings.require_global_discount_auth)}
        existingAuthorization={authorizations.get('global_discount')}
        onRequestAuthorization={(data) => {
          setAuthModalState({
            isOpen: true,
            type: 'global_discount',
            title: 'Otorisasi Diskon Global',
            targetDescription: `Diskon Global Keranjang (${formatIDR(data.calculatedDiscount)})`,
            discountApplied: data.calculatedDiscount,
            onSuccessCallback: (authRecord) => {
              setAuthorizations((prev) => {
                const next = new Map(prev)
                next.set('global_discount', authRecord)
                return next
              })
              setGlobalDiscountType(data.discountType)
              setGlobalDiscountValue(data.discountValue)
              setAuthModalState((prev) => ({ ...prev, isOpen: false }))
              setIsGlobalDiscountOpen(false)
              focusScanInputOnDesktop()
            }
          })
        }}
        onApply={(type, val) => {
          setGlobalDiscountType(type)
          setGlobalDiscountValue(val)
          if (!val || Number(val) <= 0) {
            setAuthorizations((prev) => {
              const next = new Map(prev)
              next.delete('global_discount')
              return next
            })
          }
          setIsGlobalDiscountOpen(false)
          focusScanInputOnDesktop()
        }}
      />

      <OrderNoteModal
        isOpen={isOrderNoteOpen}
        onClose={() => {
          setIsOrderNoteOpen(false)
          focusScanInputOnDesktop()
        }}
        currentNote={orderNote}
        onSave={(n) => setOrderNote(n)}
      />

      <HoldModal
        isOpen={isHoldModalOpen}
        onClose={() => {
          setIsHoldModalOpen(false)
          focusScanInputOnDesktop()
        }}
        heldOrders={heldOrders}
        onResumeCart={handleResumeHold}
        onDeleteHold={handleDeleteHold}
        timezone={activeBusiness?.timezone}
        onPrintHoldOrder={(h) => {
          const rData = buildHoldOrderReceiptData(h, {
            businessName: activeBusiness?.name,
            cashierName,
            timezone: activeBusiness?.timezone
          })
          setPreviewReceipt(rData)
          setIsPreviewReceiptOpen(true)
        }}
      />

      <ShiftModal
        isOpen={isShiftModalOpen}
        onClose={() => {
          setIsShiftModalOpen(false)
          focusScanInputOnDesktop()
        }}
        activeShift={activeShift}
        cashierName={cashierName}
        accounts={accounts}
        posRegisters={posRegisters}
        onOpenShift={handleOpenShift}
        onCloseShift={handleCloseShift}
        timezone={activeBusiness?.timezone}
      />

      <CashPaymentModal
        isOpen={isPaymentModalOpen}
        onClose={() => {
          setIsPaymentModalOpen(false)
          focusScanInputOnDesktop()
        }}
        grandTotal={grandTotal}
        cartItems={mapCartToSplitItems(cart)}
        accounts={accounts}
        activeShift={activeShift}
        activeRegisterAccountId={
          activeShift?.register_id
            ? posRegisters.find((r) => r.id === activeShift.register_id)?.account_id
            : null
        }
        businessId={businessId}
        customerName={selectedCustomer?.name || 'Walk-in Customer'}
        customerPhone={selectedCustomer?.phone || ''}
        customerUnpaidOrders={customerUnpaidOrders}
        timezone={activeBusiness?.timezone}
        onConfirmPayment={handleConfirmPayment}
      />

      <PaymentSuccessView
        isOpen={isSuccessOpen}
        onClose={() => {
          setIsSuccessOpen(false)
          setTimeout(() => focusScanInputOnDesktop(), 60)
        }}
        receipt={receiptData}
        orderId={lastCreatedOrderId}
        checkoutAttemptId={lastAttemptId}
        isSyncingOrderNumber={isSyncingOrderNumber}
      />

      <ReceiptPreviewModal
        isOpen={isPreviewReceiptOpen}
        onClose={() => setIsPreviewReceiptOpen(false)}
        receipt={previewReceipt}
      />

      <RetailCustomItemModal
        isOpen={isCustomItemOpen}
        onClose={() => {
          setIsCustomItemOpen(false)
          focusScanInputOnDesktop()
        }}
        onAddCustomItem={handleAddCustomItem}
        formatIDR={formatIDR}
      />

      <PriceAuthorizationModal
        isOpen={authModalState.isOpen}
        onClose={() => setAuthModalState((prev) => ({ ...prev, isOpen: false }))}
        onSuccess={(authRecord) => {
          if (authModalState.onSuccessCallback) {
            authModalState.onSuccessCallback(authRecord)
          }
        }}
        authorizationType={authModalState.type}
        title={authModalState.title}
        targetDescription={authModalState.targetDescription}
        productId={authModalState.productId}
        proposedPrice={authModalState.proposedPrice}
        currentPrice={authModalState.currentPrice}
        discountApplied={authModalState.discountApplied}
        requirePin={Boolean(priceGuardSettings.require_approver_pin)}
        requireReason={Boolean(priceGuardSettings.require_reason)}
      />

      <AddCustomerModal
        isOpen={isAddCustomerOpen}
        onClose={() => setIsAddCustomerOpen(false)}
        businessId={businessId}
        onSave={(cust) => {
          if (cust) {
            notifyCustomerDirectoryUpdate(cust, 'upsert', businessId)
            setSelectedCustomer(cust)
          }
          setIsAddCustomerOpen(false)
        }}
      />

      <POSBluetoothQuickReconnectModal
        isOpen={isBluetoothQuickOpen}
        onClose={() => setIsBluetoothQuickOpen(false)}
      />
    </div>
  )
}
