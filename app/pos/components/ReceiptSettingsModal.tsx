"use client"

import React, { useState, useEffect, useMemo, useCallback, useRef } from 'react'
import SettingsModal, { type SettingsModalTab } from '@/components/SettingsModal'
import {
  PaperSize,
  PaperWidthUnit,
  PaperAlignment,
  ConnectionType,
  generateReceiptHtml,
  resolvePaperDimensions,
  convertUnitToMm,
  convertMmToUnit,
  computeDefaultPrintableWidthMm,
  buildCustomPaperSizeToken,
  isAndroidApp,
  getAndroidPairedPrinters,
  type AndroidPairedPrinter
} from '@/lib/pos/printerAdapter'
import { useUserContext } from '@/components/UserContext'
import { supabase } from '@/lib/supabase'
import { fetchLoyaltySettings } from '@/plugins/loyalty/helpers/loyaltyApi'
import {
  type ReceiptSettings,
  getStoredReceiptSettings,
  saveStoredReceiptSettings,
  RECEIPT_SETTINGS_STORAGE_KEY
} from '@/lib/pos/receiptSettings'
import { buildSampleReceiptData } from '@/lib/pos/receiptDataBuilder'
import { loadImage, processLogoForThermal } from '@/lib/pos/imageDither'
import {
  type KitchenSettings,
  getStoredKitchenSettings,
  saveStoredKitchenSettings,
  KitchenStationId
} from '@/lib/pos/kitchenSettings'
import {
  resolvePosMode,
  PosModeResolution,
  getFnbTemplate,
  setFnbTemplate,
  PosFnbTemplate,
  getRetailTemplate,
  setRetailTemplate,
  PosRetailTemplate
} from '@/lib/pos/posMode'
import { ProductionStation, syncProductionStationCache } from '@/lib/pos/productionRoutingService'
import {
  type DevicePrinterEntry,
  loadDevicePrinters,
  saveDevicePrinters
} from '@/lib/pos/devicePrinterRegistry'
import PrinterListTab from './PrinterListTab'
import ProductionStationsTab from './ProductionStationsTab'

export { type ReceiptSettings, getStoredReceiptSettings }

interface CategoryItem {
  id: string
  name: string
  production_station_id?: string | null
}

type Props = {
  isOpen: boolean
  onClose: () => void
  defaultBusinessName?: string
  businessId?: string
  categories?: CategoryItem[]
  onSave?: (settings: ReceiptSettings, kitchenSettings?: KitchenSettings) => void
}

const buildSettingsTabs = (
  printerCount: number,
  stationCount: number,
  isRetailMode: boolean
): SettingsModalTab[] => [
  {
    id: 'mode',
    group: 'Umum',
    label: 'Mode Operasional POS',
    subtitle: isRetailMode ? 'Ritel & Fashion' : 'Resto, Kafe & F&B',
    badge: isRetailMode ? 'Ritel' : 'F&B',
    icon: (
      <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}>
        <path strokeLinecap="round" strokeLinejoin="round" d="M3.75 6A2.25 2.25 0 016 3.75h2.25A2.25 2.25 0 0110.5 6v2.25a2.25 2.25 0 01-2.25 2.25H6a2.25 2.25 0 01-2.25-2.25V6zM3.75 15.75A2.25 2.25 0 016 13.5h2.25a2.25 2.25 0 012.25 2.25V18a2.25 2.25 0 01-2.25 2.25H6A2.25 2.25 0 013.75 18v-2.25zM13.5 6a2.25 2.25 0 012.25-2.25H18A2.25 2.25 0 0120.25 6v2.25A2.25 2.25 0 0118 10.5h-2.25a2.25 2.25 0 01-2.25-2.25V6zM13.5 15.75a2.25 2.25 0 012.25-2.25H18a2.25 2.25 0 012.25 2.25V18A2.25 2.25 0 0118 20.25h-2.25A2.25 2.25 0 0113.5 18v-2.25z" />
      </svg>
    )
  },
  {
    id: 'printers',
    group: 'Perangkat & Stasiun',
    label: 'Printer',
    subtitle: 'Hubungkan printer perangkat ini',
    badge: printerCount > 0 ? `${printerCount}` : undefined,
    icon: (
      <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}>
        <path strokeLinecap="round" strokeLinejoin="round" d="M6.72 13.829c-.24.03-.48.062-.72.096m.72-.096a42.415 42.415 0 0110.56 0m-10.56 0L6.34 18m10.94-4.171c.24.03.48.062.72.096m-.72-.096L17.66 18m0 0l.229 2.523a1.125 1.125 0 01-1.12 1.227H7.231c-.662 0-1.18-.568-1.12-1.227L6.34 18m11.318 0h1.091A2.25 2.25 0 0021 15.75V9.456c0-1.081-.768-2.015-1.837-2.175a48.055 48.055 0 00-1.913-.247M6.34 18H5.25A2.25 2.25 0 013 15.75V9.456c0-1.081.768-2.015 1.837-2.175a48.041 48.041 0 011.913-.247m10.5 0a48.536 48.536 0 00-10.5 0m10.5 0V3.375c0-.621-.504-1.125-1.125-1.125h-8.25c-.621 0-1.125.504-1.125 1.125v3.659M18 10.5h.008v.008H18V10.5zm-3 0h.008v.008H15V10.5z" />
      </svg>
    )
  },
  ...(!isRetailMode
    ? [
        {
          id: 'stations',
          group: 'Perangkat & Stasiun',
          label: 'Stasiun Produksi',
          subtitle: 'Dapur, bar, & kategori (sinkron bisnis)',
          badge: stationCount > 0 ? `${stationCount}` : undefined,
          icon: (
            <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M3.75 12h16.5m-16.5 3.75h16.5M3.75 19.5h16.5M5.625 4.5h12.75a1.875 1.875 0 010 3.75H5.625a1.875 1.875 0 010-3.75z" />
            </svg>
          )
        }
      ]
    : []),
  {
    id: 'design',
    group: 'Struk & Aturan Cetak',
    label: 'Tampilan Struk',
    subtitle: 'Logo, header toko, & pratinjau kertas',
    icon: (
      <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}>
        <path strokeLinecap="round" strokeLinejoin="round" d="M9 14.25l6-6m4.5-3.493V21.75l-3.75-1.5-3.75 1.5-3.75-1.5-3.75 1.5V4.757c0-1.108.806-2.057 1.907-2.185a48.507 48.507 0 0111.186 0c1.1.128 1.907 1.077 1.907 2.185z" />
      </svg>
    )
  },
  {
    id: 'rules',
    group: 'Struk & Aturan Cetak',
    label: isRetailMode ? 'Aturan Cetak' : 'Aturan Cetak & Meja',
    subtitle: isRetailMode ? 'Auto-print & posisi kertas' : 'Auto-print, buzzer, & nomor meja',
    icon: (
      <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}>
        <path strokeLinecap="round" strokeLinejoin="round" d="M10.5 6h9.75M10.5 6a1.5 1.5 0 11-3 0m3 0a1.5 1.5 0 10-3 0M3.75 6H7.5m3 12h9.75m-9.75 0a1.5 1.5 0 01-3 0m3 0a1.5 1.5 0 00-3 0m-3.75 0H7.5m9-6h3.75m-3.75 0a1.5 1.5 0 01-3 0m3 0a1.5 1.5 0 00-3 0m-9.75 0h9.75" />
      </svg>
    )
  }
]

export default function ReceiptSettingsModal({
  isOpen,
  onClose,
  defaultBusinessName = 'ShapeUp Store',
  businessId,
  categories = [],
  onSave
}: Props) {
  const { activeBusiness } = useUserContext()
  const targetBizId = businessId || activeBusiness?.id
  const [currentPosMode, setCurrentPosMode] = useState<PosModeResolution>(() => resolvePosMode(activeBusiness))
  const posMode = currentPosMode
  const [fnbTemplate, setFnbTemplateState] = useState<PosFnbTemplate>(() => getFnbTemplate(targetBizId))
  const [retailTemplate, setRetailTemplateState] = useState<PosRetailTemplate>(() => getRetailTemplate(targetBizId))
  useEffect(() => {
    setFnbTemplateState(getFnbTemplate(targetBizId))
    setRetailTemplateState(getRetailTemplate(targetBizId))
  }, [targetBizId])
  const handleChangeFnbTemplate = (next: PosFnbTemplate) => {
    setFnbTemplateState(next)
    setFnbTemplate(targetBizId, next)
  }
  const handleChangeRetailTemplate = (next: PosRetailTemplate) => {
    setRetailTemplateState(next)
    setRetailTemplate(targetBizId, next)
  }
  const [modularStations, setModularStations] = useState<ProductionStation[]>([])

  const [activeTab, setActiveTab] = useState<string>('printers')
  const prevIsOpenRef = useRef(false)
  const lastLocalModeChangeAtRef = useRef<number>(0)

  // Device Printers Registry State
  const [devicePrinters, setDevicePrinters] = useState<DevicePrinterEntry[]>([])
  const devicePrintersRef = useRef<DevicePrinterEntry[]>([])
  useEffect(() => {
    devicePrintersRef.current = devicePrinters
  }, [devicePrinters])
  const [isNativeAndroid, setIsNativeAndroid] = useState(false)
  const [androidPairedList, setAndroidPairedList] = useState<AndroidPairedPrinter[]>([])

  // Receipt Settings States
  const [storeName, setStoreName] = useState(defaultBusinessName)
  const [address, setAddress] = useState('')
  const [phone, setPhone] = useState('')
  const [footerNote, setFooterNote] = useState('Terima kasih atas kunjungan Anda!')
  const [paperSize, setPaperSize] = useState<PaperSize>('58mm')
  const [paperAlignment, setPaperAlignment] = useState<PaperAlignment>('auto')
  const [paperOffsetMm, setPaperOffsetMm] = useState<string>('0')
  const [paperTopOffsetMm, setPaperTopOffsetMm] = useState<string>('0')
  const [isCustomPaperMode, setIsCustomPaperMode] = useState(false)
  const [customWidthInput, setCustomWidthInput] = useState<string>('58')
  const [customUnit, setCustomUnit] = useState<PaperWidthUnit>('mm')
  const [useCustomPrintableMargin, setUseCustomPrintableMargin] = useState(false)
  const [customPrintableInputMm, setCustomPrintableInputMm] = useState<string>('48')
  const [connectionType, setConnectionType] = useState<ConnectionType>('system')
  const [autoPrintAfterPayment, setAutoPrintAfterPayment] = useState(false)
  const [showItemNumbering, setShowItemNumbering] = useState(true)
  const [showQueueNumber, setShowQueueNumber] = useState(false)
  const [showLoyaltyPoints, setShowLoyaltyPoints] = useState(true)
  const [isLoyaltyProgramEnabled, setIsLoyaltyProgramEnabled] = useState(false)
  const [loadingLoyalty, setLoadingLoyalty] = useState(false)
  const hasHydratedRef = useRef(false)

  // Logo States
  const [showLogo, setShowLogo] = useState(false)
  const [logoUrl, setLogoUrl] = useState('')
  const [logoBase64, setLogoBase64] = useState('')
  const [logoEscPosData, setLogoEscPosData] = useState('')
  const [isProcessingLogo, setIsProcessingLogo] = useState(false)
  const [logoError, setLogoError] = useState<string | null>(null)

  // Kitchen Settings States
  const [kitchenEnabled, setKitchenEnabled] = useState(true)
  const [kitchenAutoPrintPay, setKitchenAutoPrintPay] = useState(false)
  const [kitchenAutoPrintHold, setKitchenAutoPrintHold] = useState(false)
  const [kitchenSeparateStations, setKitchenSeparateStations] = useState(true)
  const [kitchenSoundBuzzer, setKitchenSoundBuzzer] = useState(true)
  const [kitchenAutoCut, setKitchenAutoCut] = useState(true)
  const [enableTableSelection, setEnableTableSelection] = useState(true)
  const [tableCount, setTableCount] = useState<string>('12')
  const [customTablesInput, setCustomTablesInput] = useState('')
  const [categoryStationMap, setCategoryStationMap] = useState<Record<string, KitchenStationId>>({})
  const [loadedCategories, setLoadedCategories] = useState<CategoryItem[]>(categories || [])

  const loadModularStationsAndCategories = useCallback(async () => {
    try {
      const headers: Record<string, string> = {}
      if (targetBizId) headers['x-business-id'] = targetBizId
      const res = await fetch('/api/pos/stations', { headers })
      const data = await res.json().catch(() => null)
      if (res.ok && data) {
        setModularStations(data.stations || [])
        if (Array.isArray(data.categories) && data.categories.length > 0) {
          setLoadedCategories(data.categories)
        }
        syncProductionStationCache(data.stations || [], data.categories || [])
        const recentlyChangedLocally = Date.now() - lastLocalModeChangeAtRef.current < 2000
        const serverMode =
          data.posModePersisted !== false && (data.posMode === 'retail' || data.posMode === 'fnb')
            ? data.posMode
            : null
        if (serverMode && !recentlyChangedLocally) {
          setCurrentPosMode(resolvePosMode(activeBusiness, serverMode))
          if (typeof window !== 'undefined') {
            localStorage.setItem('shapeup_pos_mode', serverMode)
            window.dispatchEvent(new CustomEvent('shapeup:pos-mode-changed', { detail: { mode: serverMode } }))
          }
        } else {
          const savedLocalMode = typeof window !== 'undefined' ? localStorage.getItem('shapeup_pos_mode') : null
          if (savedLocalMode === 'retail' || savedLocalMode === 'fnb') {
            setCurrentPosMode(resolvePosMode(activeBusiness, savedLocalMode))
          }
        }
      }
    } catch (e) {
      console.warn('Failed to load stations in ReceiptSettingsModal:', e)
    }
  }, [activeBusiness, targetBizId])

  useEffect(() => {
    if (isOpen) {
      loadModularStationsAndCategories()
    }
  }, [isOpen, loadModularStationsAndCategories])

  // One-time transition guard (prevIsOpenRef) so form inputs are never wiped by background re-renders
  useEffect(() => {
    const isTransitionToOpen = isOpen && !prevIsOpenRef.current
    prevIsOpenRef.current = isOpen

    if (!isOpen) {
      hasHydratedRef.current = false
      return
    }

    if (isTransitionToOpen) {
      hasHydratedRef.current = false
      setCurrentPosMode(resolvePosMode(activeBusiness))
      const s = getStoredReceiptSettings(defaultBusinessName)
      setStoreName(s.storeName)
      setAddress(s.address)
      setPhone(s.phone)
      setFooterNote(s.footerNote)
      setPaperSize(s.paperSize)
      setPaperAlignment(s.paperAlignment || 'auto')
      setPaperOffsetMm(String(s.paperOffsetMm ?? 0))
      setPaperTopOffsetMm(String(s.paperTopOffsetMm ?? 0))

      const dims = resolvePaperDimensions(s.paperSize)
      if (dims.isCustom) {
        setIsCustomPaperMode(true)
        setCustomUnit(dims.unit)
        setCustomWidthInput(String(dims.inputValue))
        setCustomPrintableInputMm(String(dims.printableWidthMm))
        const defaultEff = computeDefaultPrintableWidthMm(dims.widthMm)
        setUseCustomPrintableMargin(Math.abs(dims.printableWidthMm - defaultEff) >= 0.5)
      } else {
        setIsCustomPaperMode(false)
        setCustomUnit(s.customPaperUnit || 'mm')
        setCustomWidthInput(String(s.customPaperWidth || dims.widthMm))
        setCustomPrintableInputMm(String(s.customPrintableWidthMm || dims.printableWidthMm))
        setUseCustomPrintableMargin(false)
      }

      const nativeApp = isAndroidApp()
      setIsNativeAndroid(nativeApp)
      if (nativeApp) {
        setAndroidPairedList(getAndroidPairedPrinters())
      }

      setDevicePrinters(loadDevicePrinters(defaultBusinessName))
      setConnectionType(s.connectionType || 'system')
      setAutoPrintAfterPayment(s.autoPrintAfterPayment)
      setShowItemNumbering(s.showItemNumbering)
      setShowQueueNumber(Boolean(s.showQueueNumber))
      setShowLoyaltyPoints(s.showLoyaltyPoints)
      setShowLogo(Boolean(s.showLogo))
      const bizWithLogo = activeBusiness as (typeof activeBusiness & { logo_url?: string | null }) | null
      const resolvedLogoUrl = s.logoUrl || bizWithLogo?.logo_url || ''
      setLogoUrl(resolvedLogoUrl)
      setLogoBase64(s.logoBase64 || '')
      setLogoEscPosData(s.logoEscPosData || '')
      setLogoError(null)

      if (s.showLogo && !s.logoBase64 && resolvedLogoUrl) {
        loadImage(resolvedLogoUrl)
          .then((img) => {
            const processed = processLogoForThermal(img, s.paperSize)
            setLogoBase64(processed.dataUrl)
            setLogoEscPosData(processed.escPosBase64)
          })
          .catch((e) => console.warn('Could not auto-dither remote logo:', e))
      }

      const ks = getStoredKitchenSettings(s.paperSize)
      setKitchenEnabled(ks.enabled)
      setKitchenAutoPrintPay(ks.autoPrintOnPayment)
      setKitchenAutoPrintHold(ks.autoPrintOnHold)
      setKitchenSeparateStations(ks.separateStations)
      setKitchenSoundBuzzer(ks.soundBuzzer)
      setKitchenAutoCut(ks.autoCutPaper)
      setEnableTableSelection(ks.enableTableSelection !== false)
      setTableCount(String(ks.tableCount ?? 12))
      setCustomTablesInput((ks.customTables || []).join(', '))
      setCategoryStationMap(ks.categoryStationMap || {})

      if (targetBizId) {
        setLoadingLoyalty(true)
        fetchLoyaltySettings(supabase, targetBizId)
          .then((ls) => setIsLoyaltyProgramEnabled(Boolean(ls?.is_enabled)))
          .catch(() => setIsLoyaltyProgramEnabled(false))
          .finally(() => setLoadingLoyalty(false))
      } else {
        setIsLoyaltyProgramEnabled(false)
      }

      const readyTimer = setTimeout(() => {
        hasHydratedRef.current = true
      }, 0)
      return () => clearTimeout(readyTimer)
    }
  }, [isOpen, defaultBusinessName, targetBizId, activeBusiness])

  const handleUpdatePrinters = (next: DevicePrinterEntry[]) => {
    setDevicePrinters(next)
    saveDevicePrinters(next)
  }

  const handleActivateCashierPrinter = (printer: DevicePrinterEntry) => {
    setConnectionType(printer.connectionType)
    const dims = resolvePaperDimensions(printer.paperSize)
    if (dims.isCustom) {
      setIsCustomPaperMode(true)
      setCustomUnit(dims.unit)
      setCustomWidthInput(String(dims.inputValue))
    } else {
      setIsCustomPaperMode(false)
      setPaperSize(printer.paperSize)
    }
    const align = printer.paperAlignment || 'auto'
    const offset = printer.paperOffsetMm ?? 0
    const topOffset = printer.paperTopOffsetMm ?? 0
    setPaperAlignment(align)
    setPaperOffsetMm(String(offset))
    setPaperTopOffsetMm(String(topOffset))

    // Auto-persist active printer connection & calibration immediately (Zero-Loss if user closes with X)
    saveStoredReceiptSettings(
      {
        connectionType: printer.connectionType,
        paperSize: printer.paperSize,
        paperAlignment: align,
        paperOffsetMm: offset,
        paperTopOffsetMm: topOffset
      },
      defaultBusinessName
    )
  }

  const handleChangePosMode = async (newMode: 'retail' | 'fnb') => {
    lastLocalModeChangeAtRef.current = Date.now()
    setCurrentPosMode(resolvePosMode(activeBusiness, newMode))
    if (newMode === 'retail' && activeTab === 'stations') {
      setActiveTab('mode')
    }
    if (typeof window !== 'undefined') {
      localStorage.setItem('shapeup_pos_mode', newMode)
      try {
        const raw = localStorage.getItem('su_cached_active_biz')
        if (raw) {
          const parsed = JSON.parse(raw)
          parsed.pos_mode = newMode
          localStorage.setItem('su_cached_active_biz', JSON.stringify(parsed))
        }
      } catch {}
      window.dispatchEvent(new CustomEvent('shapeup:pos-mode-changed', { detail: { mode: newMode } }))
    }
    try {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' }
      if (targetBizId) headers['x-business-id'] = targetBizId
      await fetch('/api/pos/stations', {
        method: 'POST',
        headers,
        body: JSON.stringify({ action: 'update_pos_mode', pos_mode: newMode })
      })
    } catch {}
  }

  const effectivePaperSize = useMemo<PaperSize>(() => {
    if (!isCustomPaperMode) return paperSize
    const numVal = parseFloat(customWidthInput)
    const validVal = Number.isFinite(numVal) && numVal > 0 ? numVal : 58
    const customEff = useCustomPrintableMargin ? parseFloat(customPrintableInputMm) : undefined
    return buildCustomPaperSizeToken(
      validVal,
      customUnit,
      customEff && Number.isFinite(customEff) && customEff > 0 ? customEff : undefined
    )
  }, [isCustomPaperMode, paperSize, customWidthInput, customUnit, useCustomPrintableMargin, customPrintableInputMm])

  const resolvedPaperDims = useMemo(() => resolvePaperDimensions(effectivePaperSize), [effectivePaperSize])

  // Re-dither existing logo automatically ONLY when thermal logo width changes (320 / 480 / 576 dots)
  // Prevents 480-dot (80mm) raster bitmap from corrupting/wrapping on 384-dot (58mm) thermal printers
  const effectiveThermalLogoDots = useMemo(() => {
    const isWideNonThermal =
      resolvedPaperDims.isPageSheet ||
      resolvedPaperDims.isDotMatrixContinuous ||
      resolvedPaperDims.widthMm > 115
    return isWideNonThermal ? 320 : Math.min(576, resolvedPaperDims.maxLogoDots)
  }, [resolvedPaperDims])

  const prevLogoDotsRef = useRef<number>(effectiveThermalLogoDots)
  useEffect(() => {
    if (!isOpen || !showLogo) return
    if (prevLogoDotsRef.current === effectiveThermalLogoDots) return
    prevLogoDotsRef.current = effectiveThermalLogoDots

    const sourceImg = logoUrl || logoBase64
    if (!sourceImg) return
    loadImage(sourceImg)
      .then((img) => {
        const processed = processLogoForThermal(img, effectivePaperSize)
        setLogoBase64(processed.dataUrl)
        setLogoEscPosData(processed.escPosBase64)
      })
      .catch(() => {})
  }, [isOpen, showLogo, effectiveThermalLogoDots, effectivePaperSize, logoUrl, logoBase64])

  const parsedOffsetMm = useMemo(() => {
    const n = parseFloat(paperOffsetMm)
    return Number.isFinite(n) && n >= 0 ? Math.min(80, Number(n.toFixed(1))) : 0
  }, [paperOffsetMm])

  const parsedTopOffsetMm = useMemo(() => {
    const n = parseFloat(paperTopOffsetMm)
    return Number.isFinite(n) && n >= 0 ? Math.min(80, Number(n.toFixed(1))) : 0
  }, [paperTopOffsetMm])

  const handleSwitchCustomUnit = (nextUnit: PaperWidthUnit) => {
    const currentNum = parseFloat(customWidthInput)
    const currentMm =
      Number.isFinite(currentNum) && currentNum > 0
        ? convertUnitToMm(currentNum, customUnit)
        : resolvedPaperDims.widthMm
    setCustomUnit(nextUnit)
    setCustomWidthInput(String(convertMmToUnit(currentMm, nextUnit, resolvedPaperDims.printableWidthMm)))
  }

  const handleLogoFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (!file) return
    setIsProcessingLogo(true)
    setLogoError(null)
    try {
      if (!file.type.startsWith('image/')) throw new Error('File harus berupa gambar (PNG, JPG, WebP)')
      if (file.size > 5 * 1024 * 1024) throw new Error('Ukuran file maksimal 5 MB')

      const dataUri = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader()
        reader.onload = () => resolve(reader.result as string)
        reader.onerror = () => reject(new Error('Gagal membaca file gambar'))
        reader.readAsDataURL(file)
      })
      const img = await loadImage(dataUri)
      const processed = processLogoForThermal(img, effectivePaperSize)
      setLogoBase64(processed.dataUrl)
      setLogoEscPosData(processed.escPosBase64)
      setShowLogo(true)

      if (targetBizId) {
        try {
          const ext = file.name.split('.').pop() || 'png'
          const fileName = `${targetBizId}/receipt_logo_${Date.now()}.${ext}`
          const { error: uploadErr } = await supabase.storage
            .from('attachments')
            .upload(fileName, file, { upsert: true, contentType: file.type })
          if (!uploadErr) {
            const { data: pubData } = supabase.storage.from('attachments').getPublicUrl(fileName)
            if (pubData?.publicUrl) {
              setLogoUrl(pubData.publicUrl)
              await supabase.from('businesses').update({ logo_url: pubData.publicUrl }).eq('id', targetBizId)
            }
          }
        } catch {}
      }
    } catch (err: unknown) {
      setLogoError(err instanceof Error ? err.message : 'Gagal memproses gambar logo')
    } finally {
      setIsProcessingLogo(false)
      if (e.target) e.target.value = ''
    }
  }

  const handleRemoveLogo = () => {
    setShowLogo(false)
    setLogoBase64('')
    setLogoUrl('')
    setLogoEscPosData('')
    setLogoError(null)
    if (targetBizId) {
      supabase.from('businesses').update({ logo_url: null }).eq('id', targetBizId).then(() => {}, () => {})
    }
  }

  const sampleReceipt = useMemo(() => {
    return buildSampleReceiptData({
      storeName: storeName.trim() || defaultBusinessName,
      address: address.trim(),
      phone: phone.trim(),
      footerNote: footerNote.trim(),
      paperSize: effectivePaperSize,
      paperAlignment,
      paperOffsetMm: parsedOffsetMm,
      paperTopOffsetMm: parsedTopOffsetMm,
      connectionType,
      autoPrintAfterPayment,
      showItemNumbering,
      showQueueNumber,
      showLoyaltyPoints: isLoyaltyProgramEnabled && showLoyaltyPoints,
      showLogo,
      logoUrl,
      logoBase64,
      logoEscPosData
    })
  }, [
    storeName,
    defaultBusinessName,
    address,
    phone,
    footerNote,
    effectivePaperSize,
    paperAlignment,
    parsedOffsetMm,
    parsedTopOffsetMm,
    connectionType,
    autoPrintAfterPayment,
    showItemNumbering,
    showQueueNumber,
    isLoyaltyProgramEnabled,
    showLoyaltyPoints,
    showLogo,
    logoUrl,
    logoBase64,
    logoEscPosData
  ])

  const previewHtml = useMemo(() => generateReceiptHtml(sampleReceipt, effectivePaperSize), [sampleReceipt, effectivePaperSize])

  const persistAllSettings = useCallback(() => {
    const numVal = parseFloat(customWidthInput)
    const settings: ReceiptSettings = {
      storeName: storeName.trim() || defaultBusinessName,
      address: address.trim(),
      phone: phone.trim(),
      footerNote: footerNote.trim(),
      paperSize: effectivePaperSize,
      paperAlignment,
      paperOffsetMm: parsedOffsetMm,
      paperTopOffsetMm: parsedTopOffsetMm,
      customPaperWidth: isCustomPaperMode && Number.isFinite(numVal) ? numVal : undefined,
      customPaperUnit: isCustomPaperMode ? customUnit : undefined,
      customPrintableWidthMm: isCustomPaperMode ? resolvedPaperDims.printableWidthMm : undefined,
      connectionType,
      autoPrintAfterPayment,
      showItemNumbering,
      showLoyaltyPoints,
      showQueueNumber,
      showLogo,
      logoUrl,
      logoBase64,
      logoEscPosData
    }

    const parsedTableCount = Math.max(0, Math.min(100, parseInt(tableCount, 10) || 0))
    const parsedCustomTables = customTablesInput
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)

    const kSettings: KitchenSettings = {
      enabled: kitchenEnabled,
      autoPrintOnPayment: kitchenAutoPrintPay,
      autoPrintOnHold: kitchenAutoPrintHold,
      separateStations: kitchenSeparateStations,
      paperSize: effectivePaperSize,
      categoryStationMap,
      soundBuzzer: kitchenSoundBuzzer,
      autoCutPaper: kitchenAutoCut,
      showTableNumber: true,
      showItemNumbering: true,
      enableTableSelection,
      tableCount: parsedTableCount,
      customTables: parsedCustomTables
    }

    try {
      localStorage.setItem(RECEIPT_SETTINGS_STORAGE_KEY, JSON.stringify(settings))
      saveStoredKitchenSettings(kSettings)
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('shapeup:kitchen-settings-changed'))
      }
      const currentPrinters = devicePrintersRef.current
      if (currentPrinters.length > 0) {
        let changed = false
        const syncedPrinters = currentPrinters.map((p) => {
          if (!p.roles.receipt) return p
          if (
            p.connectionType === connectionType &&
            p.paperSize === effectivePaperSize &&
            (p.paperAlignment || 'auto') === paperAlignment &&
            (p.paperOffsetMm ?? 0) === parsedOffsetMm &&
            (p.paperTopOffsetMm ?? 0) === parsedTopOffsetMm
          ) {
            return p
          }
          changed = true
          return {
            ...p,
            connectionType,
            paperSize: effectivePaperSize,
            paperAlignment,
            paperOffsetMm: parsedOffsetMm,
            paperTopOffsetMm: parsedTopOffsetMm
          }
        })
        if (changed) {
          setDevicePrinters(syncedPrinters)
          saveDevicePrinters(syncedPrinters)
        }
      }
      if (onSave) onSave(settings, kSettings)
    } catch (err) {
      console.error('Failed saving receipt settings:', err)
    }
  }, [
    storeName,
    defaultBusinessName,
    address,
    phone,
    footerNote,
    effectivePaperSize,
    paperAlignment,
    parsedOffsetMm,
    parsedTopOffsetMm,
    isCustomPaperMode,
    customWidthInput,
    customUnit,
    resolvedPaperDims.printableWidthMm,
    connectionType,
    autoPrintAfterPayment,
    showItemNumbering,
    showLoyaltyPoints,
    showQueueNumber,
    showLogo,
    logoUrl,
    logoBase64,
    logoEscPosData,
    tableCount,
    customTablesInput,
    kitchenEnabled,
    kitchenAutoPrintPay,
    kitchenAutoPrintHold,
    kitchenSeparateStations,
    categoryStationMap,
    kitchenSoundBuzzer,
    kitchenAutoCut,
    enableTableSelection,
    onSave
  ])

  // Google-style silent auto-save whenever any setting changes while modal is open
  useEffect(() => {
    if (!isOpen || !hasHydratedRef.current) return
    const timer = setTimeout(() => {
      persistAllSettings()
    }, 300)
    return () => clearTimeout(timer)
  }, [isOpen, persistAllSettings])

  const handleCloseModal = useCallback(() => {
    if (hasHydratedRef.current) {
      persistAllSettings()
    }
    onClose()
  }, [persistAllSettings, onClose])

  return (
    <>
      <SettingsModal
        open={isOpen}
        onClose={handleCloseModal}
        title="Pengaturan Printer & Struk"
        subtitle="Atur printer kasir, stasiun dapur/bar, dan tampilan struk"
        tabs={buildSettingsTabs(devicePrinters.length, modularStations.length, posMode.isRetail)}
        activeTab={activeTab}
        onTabChange={setActiveTab}
        maxWidthClass="max-w-5xl"
      >
        {activeTab === 'mode' && (
          <div className="space-y-4">
            <div className="bg-white border border-slate-200 rounded-xl p-4 sm:p-5 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h4 className="text-sm font-bold text-slate-900">Mode Operasional POS</h4>
                  <p className="text-xs text-slate-500 mt-0.5">
                    Sesuaikan tampilan kasir dan fitur cetak stasiun sesuai jenis usaha Anda.
                  </p>
                </div>
                <span
                  className={`text-[11px] font-semibold px-2.5 py-1 rounded-full border ${
                    posMode.isRetail
                      ? retailTemplate === 'quickboard'
                        ? 'bg-indigo-50 text-indigo-700 border-indigo-200'
                        : 'bg-blue-50 text-blue-700 border-blue-200'
                      : fnbTemplate === 'quickboard'
                      ? 'bg-amber-50 text-amber-800 border-amber-300'
                      : 'bg-emerald-50 text-emerald-700 border-emerald-200'
                  }`}
                >
                  {posMode.isRetail
                    ? retailTemplate === 'quickboard'
                      ? 'Retail QuickBoard Aktif'
                      : 'Ritel & Fashion Aktif'
                    : fnbTemplate === 'quickboard'
                    ? 'F&B QuickBoard Aktif'
                    : 'Resto & F&B Aktif'}
                </span>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <button
                  type="button"
                  onClick={() => {
                    handleChangeFnbTemplate('classic')
                    handleChangeRetailTemplate('classic')
                    handleChangePosMode('retail')
                  }}
                  className={`p-4 rounded-xl border text-left transition-all cursor-pointer ${
                    posMode.isRetail && retailTemplate !== 'quickboard'
                      ? 'bg-blue-50/70 border-blue-600 ring-1 ring-blue-600'
                      : 'bg-white border-slate-200 hover:bg-slate-50'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-bold text-slate-900">Ritel &amp; Fashion</span>
                    {posMode.isRetail && retailTemplate !== 'quickboard' && (
                      <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-blue-600 text-white shrink-0">
                        Aktif
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-slate-600 mt-1.5 leading-relaxed">
                    Tampilan kasir katalog kartu untuk toko pakaian dan barang. Fokus barcode scanner, varian, &amp; struk kasir. Tiket dapur disembunyikan.
                  </p>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    handleChangeFnbTemplate('classic')
                    handleChangeRetailTemplate('quickboard')
                    handleChangePosMode('retail')
                  }}
                  className={`p-4 rounded-xl border text-left transition-all cursor-pointer ${
                    posMode.isRetail && retailTemplate === 'quickboard'
                      ? 'bg-indigo-50/70 border-indigo-600 ring-1 ring-indigo-600'
                      : 'bg-white border-slate-200 hover:bg-slate-50'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className="text-sm font-bold text-slate-900 truncate">Retail QuickBoard</span>
                      <span className="text-[9px] font-black px-1.5 py-0.5 rounded bg-indigo-600 text-white shrink-0">
                        BETA
                      </span>
                    </div>
                    {posMode.isRetail && retailTemplate === 'quickboard' && (
                      <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-indigo-600 text-white shrink-0">
                        Aktif
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-slate-600 mt-1.5 leading-relaxed">
                    Mode minimarket &amp; grosir berbasis tabel scan barcode, input cepat <span className="font-mono">qty*SKU</span>, shortcut keyboard (<span className="font-mono">F2–F10</span>), &amp; tahan reload.
                  </p>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    handleChangeFnbTemplate('classic')
                    handleChangeRetailTemplate('classic')
                    handleChangePosMode('fnb')
                  }}
                  className={`p-4 rounded-xl border text-left transition-all cursor-pointer ${
                    !posMode.isRetail && fnbTemplate !== 'quickboard'
                      ? 'bg-emerald-50/70 border-emerald-600 ring-1 ring-emerald-600'
                      : 'bg-white border-slate-200 hover:bg-slate-50'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-sm font-bold text-slate-900">Resto, Kafe &amp; F&amp;B</span>
                    {!posMode.isRetail && fnbTemplate !== 'quickboard' && (
                      <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-600 text-white shrink-0">
                        Aktif
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-slate-600 mt-1.5 leading-relaxed">
                    Tampilan kasir klasik untuk restoran &amp; kafe. Mengaktifkan nomor meja, stasiun dapur/bar, &amp; cetak kategori menu.
                  </p>
                </button>

                <button
                  type="button"
                  onClick={() => {
                    handleChangeFnbTemplate('quickboard')
                    handleChangeRetailTemplate('classic')
                    handleChangePosMode('fnb')
                  }}
                  className={`p-4 rounded-xl border text-left transition-all cursor-pointer ${
                    !posMode.isRetail && fnbTemplate === 'quickboard'
                      ? 'bg-amber-50/70 border-amber-600 ring-1 ring-amber-600'
                      : 'bg-white border-slate-200 hover:bg-slate-50'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className="text-sm font-bold text-slate-900 truncate">F&amp;B QuickBoard</span>
                      <span className="text-[9px] font-black px-1.5 py-0.5 rounded bg-amber-400 text-slate-950 shrink-0">
                        BETA
                      </span>
                    </div>
                    {!posMode.isRetail && fnbTemplate === 'quickboard' && (
                      <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-amber-600 text-white shrink-0">
                        Aktif
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-slate-600 mt-1.5 leading-relaxed">
                    Papan menu favorit editable warna solid, multi-halaman, &amp; tombol custom. Fitur F&amp;B &amp; stasiun dapur otomatis aktif.
                  </p>
                </button>
              </div>
            </div>
          </div>
        )}

        {activeTab === 'printers' && (
          <PrinterListTab
            businessId={targetBizId}
            printers={devicePrinters}
            onUpdatePrinters={handleUpdatePrinters}
            onActivateCashierPrinter={handleActivateCashierPrinter}
            modularStations={modularStations}
            categories={loadedCategories}
            onStationsChanged={loadModularStationsAndCategories}
            posMode={posMode}
            sampleReceipt={sampleReceipt}
            isNativeAndroid={isNativeAndroid}
            androidPairedList={androidPairedList}
            onRefreshAndroidPaired={() => setAndroidPairedList(getAndroidPairedPrinters())}
          />
        )}

        {activeTab === 'stations' && (
          <ProductionStationsTab
            businessId={targetBizId}
            stations={modularStations}
            categories={loadedCategories}
            printers={devicePrinters}
            onUpdatePrinters={handleUpdatePrinters}
            onStationsChanged={loadModularStationsAndCategories}
          />
        )}

        {activeTab === 'design' && (
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
            <div className="lg:col-span-7 space-y-4">
              <div className="space-y-3 bg-white border border-gray-200 rounded-xl p-4">
                <h4 className="text-xs font-bold text-gray-900 uppercase tracking-wider">Identitas Toko di Struk</h4>
                <div>
                  <label className="block text-xs font-semibold text-gray-700 mb-1">Nama Toko / Usaha</label>
                  <input
                    type="text"
                    value={storeName}
                    onChange={(e) => setStoreName(e.target.value)}
                    className="w-full px-3 py-2 text-xs border border-gray-300 rounded-lg"
                  />
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-semibold text-gray-700 mb-1">Alamat</label>
                    <input
                      type="text"
                      value={address}
                      onChange={(e) => setAddress(e.target.value)}
                      placeholder="Jl. Contoh No. 123"
                      className="w-full px-3 py-2 text-xs border border-gray-300 rounded-lg"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-semibold text-gray-700 mb-1">No. Telepon / WA</label>
                    <input
                      type="text"
                      value={phone}
                      onChange={(e) => setPhone(e.target.value)}
                      placeholder="0812-xxxx-xxxx"
                      className="w-full px-3 py-2 text-xs border border-gray-300 rounded-lg"
                    />
                  </div>
                </div>
                <div>
                  <label className="block text-xs font-semibold text-gray-700 mb-1">Catatan Footer Struk</label>
                  <textarea
                    rows={2}
                    value={footerNote}
                    onChange={(e) => setFooterNote(e.target.value)}
                    className="w-full px-3 py-2 text-xs border border-gray-300 rounded-lg"
                  />
                </div>
              </div>

              {/* Logo Monochrome */}
              <div className="bg-white border border-gray-200 rounded-xl p-4 space-y-3">
                <div className="flex items-center justify-between">
                  <div>
                    <h4 className="text-xs font-bold text-gray-900">Logo Toko di Struk</h4>
                    <p className="text-[11px] text-gray-500">Otomatis disesuaikan menjadi hitam-putih agar tajam di kertas struk.</p>
                  </div>
                  <input
                    type="checkbox"
                    checked={showLogo}
                    onChange={(e) => setShowLogo(e.target.checked)}
                    className="rounded border-gray-300"
                  />
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <label className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-gray-100 hover:bg-gray-200 text-gray-800 cursor-pointer">
                    {isProcessingLogo ? 'Memproses...' : 'Unggah Logo'}
                    <input type="file" accept="image/*" onChange={handleLogoFileChange} className="hidden" />
                  </label>
                  {(logoBase64 || logoUrl) && (
                    <button
                      type="button"
                      onClick={handleRemoveLogo}
                      className="px-3 py-1.5 rounded-lg text-xs font-semibold text-rose-600 hover:bg-rose-50 cursor-pointer"
                    >
                      Hapus Logo
                    </button>
                  )}
                </div>
                {logoError && <p className="text-xs text-rose-600">{logoError}</p>}
              </div>

              {/* Content Toggles */}
              <div className="bg-white border border-gray-200 rounded-xl p-4 space-y-2.5">
                <h4 className="text-xs font-bold text-gray-900 uppercase tracking-wider">Elemen Struk</h4>
                <label className="flex items-center justify-between text-xs text-gray-800 cursor-pointer">
                  <span>Tampilkan Nomor Urut Item (1, 2, 3...)</span>
                  <input type="checkbox" checked={showItemNumbering} onChange={(e) => setShowItemNumbering(e.target.checked)} />
                </label>
                <label className="flex items-center justify-between text-xs text-gray-800 cursor-pointer">
                  <span>Tampilkan Nomor Antrean Besar (#001)</span>
                  <input type="checkbox" checked={showQueueNumber} onChange={(e) => setShowQueueNumber(e.target.checked)} />
                </label>
                {!loadingLoyalty && isLoyaltyProgramEnabled && (
                  <label className="flex items-center justify-between text-xs text-gray-800 cursor-pointer">
                    <span>Tampilkan Poin Loyalty Pelanggan</span>
                    <input type="checkbox" checked={showLoyaltyPoints} onChange={(e) => setShowLoyaltyPoints(e.target.checked)} />
                  </label>
                )}
              </div>
            </div>

            {/* Live WYSIWYG Preview */}
            <div className="lg:col-span-5">
              <div className="bg-slate-100 border border-gray-200 rounded-xl p-3 flex flex-col items-center">
                <div className="text-[11px] font-bold text-gray-500 uppercase tracking-wider mb-2">
                  Pratinjau ({resolvedPaperDims.displayLabel})
                </div>
                <iframe
                  title="Receipt WYSIWYG Preview"
                  srcDoc={previewHtml}
                  style={{ width: `${resolvedPaperDims.previewIframeWidthPx}px`, maxWidth: '100%', height: '420px' }}
                  className="bg-white border border-gray-300 rounded shadow-xs"
                />
              </div>
            </div>
          </div>
        )}

        {activeTab === 'rules' && (
          <div className="space-y-5">
            {/* Cashier Auto-Print & Paper Rules */}
            <div className="bg-white border border-gray-200 rounded-xl p-4 space-y-3">
              <h4 className="text-xs font-bold text-gray-900 uppercase tracking-wider">Aturan Cetak Struk Kasir</h4>
              <label className="flex items-center justify-between text-xs text-gray-800 cursor-pointer">
                <span>Auto-Print Struk Otomatis Setelah Pembayaran Lunas</span>
                <input
                  type="checkbox"
                  checked={autoPrintAfterPayment}
                  onChange={(e) => setAutoPrintAfterPayment(e.target.checked)}
                />
              </label>

              <div className="pt-2 border-t border-gray-100 grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block text-[11px] font-semibold text-gray-700 mb-1">Posisi Kertas</label>
                  <select
                    value={paperAlignment}
                    onChange={(e) => setPaperAlignment(e.target.value as PaperAlignment)}
                    className="w-full px-2.5 py-1.5 text-xs border border-gray-300 rounded-lg bg-white"
                  >
                    <option value="auto">Otomatis (Ikuti Ukuran)</option>
                    <option value="left">Rata Kiri (LX-310 / Driver)</option>
                    <option value="center">Rata Tengah</option>
                    <option value="right">Rata Kanan</option>
                  </select>
                </div>
                <div>
                  <label className="block text-[11px] font-semibold text-gray-700 mb-1">Geser Samping (mm)</label>
                  <input
                    type="number"
                    min="0"
                    max="80"
                    step="0.5"
                    value={paperOffsetMm}
                    onChange={(e) => setPaperOffsetMm(e.target.value)}
                    className="w-full px-2.5 py-1.5 text-xs border border-gray-300 rounded-lg"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-semibold text-gray-700 mb-1">Geser Atas (mm)</label>
                  <input
                    type="number"
                    min="0"
                    max="80"
                    step="0.5"
                    value={paperTopOffsetMm}
                    onChange={(e) => setPaperTopOffsetMm(e.target.value)}
                    className="w-full px-2.5 py-1.5 text-xs border border-gray-300 rounded-lg"
                  />
                </div>
              </div>

              {/* Custom Paper Width Toggle */}
              <div className="pt-2 border-t border-gray-100 space-y-2">
                <label className="flex items-center gap-2 text-xs font-semibold text-gray-800 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={isCustomPaperMode}
                    onChange={(e) => setIsCustomPaperMode(e.target.checked)}
                  />
                  <span>Gunakan Lebar Kertas Kustom (mm / cm / in / px / chars)</span>
                </label>
                {isCustomPaperMode && (
                  <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 pt-1">
                    <input
                      type="number"
                      step="0.1"
                      value={customWidthInput}
                      onChange={(e) => setCustomWidthInput(e.target.value)}
                      className="px-2.5 py-1.5 text-xs border border-gray-300 rounded-lg"
                    />
                    <select
                      value={customUnit}
                      onChange={(e) => handleSwitchCustomUnit(e.target.value as PaperWidthUnit)}
                      className="px-2.5 py-1.5 text-xs border border-gray-300 rounded-lg bg-white"
                    >
                      <option value="mm">mm</option>
                      <option value="cm">cm</option>
                      <option value="in">inch</option>
                      <option value="px">px (203 DPI)</option>
                      <option value="chars">Kolom (chars)</option>
                    </select>
                  </div>
                )}
              </div>
            </div>

            {/* Kitchen / Production Ticket Rules */}
            <div className="bg-white border border-slate-200 rounded-xl p-4 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h4 className="text-xs font-bold text-slate-900 uppercase tracking-wider">
                    Tiket Dapur &amp; Stasiun Produksi
                  </h4>
                  <p className="text-[11px] text-slate-500 mt-0.5">
                    Mode aktif: <strong className="text-slate-700">{posMode.isRetail ? 'Ritel & Fashion' : 'Resto, Kafe & F&B'}</strong>
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setActiveTab('printers')}
                  className="px-3 py-1.5 rounded-lg text-xs font-semibold text-blue-600 bg-blue-50 hover:bg-blue-100 border border-blue-200 cursor-pointer"
                >
                  Atur di Printer &amp; Stasiun
                </button>
              </div>

              {posMode.isRetail ? (
                <div className="p-3 rounded-lg bg-slate-50 border border-slate-200 text-xs text-slate-600">
                  Mode <strong>Ritel &amp; Fashion</strong> aktif. Cetak tiket dapur/bar otomatis disembunyikan agar kasir tetap ringkas. Ubah ke mode <strong>Resto &amp; F&amp;B</strong> di menu <em>Printer &amp; Stasiun</em> bila membutuhkan tiket dapur.
                </div>
              ) : (
                <>
                  <div className="space-y-2.5 text-xs text-slate-800">
                    <label className="flex items-center justify-between cursor-pointer">
                      <span>Aktifkan Cetak Tiket Produksi / Dapur</span>
                      <input type="checkbox" checked={kitchenEnabled} onChange={(e) => setKitchenEnabled(e.target.checked)} />
                    </label>
                    <label className="flex items-center justify-between cursor-pointer">
                      <span>Auto-Cetak Tiket Produksi Saat Bayar Lunas</span>
                      <input
                        type="checkbox"
                        checked={kitchenAutoPrintPay}
                        onChange={(e) => setKitchenAutoPrintPay(e.target.checked)}
                      />
                    </label>
                    <label className="flex items-center justify-between cursor-pointer">
                      <span>Auto-Cetak Tiket Produksi Saat Simpan/Hold Pesanan</span>
                      <input
                        type="checkbox"
                        checked={kitchenAutoPrintHold}
                        onChange={(e) => setKitchenAutoPrintHold(e.target.checked)}
                      />
                    </label>
                    <label className="flex items-center justify-between cursor-pointer">
                      <span>Pisahkan Struk per Stasiun</span>
                      <input
                        type="checkbox"
                        checked={kitchenSeparateStations}
                        onChange={(e) => setKitchenSeparateStations(e.target.checked)}
                      />
                    </label>
                    <label className="flex items-center justify-between cursor-pointer">
                      <span>Bunyi Buzzer Printer Dapur</span>
                      <input
                        type="checkbox"
                        checked={kitchenSoundBuzzer}
                        onChange={(e) => setKitchenSoundBuzzer(e.target.checked)}
                      />
                    </label>
                    <label className="flex items-center justify-between cursor-pointer">
                      <span>Auto-Cut Kertas Setelah Cetak Tiket</span>
                      <input type="checkbox" checked={kitchenAutoCut} onChange={(e) => setKitchenAutoCut(e.target.checked)} />
                    </label>
                  </div>

                  {/* Table Number Selection Settings (F&B) */}
                  <div className="pt-3 border-t border-slate-100 space-y-2.5">
                    <div className="flex items-center justify-between">
                      <div>
                        <div className="text-[11px] font-bold text-slate-700 uppercase">Pemilihan Nomor Meja (F&amp;B)</div>
                        <p className="text-[11px] text-slate-500">Tampilkan tombol pilih nomor meja di kasir saat mode Resto/F&amp;B.</p>
                      </div>
                      <input
                        type="checkbox"
                        checked={enableTableSelection}
                        onChange={(e) => setEnableTableSelection(e.target.checked)}
                      />
                    </div>
                    {enableTableSelection && (
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 bg-slate-50 border border-slate-200 rounded-lg p-3">
                        <div>
                          <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                            Jumlah Meja Bernomor (01 – N)
                          </label>
                          <input
                            type="number"
                            min="0"
                            max="100"
                            value={tableCount}
                            onChange={(e) => setTableCount(e.target.value)}
                            className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded-lg bg-white"
                          />
                        </div>
                        <div>
                          <label className="block text-[11px] font-semibold text-slate-700 mb-1">
                            Meja Tambahan (opsional, pisah koma)
                          </label>
                          <input
                            type="text"
                            value={customTablesInput}
                            onChange={(e) => setCustomTablesInput(e.target.value)}
                            placeholder="VIP 1, VIP 2, Outdoor 1"
                            className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded-lg bg-white"
                          />
                        </div>
                      </div>
                    )}
                  </div>
                </>
              )}
            </div>
          </div>
        )}
      </SettingsModal>
    </>
  )
}
