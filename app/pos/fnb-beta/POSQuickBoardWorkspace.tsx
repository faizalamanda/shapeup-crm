"use client"

import { useState, useEffect, useMemo, useCallback, useRef } from 'react'
import { supabase } from '@/lib/supabase'
import { useUserContext } from '@/components/UserContext'
import { usePosCatalog, PosSalesType, resolvePosItemPrice } from '@/lib/posCatalogStore'
import { useCustomerDirectory, matchesCustomerQuery, notifyCustomerDirectoryUpdate } from '@/lib/customerDirectoryStore'
import { useModalBackHandler } from '@/hooks/useModalBackHandler'
import { parseProductSearchQuery, scoreProductMatch } from '@/lib/productSearchHelper'
import {
  playPosBeep,
  findExactSkuMatch,
  getRemainingAllowedQty,
  getCartProductQty
} from '@/lib/pos/posScanAndStock'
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
import { getStoredKitchenSettings, buildTableOptions } from '@/lib/pos/kitchenSettings'
import { buildKitchenTicketsFromItems, KitchenTicketData } from '@/lib/pos/kitchenTicketBuilder'
import { dispatchAllKitchenTickets } from '@/lib/pos/kitchenPrinterDispatcher'
import { syncProductionStationCache } from '@/lib/pos/productionRoutingService'
import { getStoredReceiptSettings } from '../components/ReceiptSettingsModal'
import { ReceiptData, warmUpBluetoothPrinter } from '@/lib/pos/printerAdapter'
import { buildReceiptDataFromOrder, buildHoldOrderReceiptData } from '@/lib/pos/receiptDataBuilder'
import {
  QuickBoardConfig,
  createDefaultQuickBoardConfig,
  readQuickBoardCache,
  writeQuickBoardCache,
  fetchQuickBoardConfig,
  saveQuickBoardConfig,
  getQuickBoardColorToken,
  pickDeterministicQuickBoardColor
} from '@/lib/pos/quickBoardStore'
import QuickBoardGrid from './QuickBoardGrid'
import VariantSelectorModal from '../components/VariantSelectorModal'
import CashPaymentModal, { type PaymentResult } from '../components/CashPaymentModal'
import PaymentSuccessView from '../components/PaymentSuccessView'
import ShiftModal from '../components/ShiftModal'
import HoldModal from '../components/HoldModal'
import KitchenTicketPreviewModal from '../components/KitchenTicketPreviewModal'
import ReceiptPreviewModal from '../components/ReceiptPreviewModal'
import CartItemEditModal from '../components/CartItemEditModal'
import GlobalDiscountModal from '../components/GlobalDiscountModal'
import OrderNoteModal from '../components/OrderNoteModal'
import PriceAuthorizationModal, { AuthorizationRecord } from '../components/PriceAuthorizationModal'
import { PriceGuardSettings, DEFAULT_PRICE_GUARD_SETTINGS } from '@/lib/priceGuard/types'
import AddCustomerModal from '../../orders/pos/components/AddCustomerModal'
import POSBluetoothStatusBar from '../components/POSBluetoothStatusBar'
import POSBluetoothQuickReconnectModal from '../components/POSBluetoothQuickReconnectModal'

const VISIBLE_CATALOG_BATCH = 60
const MAX_VISIBLE_CUSTOMERS = 50

interface CartLine {
  product: any
  selectedVariant?: any | null
  selectedModifiers?: any[]
  quantity: number
  finalPrice: number
  discount: number
  note?: string
  authorization?: AuthorizationRecord
}

interface POSQuickBoardWorkspaceProps {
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

export default function POSQuickBoardWorkspace({
  onBackToHub,
  preloadedSession,
  onOpenOrderHistory,
  hasExternalModalOpen = false
}: POSQuickBoardWorkspaceProps) {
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
    updateLocalStock
  } = usePosCatalog(supabase, businessId)

  const productByIdMap = useMemo(() => {
    const map = new Map<string, any>()
    for (const p of products || []) {
      if (p?.id) map.set(p.id, p)
    }
    return map
  }, [products])

  // Reactive Customer Directory (0ms cache + DOM windowing)
  const { customers } = useCustomerDirectory({ businessId })

  // QuickBoard Layout State (0ms cache hydration + cloud SWR sync)
  const [boardConfig, setBoardConfig] = useState<QuickBoardConfig>(() =>
    readQuickBoardCache(businessId) || createDefaultQuickBoardConfig()
  )
  const [savingBoard, setSavingBoard] = useState(false)
  const [boardSaveError, setBoardSaveError] = useState<string | null>(null)

  useEffect(() => {
    if (!businessId) return
    const cached = readQuickBoardCache(businessId)
    setBoardConfig(cached || createDefaultQuickBoardConfig())
    let cancelled = false
    fetchQuickBoardConfig(businessId).then((remote) => {
      if (!cancelled && remote) {
        setBoardConfig(remote)
      }
    })
    return () => {
      cancelled = true
    }
  }, [businessId])

  const handleUpdateBoardConfig = useCallback(
    async (nextConfig: QuickBoardConfig, persist = true) => {
      setBoardConfig(nextConfig)
      if (!businessId) return
      writeQuickBoardCache(businessId, nextConfig)
      if (!persist) return

      setSavingBoard(true)
      setBoardSaveError(null)
      const res = await saveQuickBoardConfig(businessId, nextConfig)
      setSavingBoard(false)
      if (!res.ok && res.error) {
        setBoardSaveError(res.error)
      }
    },
    [businessId]
  )

  // Always enforce F&B mode inside QuickBoard (stations, kitchen tickets, table number, salesType)
  const [kitchenConfig, setKitchenConfig] = useState(() => {
    const rSettings = getStoredReceiptSettings(activeBusiness?.name)
    return getStoredKitchenSettings(rSettings.paperSize)
  })
  const tableOptions = useMemo(() => buildTableOptions(kitchenConfig), [kitchenConfig])

  // Sync production stations cache & sequence counter on mount
  useEffect(() => {
    if (!businessId) return
    let cancelled = false
    const syncStations = async () => {
      try {
        const res = await fetch(`/api/pos/stations?business_id=${encodeURIComponent(businessId)}`, {
          headers: { 'x-business-id': businessId }
        })
        if (!res.ok || cancelled) return
        const data = await res.json().catch(() => null)
        if (data?.success && !cancelled) {
          syncProductionStationCache(data.stations || [], data.categories || [])
        }
      } catch {
        // Offline safe: existing localStorage cache remains intact
      }
    }
    void syncStations()
    void hydrateLocalSequenceCounter(businessId, activeBusiness?.timezone, cashierName)
    void flushOfflineOrderQueue(businessId)
    const rSettings = getStoredReceiptSettings(activeBusiness?.name)
    setKitchenConfig(getStoredKitchenSettings(rSettings.paperSize))
    return () => {
      cancelled = true
    }
  }, [businessId, activeBusiness?.name, activeBusiness?.timezone, cashierName])

  // Background outbox sync & counts
  const [outboxCounts, setOutboxCounts] = useState(() => getOutboxCountsSync(businessId))
  useEffect(() => {
    if (!businessId) return
    setOutboxCounts(getOutboxCountsSync(businessId))
    const stopSync = startOutboxBackgroundSync(businessId)
    const unsub = subscribeOutboxChanged(businessId, () => {
      setOutboxCounts(getOutboxCountsSync(businessId))
    })
    return () => {
      stopSync()
      unsub()
    }
  }, [businessId])

  // Load Price Guard settings, held orders & resilient fallbacks
  const [priceGuardSettings, setPriceGuardSettings] = useState<PriceGuardSettings>(DEFAULT_PRICE_GUARD_SETTINGS)
  const [authorizations, setAuthorizations] = useState<Map<string, AuthorizationRecord>>(new Map())
  const [authModalState, setAuthModalState] = useState<{
    isOpen: boolean
    type: 'line_item_price' | 'global_discount'
    title?: string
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
    targetDescription: ''
  })
  const lastBarcodeSubmitAtRef = useRef<number>(0)

  const [heldOrders, setHeldOrders] = useState<any[]>([])
  useEffect(() => {
    if (!businessId) return
    let cancelled = false

    fetch(`/api/settings/pos?business_id=${encodeURIComponent(businessId)}`, {
      headers: { 'x-business-id': businessId }
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!cancelled && data?.settings) {
          setPriceGuardSettings(data.settings)
        }
      })
      .catch(() => {})

    fetch(`/api/pos/hold?business_id=${encodeURIComponent(businessId)}`, {
      headers: { 'x-business-id': businessId }
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (!cancelled && Array.isArray(data?.heldOrders)) {
          setHeldOrders(data.heldOrders)
        }
      })
      .catch(() => {})

    if (accounts.length === 0) {
      supabase
        .from('accounts')
        .select('id, code, name, type')
        .eq('business_id', businessId)
        .in('type', ['ASSET', 'EQUITY'])
        .order('code', { ascending: true })
        .then(({ data }) => {
          if (!cancelled && data && data.length > 0) setAccounts(data)
        })
    }

    if (posRegisters.length === 0) {
      supabase
        .from('pos_registers')
        .select('id, name, account_id')
        .eq('business_id', businessId)
        .eq('status', 'active')
        .order('name', { ascending: true })
        .then(({ data }) => {
          if (!cancelled && data && data.length > 0) setPosRegisters(data)
        })
    }

    if (!activeShift && !preloadedSession?.activeShift) {
      fetch(`/api/pos/shifts?business_id=${encodeURIComponent(businessId)}`, {
        headers: { 'x-business-id': businessId }
      })
        .then((r) => (r.ok ? r.json() : null))
        .then((data) => {
          if (!cancelled && data?.activeShift) setActiveShift(data.activeShift)
        })
        .catch(() => {})
    }

    return () => {
      cancelled = true
    }
  }, [businessId, accounts.length, posRegisters.length, activeShift, preloadedSession?.activeShift])

  // Primary Mode Tabs (Unified: QuickBoard custom pages | Semua Menu | Keypad)
  const [activeModeTab, setActiveModeTab] = useState<'favorites' | 'catalog' | 'keypad'>('favorites')
  const [isBoardEditMode, setIsBoardEditMode] = useState(false)
  const [selectedCategoryId, setSelectedCategoryId] = useState<string | null>(null)
  const [searchQuery, setSearchQuery] = useState('')
  const [visibleCatalogCount, setVisibleCatalogCount] = useState(VISIBLE_CATALOG_BATCH)
  const searchInputRef = useRef<HTMLInputElement | null>(null)

  // Keypad State (Custom Nominal + Custom Item Name)
  const [keypadAmount, setKeypadAmount] = useState('0')
  const [keypadLabel, setKeypadLabel] = useState('')

  // F&B Cart & Order State
  const [salesType, setSalesType] = useState<PosSalesType>('dine_in')
  const [selectedTable, setSelectedTable] = useState('')
  const [cart, setCart] = useState<CartLine[]>([])
  const [selectedCustomer, setSelectedCustomer] = useState<any | null>(null)
  const [orderNote, setOrderNote] = useState('')
  const [activeHoldId, setActiveHoldId] = useState<string | null>(null)
  const [globalDiscountType, setGlobalDiscountType] = useState<'nominal' | 'percent'>('nominal')
  const [globalDiscountValue, setGlobalDiscountValue] = useState('')

  // Customer picker & mobile cart
  const [isCustomerPickerOpen, setIsCustomerPickerOpen] = useState(false)
  const [customerSearch, setCustomerSearch] = useState('')
  const [isAddCustomerOpen, setIsAddCustomerOpen] = useState(false)
  const [isMobileCartOpen, setIsMobileCartOpen] = useState(false)

  // Modals State
  const [variantModalProduct, setVariantModalProduct] = useState<any | null>(null)
  const [editCartIndex, setEditCartIndex] = useState<number | null>(null)
  const [isGlobalDiscountOpen, setIsGlobalDiscountOpen] = useState(false)
  const [isOrderNoteOpen, setIsOrderNoteOpen] = useState(false)
  const [isHoldModalOpen, setIsHoldModalOpen] = useState(false)
  const [isShiftModalOpen, setIsShiftModalOpen] = useState(false)
  const [isPaymentModalOpen, setIsPaymentModalOpen] = useState(false)
  const [isBluetoothModalOpen, setIsBluetoothModalOpen] = useState(false)
  const [kitchenPreviewTickets, setKitchenPreviewTickets] = useState<KitchenTicketData[]>([])
  const [isKitchenPreviewOpen, setIsKitchenPreviewOpen] = useState(false)
  const [previewReceipt, setPreviewReceipt] = useState<ReceiptData | null>(null)
  const [isPreviewReceiptOpen, setIsPreviewReceiptOpen] = useState(false)

  // Payment Completion View State
  const [isSuccessOpen, setIsSuccessOpen] = useState(false)
  const [receiptData, setReceiptData] = useState<ReceiptData | null>(null)
  const [lastCreatedOrderId, setLastCreatedOrderId] = useState<string | null>(null)
  const [lastAttemptId, setLastAttemptId] = useState<string | null>(null)
  const [isSyncingOrderNumber, setIsSyncingOrderNumber] = useState(false)

  // Non-blocking feedback toast
  const [toastMsg, setToastMsg] = useState<{ text: string; tone: 'ok' | 'err' } | null>(null)
  const toastTimerRef = useRef<any>(null)
  const showToast = useCallback((text: string, tone: 'ok' | 'err' = 'ok') => {
    setToastMsg({ text, tone })
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current)
    toastTimerRef.current = setTimeout(() => setToastMsg(null), 2400)
  }, [])

  // LIFO back handlers for local drawers/dialogs
  useModalBackHandler(isMobileCartOpen, () => setIsMobileCartOpen(false))
  useModalBackHandler(isCustomerPickerOpen, () => setIsCustomerPickerOpen(false))

  const formattedSelectedTable = selectedTable.trim()
  const combinedOrderNote = useMemo(() => {
    const parts: string[] = []
    if (formattedSelectedTable) parts.push(`Meja: ${formattedSelectedTable}`)
    if (orderNote.trim()) parts.push(orderNote.trim())
    return parts.join(' | ')
  }, [formattedSelectedTable, orderNote])

  // Switch salesType and recalculate non-custom cart item prices dynamically
  const handleSalesTypeChange = (nextType: PosSalesType) => {
    setSalesType(nextType)
    setCart((prev) =>
      prev.map((line) => {
        if (String(line.product?.id || '').startsWith('custom-')) return line
        const parentPrice = resolvePosItemPrice(line.product, nextType, Number(line.product?.price || 0))
        const basePrice = line.selectedVariant
          ? resolvePosItemPrice(line.selectedVariant, nextType, parentPrice)
          : parentPrice
        const modExtra = Array.isArray(line.selectedModifiers)
          ? line.selectedModifiers.reduce((s, m) => s + Number(m?.priceExtra || 0), 0)
          : 0
        return { ...line, finalPrice: basePrice + modExtra }
      })
    )
  }

  // Cart Calculations (matches POSWorkspace netSubtotal standard)
  const subtotal = useMemo(
    () => cart.reduce((sum, item) => sum + Number(item.finalPrice || 0) * Number(item.quantity || 0), 0),
    [cart]
  )
  const itemDiscountTotal = useMemo(
    () => cart.reduce((sum, item) => sum + Number(item.discount || 0), 0),
    [cart]
  )
  const netSubtotal = Math.max(0, subtotal - itemDiscountTotal)
  const globalDiscountAmount = useMemo(() => {
    const raw = Number(globalDiscountValue || 0)
    if (!Number.isFinite(raw) || raw <= 0) return 0
    if (globalDiscountType === 'percent') {
      return Math.min(netSubtotal, Math.round((netSubtotal * raw) / 100))
    }
    return Math.min(netSubtotal, Math.round(raw))
  }, [globalDiscountType, globalDiscountValue, netSubtotal])
  const totalDiscount = itemDiscountTotal + globalDiscountAmount
  const grandTotal = Math.max(0, subtotal - totalDiscount)
  const totalItemCount = useMemo(
    () => cart.reduce((sum, item) => sum + Number(item.quantity || 0), 0),
    [cart]
  )
  const cartQtyByProductId = useMemo(() => {
    const map = new Map<string, number>()
    for (const line of cart) {
      const pid = line?.product?.id
      if (pid) map.set(pid, (map.get(pid) || 0) + Number(line.quantity || 0))
    }
    return map
  }, [cart])

  // Filtered Catalog for "Semua Menu" tab
  const filteredCatalog = useMemo(() => {
    const list = products || []
    const q = searchQuery.trim()
    const base = selectedCategoryId ? list.filter((p) => p?.category_id === selectedCategoryId) : list
    if (!q) return base
    const parsed = parseProductSearchQuery(q)
    const scored: { product: any; score: number }[] = []
    for (const p of base) {
      if (!p) continue
      const res = scoreProductMatch(p, parsed)
      if (res.score > 0) scored.push({ product: p, score: res.score })
    }
    scored.sort((a, b) => b.score - a.score || (a.product.name || '').localeCompare(b.product.name || '', 'id'))
    return scored.map((s) => s.product)
  }, [products, selectedCategoryId, searchQuery])

  const visibleCatalog = useMemo(
    () => filteredCatalog.slice(0, visibleCatalogCount),
    [filteredCatalog, visibleCatalogCount]
  )

  const filteredCustomers = useMemo(() => {
    const list = customers || []
    const q = customerSearch.trim()
    if (!q) return list.slice(0, MAX_VISIBLE_CUSTOMERS)
    return list.filter((c) => matchesCustomerQuery(c, q)).slice(0, MAX_VISIBLE_CUSTOMERS)
  }, [customers, customerSearch])

  // Add Product / Variant / Custom Item to Cart with Stock Guard
  const addLineToCart = useCallback(
    (
      product: any,
      selectedVariant: any | null = null,
      selectedModifiers: any[] = [],
      addQty = 1,
      note?: string
    ): boolean => {
      const freshProduct = productByIdMap.get(product?.id) || product
      const remaining = getRemainingAllowedQty(cart as any, freshProduct, selectedVariant)
      if (remaining !== null && remaining < addQty) {
        playPosBeep('error')
        showToast(`Stok tidak cukup untuk ${freshProduct.name} (sisa ${remaining})`, 'err')
        return false
      }

      const parentPrice = resolvePosItemPrice(freshProduct, salesType, Number(freshProduct?.price || 0))
      const basePrice = selectedVariant
        ? resolvePosItemPrice(selectedVariant, salesType, parentPrice)
        : parentPrice
      const modExtra = selectedModifiers.reduce((s, m) => s + Number(m?.priceExtra || 0), 0)
      const unitPrice = basePrice + modExtra

      setCart((prev) => {
        const modKey = selectedModifiers.map((m) => m.id || m.name).sort().join('|')
        const idx = prev.findIndex((item) => {
          if (item.product?.id !== freshProduct.id) return false
          if ((item.selectedVariant?.id || null) !== (selectedVariant?.id || null)) return false
          const itemModKey = (item.selectedModifiers || []).map((m: any) => m.id || m.name).sort().join('|')
          return itemModKey === modKey && !item.note && !note
        })
        if (idx >= 0) {
          const copy = [...prev]
          copy[idx] = { ...copy[idx], quantity: copy[idx].quantity + addQty, finalPrice: unitPrice }
          return copy
        }
        return [
          ...prev,
          {
            product: freshProduct,
            selectedVariant,
            selectedModifiers,
            quantity: addQty,
            finalPrice: unitPrice,
            discount: 0,
            note
          }
        ]
      })

      playPosBeep('success')
      showToast(
        `+1 ${selectedVariant ? `${freshProduct.name} - ${selectedVariant.name}` : freshProduct.name}`,
        'ok'
      )
      return true
    },
    [cart, productByIdMap, salesType, showToast]
  )

  const handleProductTap = useCallback(
    (product: any) => {
      if (!product) return
      const fresh = productByIdMap.get(product.id) || product
      const hasVariants = Array.isArray(fresh.product_variants) && fresh.product_variants.length > 0
      const hasModifiers = Array.isArray(fresh.product_modifiers) && fresh.product_modifiers.length > 0
      if (hasVariants || hasModifiers || fresh.has_variants) {
        setVariantModalProduct(fresh)
        return
      }
      addLineToCart(fresh)
    },
    [productByIdMap, addLineToCart]
  )

  const handleAddCustomItem = useCallback(
    (label: string, price: number, seedId?: string) => {
      const cleanName = (label || 'Item Custom').trim()
      const cleanPrice = Math.max(0, Math.round(Number(price || 0)))
      const customId = seedId ? `custom-${seedId}` : `custom-${Date.now()}`
      setCart((prev) => {
        const idx = prev.findIndex(
          (l) => l.product?.id === customId && l.finalPrice === cleanPrice && l.product?.name === cleanName
        )
        if (idx >= 0) {
          const copy = [...prev]
          copy[idx] = { ...copy[idx], quantity: copy[idx].quantity + 1 }
          return copy
        }
        return [
          ...prev,
          {
            product: {
              id: customId,
              name: cleanName,
              price: cleanPrice,
              cost_price: 0,
              stock_type: 'non_tracked',
              stock_quantity: 0
            },
            quantity: 1,
            finalPrice: cleanPrice,
            discount: 0
          }
        ]
      })
      playPosBeep('success')
      showToast(`+1 ${cleanName}`, 'ok')
    },
    [showToast]
  )

  const handleUpdateQty = (index: number, delta: number) => {
    const item = cart[index]
    if (!item) return
    const nextQty = item.quantity + delta
    if (nextQty <= 0) {
      setAuthorizations((prev) => {
        if (prev.size === 0) return prev
        const next = new Map<string, AuthorizationRecord>()
        prev.forEach((val, key) => {
          if (key.startsWith('item_')) {
            const idx = Number(key.slice(5))
            if (idx < index) next.set(key, val)
            else if (idx > index) next.set(`item_${idx - 1}`, val)
          } else {
            next.set(key, val)
          }
        })
        return next
      })
      setCart((prev) => prev.filter((_, i) => i !== index))
      return
    }
    if (delta > 0 && !String(item.product?.id || '').startsWith('custom-')) {
      const fresh = productByIdMap.get(item.product?.id) || item.product
      const rem = getRemainingAllowedQty(cart as any, fresh, item.selectedVariant || null)
      if (rem !== null && rem < delta) {
        playPosBeep('error')
        showToast(`Stok maksimal tercapai untuk ${fresh.name}`, 'err')
        return
      }
    }
    setCart((prev) => prev.map((line, i) => (i === index ? { ...line, quantity: nextQty } : line)))
  }

  const handleBarcodeSubmit = useCallback(
    (raw: string) => {
      const q = raw.trim()
      if (!q) return
      lastBarcodeSubmitAtRef.current = performance.now()
      const match = findExactSkuMatch(products, q)
      if (match.status === 'single' && match.product) {
        const p = match.product
        if (p.stock_type === 'unavailable') {
          playPosBeep('error')
          showToast(`Produk "${p.name}" sedang tidak tersedia`, 'err')
          setSearchQuery('')
          return
        }
        const hasRequiredModifiers =
          Array.isArray(p.product_modifiers) &&
          p.product_modifiers.some((m: { required?: boolean | null }) => Boolean(m?.required))
        if (match.matchedVariant && !hasRequiredModifiers) {
          addLineToCart(p, match.matchedVariant)
        } else {
          handleProductTap(p)
        }
        setSearchQuery('')
      } else if (match.status === 'multiple') {
        playPosBeep('error')
        showToast('SKU cocok ke beberapa produk — pilih manual', 'err')
        setActiveModeTab('catalog')
      } else {
        playPosBeep('error')
        showToast(`SKU "${q}" tidak ditemukan`, 'err')
      }
    },
    [products, addLineToCart, handleProductTap, showToast]
  )

  // Kitchen Production Printing (Direct from Cart — full F&B station routing)
  const handlePrintKitchenFromCart = useCallback(() => {
    if (cart.length === 0) return
    const rSettings = getStoredReceiptSettings(activeBusiness?.name)
    const kSettings = getStoredKitchenSettings(rSettings.paperSize)
    const tickets = buildKitchenTicketsFromItems(
      cart,
      {
        orderNumber: activeHoldId ? `#HLD-${activeHoldId.slice(0, 6).toUpperCase()}` : 'POS-DRAFT',
        customerName: selectedCustomer?.name || 'Walk-in',
        orderNote: combinedOrderNote || undefined,
        createdAt: new Date(),
        orderType: salesType === 'take_away' ? 'TAKEAWAY' : 'DINE-IN'
      },
      {
        businessName: activeBusiness?.name,
        settings: kSettings,
        fallbackPaperSize: rSettings.paperSize,
        cashierName,
        tableNumber: formattedSelectedTable ? formattedSelectedTable.toUpperCase() : undefined,
        ticketKind: activeHoldId ? 'HOLD' : 'NEW'
      }
    )
    if (tickets.length === 0) {
      showToast('Tidak ada item menu untuk dicetak ke dapur.', 'err')
      return
    }
    setKitchenPreviewTickets(tickets)
    setIsKitchenPreviewOpen(true)
  }, [cart, activeBusiness?.name, activeHoldId, selectedCustomer?.name, combinedOrderNote, salesType, cashierName, formattedSelectedTable, showToast])

  // Hold Order — delegated to shared posCartPayloadHelper
  const handleHoldOrder = async () => {
    if (cart.length === 0) return
    try {
      const effectiveOrderNote = combinedOrderNote || undefined
      const data = await saveHoldOrderRequest({
        businessId,
        holdId: activeHoldId,
        customerId: selectedCustomer?.id || null,
        customerName: selectedCustomer?.name || 'Walk-in',
        cart,
        grandTotal,
        note: effectiveOrderNote
      })

      setHeldOrders((prev) => {
        if (activeHoldId && prev.some((h) => h.id === activeHoldId)) {
          return prev.map((h) => (h.id === activeHoldId ? data.heldOrder : h))
        }
        return [data.heldOrder, ...prev]
      })

      const rSettings = getStoredReceiptSettings(activeBusiness?.name)
      const kSettings = getStoredKitchenSettings(rSettings.paperSize)
      if (kSettings.enabled && kSettings.autoPrintOnHold) {
        const tickets = buildKitchenTicketsFromItems(
          cart,
          {
            orderNumber: `#HLD-${String(data.heldOrder.id).slice(0, 6).toUpperCase()}`,
            customerName: selectedCustomer?.name || 'Walk-in',
            orderNote: effectiveOrderNote,
            createdAt: new Date(),
            orderType: salesType === 'take_away' ? 'TAKEAWAY' : 'DINE-IN'
          },
          {
            businessName: activeBusiness?.name,
            settings: kSettings,
            fallbackPaperSize: rSettings.paperSize,
            cashierName,
            tableNumber: formattedSelectedTable ? formattedSelectedTable.toUpperCase() : undefined,
            ticketKind: 'HOLD'
          }
        )
        if (tickets.length > 0) {
          void dispatchAllKitchenTickets(tickets)
        }
      }

      setCart([])
      setActiveHoldId(null)
      setOrderNote('')
      setSelectedTable('')
      setSelectedCustomer(null)
      setGlobalDiscountValue('')
      setAuthorizations(new Map())
      setIsMobileCartOpen(false)
      showToast('Pesanan disimpan ke Draft Hold', 'ok')
    } catch (err: any) {
      showToast(err?.message || 'Gagal menahan transaksi.', 'err')
    }
  }

  // Resume Hold — delegated to shared normalizeHeldOrderCart (legacy & QuickBoard compatible)
  const handleResumeHold = (held: any) => {
    setCart(normalizeHeldOrderCart<CartLine>(held?.cart_json))
    setActiveHoldId(held?.id || null)

    const rawNote = String(held?.note || '')
    const tableMatch = rawNote.match(/^Meja:\s*([^|]+)(?:\|\s*(.*))?$/i)
    if (tableMatch) {
      setSelectedTable(tableMatch[1].trim())
      setOrderNote((tableMatch[2] || '').trim())
    } else {
      setSelectedTable('')
      setOrderNote(rawNote)
    }

    setSelectedCustomer(
      held?.customer_id ? { id: held.customer_id, name: held.customer_name || 'Pelanggan' } : null
    )
    setIsHoldModalOpen(false)
    showToast('Draft Hold dimuat ke keranjang', 'ok')
  }

  const handleDeleteHold = async (holdId: string) => {
    await deleteHoldOrderRequest({ businessId, holdId })
    setHeldOrders((prev) => prev.filter((h) => h.id !== holdId))
    if (activeHoldId === holdId) setActiveHoldId(null)
  }

  // Price Guard evaluation helpers (Zero-Knowledge Cashier Principle: never expose HPP numbers)
  const isItemGuarded = (item: CartLine) => {
    if (!item?.product || String(item.product.id || '').startsWith('custom-')) return false
    if (priceGuardSettings.global_enabled) return true
    return Boolean(item.product.prevent_below_hpp)
  }

  const getItemCostPrice = (item: CartLine) =>
    resolveInheritedItemCost(item.product, item.selectedVariant, item.selectedModifiers)

  const isItemPriceViolation = (item: CartLine) => {
    if (!isItemGuarded(item)) return false
    const cost = getItemCostPrice(item)
    if (cost <= 0) return false
    const netPrice = Math.max(0, Number(item.finalPrice || 0) - Number(item.discount || 0))
    return netPrice < cost
  }

  // Open Payment with Strict Session Gating, Stock Guard & HPP Price Floor Guard
  const handleOpenPayment = () => {
    if (cart.length === 0) return
    if (!activeShift) {
      setIsShiftModalOpen(true)
      return
    }
    for (let i = 0; i < cart.length; i++) {
      const line = cart[i]
      if (!String(line.product?.id || '').startsWith('custom-')) {
        const fresh = productByIdMap.get(line.product?.id) || line.product
        const rem = getRemainingAllowedQty(cart as any, fresh, line.selectedVariant || null, i)
        if (rem !== null && Number(line.quantity || 0) > rem) {
          showToast(`Stok tidak cukup untuk ${fresh.name} (maks ${rem})`, 'err')
          return
        }
      }
      if (isItemPriceViolation(line)) {
        const hasAuth = authorizations.has(`item_${i}`) || Boolean(line.authorization)
        if (!hasAuth) {
          showToast(`Item "${line.product?.name || 'Menu'}" di bawah batas minimum & perlu otorisasi`, 'err')
          return
        }
      }
    }
    if (priceGuardSettings.require_global_discount_auth && globalDiscountAmount > 0) {
      if (!authorizations.has('global_discount')) {
        showToast('Diskon global memerlukan otorisasi persetujuan terlebih dahulu', 'err')
        return
      }
    }
    warmUpBluetoothPrinter()
    setIsPaymentModalOpen(true)
  }

  // Global Keyboard-First Enter-to-Pay & Hands-Free HID Barcode Scanner Listener (Bab 33 parity)
  const isAnyModalOpen =
    Boolean(variantModalProduct) ||
    editCartIndex !== null ||
    isGlobalDiscountOpen ||
    isOrderNoteOpen ||
    isHoldModalOpen ||
    isShiftModalOpen ||
    isPaymentModalOpen ||
    isBluetoothModalOpen ||
    isKitchenPreviewOpen ||
    isPreviewReceiptOpen ||
    isSuccessOpen ||
    isCustomerPickerOpen ||
    isAddCustomerOpen ||
    isMobileCartOpen ||
    authModalState.isOpen ||
    Boolean(hasExternalModalOpen)

  const isAnyModalOpenRef = useRef(isAnyModalOpen)
  isAnyModalOpenRef.current = isAnyModalOpen
  const activeModeTabRef = useRef(activeModeTab)
  activeModeTabRef.current = activeModeTab
  const barcodeSubmitRef = useRef(handleBarcodeSubmit)
  barcodeSubmitRef.current = handleBarcodeSubmit
  const openPaymentRef = useRef(handleOpenPayment)
  openPaymentRef.current = handleOpenPayment
  const cartLengthRef = useRef(cart.length)
  cartLengthRef.current = cart.length
  const keypadAmountRef = useRef(keypadAmount)
  keypadAmountRef.current = keypadAmount

  useEffect(() => {
    let buffer = ''
    let lastKeyTime = 0

    const onKeyDown = (e: KeyboardEvent) => {
      if (isAnyModalOpenRef.current) {
        buffer = ''
        return
      }
      if (e.ctrlKey || e.metaKey || e.altKey) return

      const activeEl = document.activeElement as HTMLElement | null
      const tag = activeEl?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || activeEl?.isContentEditable) {
        buffer = ''
        return
      }

      const now = performance.now()
      const isEnter = e.key === 'Enter' || e.code === 'NumpadEnter'
      const scannerEnabledTab =
        activeModeTabRef.current === 'favorites' || activeModeTabRef.current === 'catalog'

      if (isEnter) {
        const isScannerBurst = scannerEnabledTab && buffer.length >= 3 && now - lastKeyTime < 120
        if (isScannerBurst) {
          e.preventDefault()
          const scanned = buffer
          buffer = ''
          lastKeyTime = 0
          barcodeSubmitRef.current(scanned)
          return
        }

        buffer = ''
        lastKeyTime = 0

        const canTriggerPaymentByTab =
          scannerEnabledTab ||
          (activeModeTabRef.current === 'keypad' && Number(keypadAmountRef.current || 0) <= 0)

        if (
          canTriggerPaymentByTab &&
          !e.repeat &&
          !e.shiftKey &&
          cartLengthRef.current > 0 &&
          now - lastBarcodeSubmitAtRef.current >= 350 &&
          !document.querySelector('[role="dialog"], .su-modal-dialog')
        ) {
          e.preventDefault()
          if (activeEl && activeEl !== document.body) {
            activeEl.blur()
          }
          openPaymentRef.current()
        }
        return
      }

      if (!scannerEnabledTab) {
        buffer = ''
        return
      }

      if (e.key.length === 1) {
        if (now - lastKeyTime > 65) {
          buffer = e.key
        } else {
          buffer += e.key
        }
        lastKeyTime = now
      }
    }

    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  // Confirm Payment — 100% parity with legacy POST /api/pos/order & IndexedDB Durable Outbox
  const handleConfirmPayment = async (paymentInfo: PaymentResult) => {
    if (!businessId || !activeShift) return
    const checkoutCreatedAt = new Date().toISOString()
    const attemptId = createCheckoutAttemptId()
    const localSeq = allocateLocalPosOrderNumber(businessId, activeBusiness?.timezone, cashierName)
    const completedHoldId = activeHoldId

    const itemsPayload = buildOrderItemsPayload(cart)

    const effectiveCustomerId = selectedCustomer?.id || 'guest'
    const effectiveOrderNote = combinedOrderNote || undefined
    const hasPriorAllocations = Boolean(
      paymentInfo.priorOrderAllocations && paymentInfo.priorOrderAllocations.length > 0
    )
    const newOrderAmountPaid =
      paymentInfo.newOrderAmountPaid !== undefined ? paymentInfo.newOrderAmountPaid : paymentInfo.amountPaid
    const newOrderPayments =
      paymentInfo.newOrderPayments !== undefined ? paymentInfo.newOrderPayments : paymentInfo.payments

    const receiptObj = buildReceiptDataFromOrder(
      {
        order_number: localSeq.orderNumber,
        created_at: checkoutCreatedAt,
        customer_name: selectedCustomer?.name || 'Walk-in Customer',
        items_json: itemsPayload,
        subtotal,
        discount_amount: totalDiscount,
        grand_total: grandTotal,
        payment_method: paymentInfo.method,
        payments: newOrderPayments,
        amount_paid: newOrderAmountPaid,
        cash_received: paymentInfo.cashReceived,
        change_amount: paymentInfo.changeAmount,
        order_note: effectiveOrderNote,
        queue_number: localSeq.queueNumber
      },
      {
        businessName: activeBusiness?.name,
        cashierName,
        timezone: activeBusiness?.timezone,
        cashReceived: paymentInfo.cashReceived,
        changeAmount: paymentInfo.changeAmount
      }
    )

    // Optimistic local stock mutation (exact signature: { productId, variantId, quantity })
    if (typeof updateLocalStock === 'function') {
      updateLocalStock(
        itemsPayload.map((it) => ({
          productId: it.id,
          variantId: it.variantId,
          quantity: it.quantity
        }))
      )
    }

    // Immediate 0ms stage switch (isSyncingOrderNumber=false so offline/local print is never blocked)
    setIsPaymentModalOpen(false)
    setIsMobileCartOpen(false)
    setReceiptData(receiptObj)
    setLastAttemptId(attemptId)
    setLastCreatedOrderId(null)
    setIsSyncingOrderNumber(false)
    setIsSuccessOpen(true)

    const authValues = Array.from(authorizations.values())

    // Reset cart immediately for next order
    setCart([])
    setActiveHoldId(null)
    setOrderNote('')
    setSelectedTable('')
    setSelectedCustomer(null)
    setGlobalDiscountValue('')
    setAuthorizations(new Map())

    if (completedHoldId) {
      void deleteHoldOrderRequest({ businessId, holdId: completedHoldId })
        .then(() => setHeldOrders((prev) => prev.filter((h) => h.id !== completedHoldId)))
        .catch(() => {})
    }

    void submitPosCheckout({
      businessId,
      timezone: activeBusiness?.timezone,
      cashierName,
      attemptId,
      orderNumber: localSeq.orderNumber,
      queueNumber: localSeq.queueNumber,
      deviceTag: localSeq.deviceTag,
      createdAt: checkoutCreatedAt,
      payload: {
        customer_id: effectiveCustomerId,
        items: itemsPayload,
        payment_method: paymentInfo.method,
        payments: newOrderPayments,
        amount_paid: newOrderAmountPaid,
        prior_order_allocations: hasPriorAllocations ? paymentInfo.priorOrderAllocations : undefined,
        total_customer_remaining_debt: paymentInfo.totalCustomerRemainingDebt,
        subtotal,
        discount_amount: totalDiscount,
        global_discount_amount: globalDiscountAmount,
        grand_total: grandTotal,
        cash_received: paymentInfo.cashReceived,
        change_amount: paymentInfo.changeAmount,
        shift_id: activeShift.id,
        register_id: activeShift.register_id || null,
        order_note: effectiveOrderNote,
        authorizations: authValues
      },
      onSynced: (syncRes) => {
        if (syncRes.orderId) setLastCreatedOrderId(syncRes.orderId)
        if (syncRes.orderNumber && syncRes.orderNumber !== localSeq.orderNumber) {
          setReceiptData((prev) => (prev ? { ...prev, orderNumber: syncRes.orderNumber } : null))
        }
      }
    })
  }

  const handleOpenShift = async (
    initialCash: number,
    note: string,
    sourceAccountCode: string,
    registerId?: string | null
  ) => {
    const res = await fetch('/api/pos/shifts', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(businessId ? { 'x-business-id': businessId } : {})
      },
      body: JSON.stringify({
        action: 'open',
        business_id: businessId || undefined,
        initial_cash: initialCash,
        note,
        source_account_code: sourceAccountCode,
        register_id: registerId || null
      })
    })
    const data = await res.json().catch(() => null)
    if (!res.ok) throw new Error(data?.error || 'Gagal membuka shift')
    setActiveShift(data.shift)
  }

  const handleCloseShift = async (
    shiftId: string,
    actualCash: number,
    note: string,
    targetAccountCode: string
  ) => {
    const res = await fetch('/api/pos/shifts', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(businessId ? { 'x-business-id': businessId } : {})
      },
      body: JSON.stringify({
        action: 'close',
        business_id: businessId || undefined,
        shift_id: shiftId,
        actual_cash: actualCash,
        note,
        target_account_code: targetAccountCode
      })
    })
    const data = await res.json().catch(() => null)
    if (!res.ok) throw new Error(data?.error || 'Gagal menutup shift')
    setActiveShift(null)
  }

  const handleKeypadDigit = (val: string) => {
    if (val === 'C') return setKeypadAmount('0')
    if (val === 'BS') return setKeypadAmount((prev) => (prev.length <= 1 ? '0' : prev.slice(0, -1)))
    if (val === '000') return setKeypadAmount((prev) => (prev === '0' ? '0' : prev + '000'))
    setKeypadAmount((prev) => (prev === '0' ? val : prev + val))
  }

  const renderCartPanel = () => (
    <div className="flex flex-col h-full bg-white min-w-0">
      <div className="px-4 py-3 border-b border-slate-100 flex items-center justify-between gap-2 shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <span className="text-sm font-bold text-slate-900 tracking-tight whitespace-nowrap">
            Pesanan
          </span>
          {totalItemCount > 0 && (
            <span className="min-w-[20px] h-5 px-1.5 rounded-full bg-slate-900 text-white text-[11px] font-bold tabular-nums flex items-center justify-center shrink-0">
              {totalItemCount}
            </span>
          )}
        </div>
        {cart.length > 0 && (
          <button
            type="button"
            onClick={() => {
              setCart([])
              setActiveHoldId(null)
              setGlobalDiscountValue('')
              setAuthorizations(new Map())
              setOrderNote('')
            }}
            className="text-xs text-rose-600 hover:text-rose-700 font-semibold px-2 py-1 rounded-md hover:bg-rose-50 cursor-pointer shrink-0"
          >
            Kosongkan
          </button>
        )}
      </div>

      <div className="px-4 py-2 border-b border-slate-100 shrink-0">
        <button
          type="button"
          onClick={() => setIsCustomerPickerOpen(true)}
          className="w-full px-3 py-2 rounded-lg bg-slate-50 hover:bg-slate-100 border border-slate-200/80 text-slate-800 text-xs font-semibold flex items-center justify-between gap-2 cursor-pointer transition"
          title="Pilih Pelanggan"
        >
          <span className="truncate">{selectedCustomer ? selectedCustomer.name : 'Pelanggan Umum'}</span>
          <svg className="w-3.5 h-3.5 text-slate-400 shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.2}>
            <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
          </svg>
        </button>
      </div>

      {/* F&B Sales Type Switcher (Dine In | Take Away | Umum) */}
      <div className="px-2.5 py-1.5 border-b border-slate-100 bg-white shrink-0">
        <div className="grid grid-cols-3 gap-1 w-full bg-slate-100 p-0.5 rounded-lg border border-slate-200">
          {([
            { id: 'dine_in', label: 'Dine In' },
            { id: 'take_away', label: 'Take Away' },
            { id: 'basic', label: 'Umum' }
          ] as { id: PosSalesType; label: string }[]).map((opt) => (
            <button
              key={opt.id}
              type="button"
              onClick={() => handleSalesTypeChange(opt.id)}
              className={`py-1.5 px-2 rounded-md text-[11px] font-bold transition cursor-pointer ${
                salesType === opt.id ? 'bg-slate-900 text-white' : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      {/* Table Picker (F&B) */}
      {kitchenConfig.enabled && (
        <div className="px-3 py-1.5 border-b border-slate-100 bg-slate-50 flex items-center justify-between gap-2 shrink-0">
          <span className="text-[11px] font-bold text-slate-600 shrink-0">Meja</span>
          <select
            value={selectedTable}
            onChange={(e) => setSelectedTable(e.target.value)}
            className="flex-1 min-w-0 px-2 py-1 rounded-md border border-slate-300 bg-white text-xs font-bold text-slate-900 outline-none"
          >
            <option value="">Tanpa Meja / Counter</option>
            {tableOptions.map((tbl) => (
              <option key={tbl} value={tbl}>
                {tbl}
              </option>
            ))}
          </select>
        </div>
      )}

      {activeHoldId && (
        <div className="px-3 py-1.5 bg-amber-50 border-b border-amber-200 flex items-center justify-between text-xs text-amber-900 shrink-0">
          <span className="font-bold text-[11px]">Mengedit Draft Hold</span>
          <button
            type="button"
            onClick={() => setActiveHoldId(null)}
            className="text-[10px] font-bold underline cursor-pointer"
          >
            Lepas
          </button>
        </div>
      )}

      <div className="flex-1 overflow-y-auto divide-y divide-slate-100 min-h-0">
        {cart.length === 0 ? (
          <div className="h-full flex flex-col items-center justify-center text-center px-6 text-slate-400">
            <p className="text-xs font-bold text-slate-600">Keranjang Masih Kosong</p>
            <p className="text-[11px] mt-1">Ketuk tile favorit, pilih dari Semua Menu, atau input nominal di Keypad.</p>
          </div>
        ) : (
          cart.map((line, idx) => {
            const lineTotal = Math.max(0, line.finalPrice * line.quantity - (line.discount || 0))
            return (
              <div key={`${line.product?.id}-${line.selectedVariant?.id || 'base'}-${idx}`} className="px-3 py-2.5">
                <div className="flex items-start justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => setEditCartIndex(idx)}
                    className="flex-1 min-w-0 text-left cursor-pointer"
                  >
                    <div className="text-xs font-bold text-slate-900 line-clamp-2 break-words">
                      {line.product?.name}
                      {line.selectedVariant?.name ? ` - ${line.selectedVariant.name}` : ''}
                    </div>
                    {Array.isArray(line.selectedModifiers) && line.selectedModifiers.length > 0 && (
                      <div className="text-[10px] text-slate-500 mt-0.5 break-words">
                        {line.selectedModifiers.map((m) => m.name).join(', ')}
                      </div>
                    )}
                    <div className="text-[11px] text-slate-500 mt-0.5 tabular-nums">
                      Rp {Number(line.finalPrice || 0).toLocaleString('id-ID')}
                      {line.discount > 0 && (
                        <span className="ml-1.5 text-rose-600 font-semibold">
                          (-Rp {line.discount.toLocaleString('id-ID')})
                        </span>
                      )}
                    </div>
                  </button>
                  <div className="text-xs font-black text-slate-950 tabular-nums shrink-0">
                    Rp {lineTotal.toLocaleString('id-ID')}
                  </div>
                </div>
                {line.note && (
                  <div className="mt-1 px-2 py-1 rounded bg-amber-50 border border-amber-200 text-[10px] text-amber-900 break-words whitespace-normal">
                    {line.note}
                  </div>
                )}
                <div className="mt-2 flex items-center justify-between">
                  <div className="inline-flex items-center border border-slate-300 rounded-md bg-white overflow-hidden">
                    <button
                      type="button"
                      onClick={() => handleUpdateQty(idx, -1)}
                      className="w-7 h-7 flex items-center justify-center text-sm font-bold text-slate-700 hover:bg-slate-100 cursor-pointer"
                    >
                      −
                    </button>
                    <span className="w-8 text-center text-xs font-black tabular-nums text-slate-900">
                      {line.quantity}
                    </span>
                    <button
                      type="button"
                      onClick={() => handleUpdateQty(idx, 1)}
                      className="w-7 h-7 flex items-center justify-center text-sm font-bold text-slate-700 hover:bg-slate-100 cursor-pointer"
                    >
                      +
                    </button>
                  </div>
                  <button
                    type="button"
                    onClick={() => setEditCartIndex(idx)}
                    className="text-[11px] font-bold text-blue-700 hover:underline cursor-pointer"
                  >
                    Edit
                  </button>
                </div>
              </div>
            )
          })
        )}
      </div>

      <div className="p-3 border-t border-slate-200 bg-white space-y-2 shrink-0">
        <div className="flex items-center justify-between text-xs text-slate-600">
          <span>Sub-Total ({totalItemCount} item)</span>
          <span className="font-bold text-slate-900 tabular-nums">
            Rp {netSubtotal.toLocaleString('id-ID')}
          </span>
        </div>

        <div className="flex items-center justify-between gap-2 text-xs">
          <button
            type="button"
            onClick={() => setIsGlobalDiscountOpen(true)}
            className="text-[11px] font-bold text-emerald-700 hover:underline cursor-pointer"
          >
            {globalDiscountAmount > 0 ? 'Ubah Diskon Global' : '+ Diskon Global'}
          </button>
          {globalDiscountAmount > 0 && (
            <span className="text-xs font-bold text-rose-600 tabular-nums">
              -Rp {globalDiscountAmount.toLocaleString('id-ID')}
            </span>
          )}
        </div>

        <div className="flex items-center justify-between gap-2 text-xs">
          <button
            type="button"
            onClick={() => setIsOrderNoteOpen(true)}
            className="text-[11px] font-bold text-slate-600 hover:text-slate-900 hover:underline cursor-pointer truncate max-w-[200px]"
          >
            {orderNote.trim() ? `Catatan: ${orderNote.trim()}` : '+ Catatan Pesanan'}
          </button>
          <button
            type="button"
            onClick={handlePrintKitchenFromCart}
            disabled={cart.length === 0}
            className="px-2.5 py-1 rounded-md bg-orange-600 hover:bg-orange-700 disabled:opacity-40 text-white text-[11px] font-bold cursor-pointer shrink-0"
          >
            Cetak Dapur
          </button>
        </div>

        <div className="flex items-stretch gap-2 pt-1">
          <button
            type="button"
            onClick={handleHoldOrder}
            disabled={cart.length === 0}
            className={`px-3 py-3 rounded-lg text-xs font-bold border transition cursor-pointer shrink-0 disabled:opacity-40 ${
              activeHoldId
                ? 'bg-amber-500 hover:bg-amber-600 text-slate-950 border-amber-600'
                : 'bg-slate-100 hover:bg-slate-200 text-slate-800 border-slate-300'
            }`}
          >
            {activeHoldId ? 'Update' : 'Hold'}
          </button>
          <button
            type="button"
            onClick={handleOpenPayment}
            disabled={cart.length === 0}
            className={`flex-1 min-w-0 px-3 py-3 rounded-lg text-white font-bold text-sm flex items-center justify-between gap-2 transition cursor-pointer disabled:opacity-50 ${
              !activeShift ? 'bg-amber-600 hover:bg-amber-700' : 'bg-blue-600 hover:bg-blue-700 active:bg-blue-800'
            }`}
          >
            <span className="truncate">{!activeShift ? 'Buka Shift' : 'Bayar'}</span>
            <span className="font-black bg-black/20 px-2 py-0.5 rounded text-xs tabular-nums shrink-0 whitespace-nowrap">
              Rp {grandTotal.toLocaleString('id-ID')}
            </span>
          </button>
        </div>
      </div>
    </div>
  )

  return (
    <div
      className="fixed inset-0 z-30 flex flex-col bg-slate-100 overflow-hidden"
      style={{
        overscrollBehavior: 'none',
        touchAction: 'pan-y',
        paddingLeft: 'env(safe-area-inset-left, 0px)',
        paddingRight: 'env(safe-area-inset-right, 0px)'
      }}
    >
      {/* Top Navbar (Solid Opaque Slate-900) */}
      <header className="h-14 px-3 sm:px-4 bg-slate-900 text-white flex items-center justify-between gap-2 shrink-0 border-b border-slate-800">
        <div className="flex items-center gap-2 min-w-0">
          <button
            type="button"
            onClick={() => onBackToHub({ activeShift, cashierName, accounts, posRegisters })}
            className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-bold cursor-pointer shrink-0"
          >
            ← Hub
          </button>
          <div className="min-w-0 flex items-center gap-2">
            <h1 className="text-sm font-black tracking-tight truncate">F&amp;B QuickBoard</h1>
            <span className="px-1.5 py-0.5 rounded bg-amber-400 text-slate-950 text-[10px] font-black shrink-0">
              BETA
            </span>
          </div>
        </div>

        <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
          <button
            type="button"
            onClick={() => setIsShiftModalOpen(true)}
            className={`px-2.5 py-1.5 rounded-lg text-xs font-bold border cursor-pointer shrink-0 ${
              activeShift
                ? 'bg-emerald-950 text-emerald-300 border-emerald-700'
                : 'bg-amber-950 text-amber-300 border-amber-700'
            }`}
          >
            {activeShift ? 'Shift Aktif' : 'Buka Shift'}
          </button>
          <button
            type="button"
            onClick={() => setIsHoldModalOpen(true)}
            className={`px-2.5 py-1.5 rounded-lg text-xs font-bold border cursor-pointer shrink-0 ${
              heldOrders.length > 0
                ? 'bg-amber-400 hover:bg-amber-300 text-slate-950 border-amber-500'
                : 'bg-slate-800 hover:bg-slate-700 text-slate-200 border-slate-700'
            }`}
          >
            Draft ({heldOrders.length})
          </button>
          <button
            type="button"
            onClick={onOpenOrderHistory}
            className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-bold cursor-pointer shrink-0"
          >
            Nota
            {outboxCounts.failed > 0 && (
              <span className="ml-1 px-1.5 py-0.5 rounded bg-rose-600 text-white text-[10px] font-black">
                {outboxCounts.failed}
              </span>
            )}
          </button>
        </div>
      </header>

      {/* Main Split Body */}
      <div className="flex-1 flex overflow-hidden min-h-0 min-w-0 relative">
        <div className="flex-1 min-w-0 flex flex-col overflow-hidden bg-slate-50">
          {/* Unified Single Navigation Bar: Clean Underline Tabs  +  Inline Search  +  Icon Actions */}
          <div className="px-3 sm:px-4 bg-white border-b border-slate-200 flex items-center justify-between gap-2 sm:gap-3 shrink-0 h-12">
            <div className="flex items-stretch gap-3.5 sm:gap-5 h-full min-w-0 shrink-0">
              <button
                type="button"
                onClick={() => {
                  setActiveModeTab('favorites')
                }}
                className={`relative h-full px-0.5 text-[13px] whitespace-nowrap transition cursor-pointer shrink-0 flex items-center border-b-2 ${
                  activeModeTab === 'favorites'
                    ? 'border-slate-950 text-slate-950 font-bold'
                    : 'border-transparent text-slate-500 hover:text-slate-900 font-medium'
                }`}
              >
                Menu Grup
              </button>
              <button
                type="button"
                onClick={() => {
                  setIsBoardEditMode(false)
                  setActiveModeTab('catalog')
                }}
                className={`relative h-full px-0.5 text-[13px] whitespace-nowrap transition cursor-pointer shrink-0 flex items-center border-b-2 ${
                  activeModeTab === 'catalog'
                    ? 'border-slate-950 text-slate-950 font-bold'
                    : 'border-transparent text-slate-500 hover:text-slate-900 font-medium'
                }`}
              >
                Semua Menu
              </button>
              <button
                type="button"
                onClick={() => {
                  setIsBoardEditMode(false)
                  setActiveModeTab('keypad')
                }}
                className={`relative h-full px-0.5 text-[13px] whitespace-nowrap transition cursor-pointer shrink-0 flex items-center border-b-2 ${
                  activeModeTab === 'keypad'
                    ? 'border-slate-950 text-slate-950 font-bold'
                    : 'border-transparent text-slate-500 hover:text-slate-900 font-medium'
                }`}
              >
                Keypad
              </button>
            </div>

            {/* Inline Always-Visible Search / Scan SKU Bar (sm+) */}
            <div className="hidden sm:flex items-center relative flex-1 min-w-[140px] max-w-sm mx-1">
              <svg
                className="w-4 h-4 text-slate-400 absolute left-3 pointer-events-none"
                fill="none"
                viewBox="0 0 24 24"
                stroke="currentColor"
                strokeWidth={2}
              >
                <path strokeLinecap="round" strokeLinejoin="round" d="M21 21l-4.35-4.35m1.85-5.15a7 7 0 11-14 0 7 7 0 0114 0z" />
              </svg>
              <input
                ref={searchInputRef}
                type="text"
                value={searchQuery}
                onChange={(e) => {
                  const val = e.target.value
                  setSearchQuery(val)
                  setVisibleCatalogCount(VISIBLE_CATALOG_BATCH)
                  if (val.trim().length > 0) {
                    setIsBoardEditMode(false)
                    if (activeModeTab !== 'catalog') setActiveModeTab('catalog')
                  } else if (activeModeTab === 'catalog' && !selectedCategoryId) {
                    setActiveModeTab('favorites')
                  }
                }}
                onKeyDown={(e) => {
                  const isEnter = e.key === 'Enter' || e.code === 'NumpadEnter'
                  if (!isEnter) return
                  e.preventDefault()
                  if (searchQuery.trim().length > 0) {
                    handleBarcodeSubmit(searchQuery)
                  } else if (
                    !e.repeat &&
                    !e.ctrlKey &&
                    !e.metaKey &&
                    !e.altKey &&
                    !e.shiftKey &&
                    cart.length > 0 &&
                    !isAnyModalOpen &&
                    performance.now() - lastBarcodeSubmitAtRef.current >= 350 &&
                    !document.querySelector('[role="dialog"], .su-modal-dialog')
                  ) {
                    searchInputRef.current?.blur()
                    handleOpenPayment()
                  }
                }}
                placeholder="Cari menu / scan SKU..."
                className="w-full pl-9 pr-8 py-1.5 rounded-full border border-slate-200 bg-slate-100/80 focus:bg-white text-xs font-medium text-slate-900 outline-none focus:border-slate-400 transition"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => {
                    setSearchQuery('')
                    setVisibleCatalogCount(VISIBLE_CATALOG_BATCH)
                    if (!selectedCategoryId) setActiveModeTab('favorites')
                    searchInputRef.current?.focus()
                  }}
                  className="w-6 h-6 rounded-full flex items-center justify-center text-slate-400 hover:text-slate-700 absolute right-1.5 cursor-pointer"
                  title="Hapus pencarian"
                  aria-label="Hapus pencarian"
                >
                  <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                    <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                  </svg>
                </button>
              )}
            </div>

            {/* Right SVG Icon Actions (32x32px) */}
            <div className="flex items-center gap-1.5 shrink-0">
              {savingBoard && (
                <span className="text-[11px] font-medium text-slate-400 hidden xl:inline mr-1">Menyimpan...</span>
              )}

              {/* Mobile Search Icon (< sm) */}
              <button
                type="button"
                onClick={() => {
                  setIsBoardEditMode(false)
                  setActiveModeTab('catalog')
                }}
                className="sm:hidden w-8 h-8 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-slate-600 flex items-center justify-center cursor-pointer"
                title="Cari menu / scan SKU"
                aria-label="Cari menu / scan SKU"
              >
                <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                  <path strokeLinecap="round" strokeLinejoin="round" d="M21 21l-4.35-4.35m1.85-5.15a7 7 0 11-14 0 7 7 0 0114 0z" />
                </svg>
              </button>

              {activeModeTab === 'favorites' && (
                <button
                  type="button"
                  onClick={() => setIsBoardEditMode((v) => !v)}
                  className={`w-8 h-8 rounded-lg border flex items-center justify-center transition cursor-pointer ${
                    isBoardEditMode
                      ? 'bg-emerald-600 text-white border-emerald-700 hover:bg-emerald-700'
                      : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50 hover:text-slate-900'
                  }`}
                  title={isBoardEditMode ? 'Selesai Edit' : 'Edit Grid'}
                  aria-label={isBoardEditMode ? 'Selesai Edit' : 'Edit Grid'}
                >
                  {isBoardEditMode ? (
                    <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                    </svg>
                  ) : (
                    <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                      <path strokeLinecap="round" strokeLinejoin="round" d="M16.862 4.487l1.687-1.688a1.875 1.875 0 112.652 2.652L6.832 19.82a4.5 4.5 0 01-1.897 1.13l-2.685.8.8-2.685a4.5 4.5 0 011.13-1.897L16.863 4.487z" />
                    </svg>
                  )}
                </button>
              )}

              <button
                type="button"
                onClick={() => refreshCatalog()}
                disabled={catalogSyncing}
                className="w-8 h-8 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-slate-600 hover:text-slate-900 flex items-center justify-center cursor-pointer disabled:opacity-50"
                title="Sinkron Katalog"
                aria-label="Sinkron Katalog"
              >
                <svg
                  className={`w-4 h-4 ${catalogSyncing ? 'animate-spin' : ''}`}
                  fill="none"
                  viewBox="0 0 24 24"
                  stroke="currentColor"
                  strokeWidth={2}
                >
                  <path strokeLinecap="round" strokeLinejoin="round" d="M4 4v5h5M20 20v-5h-5M5.64 17.36A9 9 0 0019.77 9M18.36 6.64A9 9 0 004.23 15" />
                </svg>
              </button>
            </div>
          </div>

          <div className="flex-1 min-h-0 overflow-hidden flex flex-col">
            {activeModeTab === 'favorites' && (
              <QuickBoardGrid
                config={boardConfig}
                onUpdateConfig={handleUpdateBoardConfig}
                products={products}
                categories={categories}
                salesType={salesType}
                saving={savingBoard}
                saveError={boardSaveError}
                isEditMode={isBoardEditMode}
                onToggleEditMode={(next) =>
                  setIsBoardEditMode((prev) => (next !== undefined ? next : !prev))
                }
                hidePagesBar
                cartQtyByProductId={cartQtyByProductId}
                onTapProduct={handleProductTap}
                onTapCategory={(catId) => {
                  setIsBoardEditMode(false)
                  setSelectedCategoryId(catId)
                  setSearchQuery('')
                  setVisibleCatalogCount(VISIBLE_CATALOG_BATCH)
                  setActiveModeTab('catalog')
                }}
                onTapCustomItem={handleAddCustomItem}
              />
            )}

            {activeModeTab === 'catalog' && (
              <div className="flex-1 flex flex-col min-h-0">
                <div className="px-4 py-2 bg-white border-b border-slate-100 space-y-2 shrink-0">
                  {/* Mobile-only Search Input (< sm) */}
                  <div className="flex sm:hidden items-center gap-2">
                    <input
                      type="text"
                      value={searchQuery}
                      onChange={(e) => {
                        setSearchQuery(e.target.value)
                        setVisibleCatalogCount(VISIBLE_CATALOG_BATCH)
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' && searchQuery.trim().length > 0) {
                          e.preventDefault()
                          handleBarcodeSubmit(searchQuery)
                        }
                      }}
                      placeholder="Cari menu / scan SKU..."
                      className="flex-1 px-3 py-2 rounded-full border border-slate-200 bg-slate-100/80 focus:bg-white text-base font-medium outline-none focus:border-slate-400"
                    />
                    {searchQuery && (
                      <button
                        type="button"
                        onClick={() => setSearchQuery('')}
                        className="w-9 h-9 rounded-full bg-slate-200 text-slate-700 flex items-center justify-center cursor-pointer"
                        aria-label="Hapus pencarian"
                      >
                        <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                          <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
                        </svg>
                      </button>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5 overflow-x-auto pb-0.5 [scrollbar-width:none] [-ms-overflow-style:none] [&::-webkit-scrollbar]:hidden">
                    <button
                      type="button"
                      onClick={() => setSelectedCategoryId(null)}
                      className={`px-3 py-1 rounded-full text-xs font-semibold whitespace-nowrap cursor-pointer border transition ${
                        selectedCategoryId === null
                          ? 'bg-slate-900 text-white border-slate-900'
                          : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-100 hover:text-slate-900'
                      }`}
                    >
                      Semua <span className="opacity-60 tabular-nums ml-0.5">{(products || []).length}</span>
                    </button>
                    {(categories || []).map((c) => (
                      <button
                        key={c.id}
                        type="button"
                        onClick={() => setSelectedCategoryId(c.id)}
                        className={`px-3 py-1 rounded-full text-xs font-semibold whitespace-nowrap cursor-pointer border transition ${
                          selectedCategoryId === c.id
                            ? 'bg-slate-900 text-white border-slate-900'
                            : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-100 hover:text-slate-900'
                        }`}
                      >
                        {c.name}
                      </button>
                    ))}
                  </div>
                </div>

                <div
                  className="flex-1 overflow-y-auto p-4 pb-24 md:pb-4 bg-slate-50"
                  onScroll={(e) => {
                    const el = e.currentTarget
                    if (el.scrollHeight - el.scrollTop - el.clientHeight < 240) {
                      setVisibleCatalogCount((prev) =>
                        prev < filteredCatalog.length ? prev + VISIBLE_CATALOG_BATCH : prev
                      )
                    }
                  }}
                >
                  {catalogLoading && (products || []).length === 0 ? (
                    <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-3">
                      {Array.from({ length: 10 }).map((_, i) => (
                        <div key={i} className="h-24 rounded-xl bg-slate-200/70 animate-pulse" />
                      ))}
                    </div>
                  ) : visibleCatalog.length === 0 ? (
                    <div className="py-16 text-center text-xs text-slate-500">
                      Tidak ada produk ditemukan.
                    </div>
                  ) : (
                    <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-3 items-stretch">
                      {visibleCatalog.map((p) => {
                        const isOut = p.stock_type === 'unavailable' || (p.stock_type === 'tracked' && Number(p.stock_quantity || 0) <= 0)
                        const price = resolvePosItemPrice(p, salesType, Number(p.price || 0))
                        const catToken = getQuickBoardColorToken(
                          pickDeterministicQuickBoardColor(p.category_id || p.name)
                        )
                        const cartQty = cartQtyByProductId.get(p.id) || 0
                        return (
                          <button
                            key={p.id}
                            type="button"
                            disabled={isOut}
                            onClick={() => handleProductTap(p)}
                            className={`relative min-h-[96px] h-full rounded-xl border text-left flex flex-col justify-between overflow-hidden transition shadow-2xs ${
                              isOut
                                ? 'bg-white border-slate-200 text-slate-400 cursor-not-allowed'
                                : cartQty > 0
                                ? 'bg-white hover:bg-slate-50 border-slate-300 ring-1 ring-slate-900/20 text-slate-900 cursor-pointer active:scale-[0.98]'
                                : 'bg-white hover:bg-slate-50 border-slate-200 hover:border-slate-300 text-slate-900 cursor-pointer active:scale-[0.98]'
                            }`}
                          >
                            <div className={`h-1 w-full shrink-0 ${isOut ? 'bg-slate-200' : catToken.swatch}`} aria-hidden="true" />
                            <div className="flex-1 w-full p-3 flex flex-col justify-between gap-2">
                              <div className="flex items-start justify-between gap-2">
                                <div className="text-[12.5px] font-semibold leading-snug tracking-tight break-words whitespace-normal">
                                  {p.name}
                                </div>
                                {cartQty > 0 && !isOut && (
                                  <span className="min-w-[22px] h-[22px] px-1.5 rounded-full bg-slate-900 text-white text-[11px] font-bold tabular-nums flex items-center justify-center shrink-0">
                                    {cartQty}
                                  </span>
                                )}
                              </div>
                              <div className="flex items-center justify-between gap-1">
                                <span className={`text-[11px] font-medium tabular-nums ${isOut ? 'text-slate-400' : 'text-slate-600'}`}>
                                  Rp {price.toLocaleString('id-ID')}
                                </span>
                                {isOut && (
                                  <span className="text-[9px] font-bold tracking-wide px-1.5 py-0.5 rounded-md bg-slate-100 text-slate-500 shrink-0">
                                    HABIS
                                  </span>
                                )}
                              </div>
                            </div>
                          </button>
                        )
                      })}
                    </div>
                  )}
                </div>
              </div>
            )}

            {activeModeTab === 'keypad' && (
              <div className="flex-1 overflow-y-auto p-4 pb-24 md:pb-4 flex items-center justify-center">
                <div className="w-full max-w-sm bg-white border border-slate-300 rounded-xl p-4 space-y-3">
                  <div>
                    <label className="block text-[11px] font-bold text-slate-600 mb-1">
                      Nama Item Custom (opsional)
                    </label>
                    <input
                      type="text"
                      maxLength={48}
                      value={keypadLabel}
                      onChange={(e) => setKeypadLabel(e.target.value)}
                      placeholder="Contoh: Tambah Es / Biaya Bungkus"
                      className="w-full px-3 py-2 rounded-lg border border-slate-300 text-base sm:text-xs font-medium text-slate-900 outline-none focus:border-blue-600"
                    />
                  </div>
                  <div className="px-4 py-3 rounded-lg bg-slate-900 text-white text-right font-black text-2xl tabular-nums">
                    Rp {Number(keypadAmount || 0).toLocaleString('id-ID')}
                  </div>
                  <div className="grid grid-cols-3 gap-2">
                    {['1', '2', '3', '4', '5', '6', '7', '8', '9', 'C', '0', '000'].map((key) => (
                      <button
                        key={key}
                        type="button"
                        onClick={() => handleKeypadDigit(key)}
                        className="h-14 rounded-lg bg-slate-100 hover:bg-slate-200 border border-slate-300 text-lg font-black text-slate-900 cursor-pointer active:scale-[0.98]"
                      >
                        {key}
                      </button>
                    ))}
                  </div>
                  <div className="flex gap-2">
                    <button
                      type="button"
                      onClick={() => handleKeypadDigit('BS')}
                      className="px-4 h-12 rounded-lg bg-slate-200 hover:bg-slate-300 text-slate-800 text-xs font-bold cursor-pointer"
                    >
                      Hapus
                    </button>
                    <button
                      type="button"
                      disabled={Number(keypadAmount || 0) <= 0}
                      onClick={() => {
                        const val = Number(keypadAmount || 0)
                        if (val <= 0) return
                        handleAddCustomItem(keypadLabel.trim() || 'Item Custom', val)
                        setKeypadAmount('0')
                        setKeypadLabel('')
                      }}
                      className="flex-1 h-12 rounded-lg bg-blue-600 hover:bg-blue-700 disabled:opacity-40 text-white text-sm font-bold cursor-pointer"
                    >
                      + Tambah ke Keranjang
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>
        </div>

        <aside className="hidden md:flex md:w-[330px] lg:w-[360px] xl:w-[390px] 2xl:w-[420px] shrink-0 border-l border-slate-300 min-w-0 overflow-hidden flex-col">
          {renderCartPanel()}
        </aside>
      </div>

      {/* Mobile Floating Cart Bar */}
      <div className="md:hidden fixed bottom-0 left-0 right-0 z-30 p-2.5 bg-white border-t border-slate-300">
        <button
          type="button"
          onClick={() => setIsMobileCartOpen(true)}
          className="w-full py-3 px-4 rounded-lg bg-blue-600 text-white font-bold text-sm flex items-center justify-between cursor-pointer"
        >
          <span>Keranjang ({totalItemCount})</span>
          <span className="tabular-nums font-black">Rp {grandTotal.toLocaleString('id-ID')}</span>
        </button>
      </div>

      {/* Mobile Cart Drawer */}
      {isMobileCartOpen && (
        <div
          role="dialog"
          aria-modal="true"
          className="md:hidden fixed inset-0 z-40 bg-slate-950/60 flex flex-col justify-end"
          onClick={() => setIsMobileCartOpen(false)}
        >
          <div className="h-[88dvh] bg-white rounded-t-xl overflow-hidden flex flex-col" onClick={(e) => e.stopPropagation()}>
            <div className="px-4 py-2.5 bg-slate-900 text-white flex items-center justify-between shrink-0">
              <span className="text-sm font-bold">Keranjang Pesanan</span>
              <button
                type="button"
                onClick={() => setIsMobileCartOpen(false)}
                className="px-2.5 py-1 rounded bg-slate-800 text-xs font-bold cursor-pointer"
              >
                Tutup
              </button>
            </div>
            <div className="flex-1 min-h-0">{renderCartPanel()}</div>
          </div>
        </div>
      )}

      {toastMsg && (
        <div
          className={`fixed top-16 left-1/2 -translate-x-1/2 z-50 px-4 py-2 rounded-lg text-xs font-bold text-white border ${
            toastMsg.tone === 'err' ? 'bg-rose-700 border-rose-800' : 'bg-slate-900 border-slate-700'
          }`}
        >
          {toastMsg.text}
        </div>
      )}

      <POSBluetoothStatusBar
        onOpenQuickModal={() => setIsBluetoothModalOpen(true)}
        defaultBusinessName={activeBusiness?.name || 'ShapeUp Store'}
      />
      <POSBluetoothQuickReconnectModal
        isOpen={isBluetoothModalOpen}
        onClose={() => setIsBluetoothModalOpen(false)}
      />

      {isCustomerPickerOpen && (
        <div
          role="dialog"
          aria-modal="true"
          className="fixed inset-0 z-50 bg-slate-950/60 flex items-center justify-center p-4"
          onClick={() => setIsCustomerPickerOpen(false)}
        >
          <div
            className="w-full max-w-md bg-white rounded-xl border border-slate-200 overflow-hidden flex flex-col max-h-[80dvh]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="p-3 border-b border-slate-200 flex items-center justify-between gap-2">
              <h3 className="text-sm font-bold text-slate-900">Pilih Pelanggan</h3>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setIsCustomerPickerOpen(false)
                    setIsAddCustomerOpen(true)
                  }}
                  className="px-2.5 py-1 rounded-md bg-blue-600 text-white text-xs font-bold cursor-pointer"
                >
                  + Baru
                </button>
                <button
                  type="button"
                  onClick={() => setIsCustomerPickerOpen(false)}
                  className="px-2.5 py-1 rounded-md bg-slate-100 text-slate-700 text-xs font-bold cursor-pointer"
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
                placeholder="Cari nama atau nomor HP..."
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
                  {c.phone && <div className="text-[11px] text-slate-500">{c.phone}</div>}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      <VariantSelectorModal
        isOpen={Boolean(variantModalProduct)}
        onClose={() => setVariantModalProduct(null)}
        product={variantModalProduct}
        salesType={salesType}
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
        }}
      />

      <CartItemEditModal
        isOpen={editCartIndex !== null}
        onClose={() => setEditCartIndex(null)}
        item={editCartIndex !== null ? cart[editCartIndex] : null}
        salesType={salesType}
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
            ? (authorizations.get(`item_${editCartIndex}`) || cart[editCartIndex]?.authorization)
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
            targetDescription: `${currentItem.product.name} (Harga Diminta: Rp ${data.proposedPrice.toLocaleString('id-ID')})`,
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
                        authorization: authRecord
                      }
                    : line
                )
              )
              setAuthModalState((prev) => ({ ...prev, isOpen: false }))
              setEditCartIndex(null)
            }
          })
        }}
        onSave={(updates: any) => {
          if (editCartIndex === null) return
          setCart((prev) =>
            prev.map((line, i) =>
              i === editCartIndex
                ? {
                    ...line,
                    quantity: Number(updates.quantity ?? line.quantity),
                    finalPrice: Number(updates.finalPrice ?? line.finalPrice),
                    discount: Number(updates.discount ?? line.discount),
                    note: updates.note !== undefined ? updates.note : line.note
                  }
                : line
            )
          )
          setEditCartIndex(null)
        }}
        onRemove={() => {
          if (editCartIndex === null) return
          const removedIdx = editCartIndex
          setAuthorizations((prev) => {
            if (prev.size === 0) return prev
            const next = new Map<string, AuthorizationRecord>()
            prev.forEach((val, key) => {
              if (key.startsWith('item_')) {
                const idx = Number(key.slice(5))
                if (idx < removedIdx) next.set(key, val)
                else if (idx > removedIdx) next.set(`item_${idx - 1}`, val)
              } else {
                next.set(key, val)
              }
            })
            return next
          })
          setCart((prev) => prev.filter((_, i) => i !== removedIdx))
          setEditCartIndex(null)
        }}
      />

      <GlobalDiscountModal
        isOpen={isGlobalDiscountOpen}
        onClose={() => setIsGlobalDiscountOpen(false)}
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
            targetDescription: `Diskon Global Keranjang (Rp ${data.calculatedDiscount.toLocaleString('id-ID')})`,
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
        }}
      />

      <OrderNoteModal
        isOpen={isOrderNoteOpen}
        onClose={() => setIsOrderNoteOpen(false)}
        currentNote={orderNote}
        onSave={(n) => setOrderNote(n)}
      />

      <HoldModal
        isOpen={isHoldModalOpen}
        onClose={() => setIsHoldModalOpen(false)}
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
        onPrintKitchenTicket={(h) => {
          const items = Array.isArray(h?.cart_json) ? h.cart_json : []
          const rSettings = getStoredReceiptSettings(activeBusiness?.name)
          const kSettings = getStoredKitchenSettings(rSettings.paperSize)
          const tickets = buildKitchenTicketsFromItems(
            items,
            {
              orderNumber: `#HLD-${String(h?.id || '').slice(0, 6).toUpperCase()}`,
              customerName: h?.customer_name || 'Walk-in',
              orderNote: h?.note || undefined,
              createdAt: h?.created_at || new Date(),
              orderType: 'DINE-IN'
            },
            {
              businessName: activeBusiness?.name,
              settings: kSettings,
              fallbackPaperSize: rSettings.paperSize,
              cashierName,
              ticketKind: 'HOLD'
            }
          )
          if (tickets.length > 0) {
            setKitchenPreviewTickets(tickets)
            setIsKitchenPreviewOpen(true)
          }
        }}
      />

      <ShiftModal
        isOpen={isShiftModalOpen}
        onClose={() => setIsShiftModalOpen(false)}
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
        onClose={() => setIsPaymentModalOpen(false)}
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
        timezone={activeBusiness?.timezone}
        onConfirmPayment={handleConfirmPayment}
      />

      <PaymentSuccessView
        isOpen={isSuccessOpen}
        onClose={() => setIsSuccessOpen(false)}
        receipt={receiptData}
        orderId={lastCreatedOrderId}
        checkoutAttemptId={lastAttemptId}
        isSyncingOrderNumber={isSyncingOrderNumber}
        forceFnbMode
      />

      <KitchenTicketPreviewModal
        isOpen={isKitchenPreviewOpen}
        onClose={() => setIsKitchenPreviewOpen(false)}
        tickets={kitchenPreviewTickets}
      />

      <ReceiptPreviewModal
        isOpen={isPreviewReceiptOpen}
        onClose={() => setIsPreviewReceiptOpen(false)}
        receipt={previewReceipt}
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
    </div>
  )
}
