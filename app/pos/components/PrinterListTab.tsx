"use client"

import React, { useState, useMemo, useEffect, useCallback } from 'react'
import {
  PaperSize,
  PaperAlignment,
  ConnectionType,
  isWebBluetoothSupported,
  selectAndroidPairedPrinter,
  requestAndConnectBluetoothPrinter,
  getSystemPrinters,
  getPrinterAdapter,
  resolvePaperDimensions,
  encodeReceiptToEscPos,
  sendBluetoothRawBytes,
  getActiveBluetoothDeviceName,
  getActiveBluetoothDeviceId,
  type AndroidPairedPrinter,
  type ReceiptData
} from '@/lib/pos/printerAdapter'
import { uint8ArrayToBase64 } from '@/lib/pos/imageDither'
import {
  discoverLocalAgentPrinters,
  discoverRemoteAgentPrinters,
  hasNativeApkLanBridge,
  hasNativeApkSystemPrintBridge,
  scanApkLanPrinters,
  type AgentPrinterInfo,
  type ApkLanPrinterInfo
} from '@/lib/pos/localPrintAgent'
import {
  type DevicePrinterEntry,
  detectDevicePlatformLabel,
  getOrCreatePrinterDeviceId,
  isLikelyPrinterBluetoothDevice
} from '@/lib/pos/devicePrinterRegistry'
import { ProductionStation } from '@/lib/pos/productionRoutingService'
import { type PosModeResolution } from '@/lib/pos/posMode'

const PAPER_SIZE_OPTIONS: Array<{ value: PaperSize; label: string }> = [
  { value: '58mm', label: 'Thermal 58mm' },
  { value: '80mm', label: 'Thermal 80mm' },
  { value: '76mm', label: 'Dot-Matrix 76mm' },
  { value: '104mm', label: 'Thermal 104mm (4")' },
  { value: '120mm', label: 'LX-310 NCR 4.75" (12cm)' },
  { value: '140mm', label: 'LX-310 Setengah 5.5" (14cm)' },
  { value: '241mm', label: 'LX-310 Faktur 9.5"×5.5"' },
  { value: 'A4', label: 'Halaman A4' }
]

const OS_PRINTER_PRESETS = [
  { label: 'EPSON TM-T82 / TM-T88 (80mm)', paperSize: '80mm' as PaperSize },
  { label: 'Xprinter / POS-58 (58mm)', paperSize: '58mm' as PaperSize },
  { label: 'Xprinter / POS-80 (80mm)', paperSize: '80mm' as PaperSize },
  { label: 'EPSON LX-310 / LQ-310 (Setengah 5.5")', paperSize: '140mm' as PaperSize },
  { label: 'EPSON TM-U220 (76mm)', paperSize: '76mm' as PaperSize }
]

type AgentOsKey = 'linux' | 'windows' | 'macos'

function detectClientPcOs(): AgentOsKey {
  if (typeof navigator === 'undefined') return 'windows'
  const ua = (navigator.userAgent || '').toLowerCase()
  const platform = ((navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform || navigator.platform || '').toLowerCase()
  if (/mac|darwin/.test(platform) || /mac os x|macintosh/.test(ua)) return 'macos'
  if (/win/.test(platform) || /windows/.test(ua)) return 'windows'
  if (!/android/.test(ua) && (/linux|ubuntu|x11/.test(platform) || /linux|ubuntu|debian/.test(ua))) {
    return 'linux'
  }
  return 'windows'
}

export interface PrinterCategoryOption {
  id: string
  name: string
  production_station_id?: string | null
}

interface Props {
  businessId?: string
  printers: DevicePrinterEntry[]
  onUpdatePrinters: (next: DevicePrinterEntry[]) => void
  onActivateCashierPrinter: (printer: DevicePrinterEntry) => void
  modularStations: ProductionStation[]
  categories: PrinterCategoryOption[]
  onStationsChanged: () => void
  posMode?: PosModeResolution
  onChangePosMode?: (mode: 'retail' | 'fnb') => void
  sampleReceipt: ReceiptData
  isNativeAndroid: boolean
  androidPairedList: AndroidPairedPrinter[]
  onRefreshAndroidPaired: () => void
}

export default function PrinterListTab({
  businessId,
  printers,
  onUpdatePrinters,
  onActivateCashierPrinter,
  modularStations,
  categories,
  onStationsChanged,
  posMode,
  onChangePosMode,
  sampleReceipt,
  isNativeAndroid,
  androidPairedList,
  onRefreshAndroidPaired
}: Props) {
  const isFnbMode = posMode ? !posMode.isRetail : true
  const platformLabel = useMemo(() => detectDevicePlatformLabel(), [])
  const deviceId = useMemo(() => getOrCreatePrinterDeviceId(), [])

  // Local Print Agent (PC Ubuntu/Linux, Windows, macOS auto-discovery & silent printing)
  const [agentOnline, setAgentOnline] = useState(false)
  const [agentPrinters, setAgentPrinters] = useState<AgentPrinterInfo[]>([])
  const [isCheckingAgent, setIsCheckingAgent] = useState(false)
  const [showAgentGuide, setShowAgentGuide] = useState(false)
  const [selectedAgentOs, setSelectedAgentOs] = useState<AgentOsKey>('windows')
  const [copiedCmd, setCopiedCmd] = useState<string | null>(null)

  // Add Printer Drawer State (inside Daftar Printer tab)
  const [showAddForm, setShowAddForm] = useState(false)
  const [addConnType, setAddConnType] = useState<ConnectionType>(isNativeAndroid ? 'bluetooth' : 'system')
  const [addName, setAddName] = useState('')
  const [addAgentPrinterName, setAddAgentPrinterName] = useState<string | undefined>(undefined)
  const [addAgentUrl, setAddAgentUrl] = useState<string | undefined>(undefined)
  const [addUseAndroidSystemPrint, setAddUseAndroidSystemPrint] = useState(false)
  const [addLanIp, setAddLanIp] = useState('')
  const [addLanPort, setAddLanPort] = useState('9100')
  const [addPaperSize, setAddPaperSize] = useState<PaperSize>('58mm')
  const [addRoleReceipt, setAddRoleReceipt] = useState(true)
  const [addRoleKitchen, setAddRoleKitchen] = useState(false)
  const [addCategoryIds, setAddCategoryIds] = useState<string[]>([])
  const [showAllBtDevices, setShowAllBtDevices] = useState(false)
  const [selectedAndroidBt, setSelectedAndroidBt] = useState<AndroidPairedPrinter | null>(null)
  const [webBtDevices, setWebBtDevices] = useState<Array<{ id: string; name: string; source: 'web-bt' | 'active' | 'pc-com' }>>([])
  const [selectedWebBt, setSelectedWebBt] = useState<{ id: string; name: string; source: 'web-bt' | 'active' | 'pc-com' } | null>(null)
  const [isScanningWebBt, setIsScanningWebBt] = useState(false)
  const [apkLanPrinters, setApkLanPrinters] = useState<ApkLanPrinterInfo[]>([])
  const [isScanningApkLan, setIsScanningApkLan] = useState(false)
  const [manualPcAgentIp, setManualPcAgentIp] = useState('')
  const [manualPcPrinterName, setManualPcPrinterName] = useState('')
  const [isCheckingRemoteAgent, setIsCheckingRemoteAgent] = useState(false)
  const [remoteAgentMsg, setRemoteAgentMsg] = useState<string | null>(null)
  const [osDetectedPrinters, setOsDetectedPrinters] = useState<Array<{ name: string; isDefault?: boolean }>>([])
  const [isAddingBusy, setIsAddingBusy] = useState(false)
  const [addError, setAddError] = useState<string | null>(null)

  // Card Calibration / Test / Category Expansion State
  const [editingPrinterId, setEditingPrinterId] = useState<string | null>(null)
  const [testingPrinterId, setTestingPrinterId] = useState<string | null>(null)
  const [expandedKitchenId, setExpandedKitchenId] = useState<string | null>(null)
  const [statusFeedback, setStatusFeedback] = useState<{ type: 'ok' | 'err'; msg: string } | null>(null)

  useEffect(() => {
    setSelectedAgentOs(detectClientPcOs())
  }, [])

  const handleCopyCommand = useCallback(async (cmd: string) => {
    try {
      await navigator.clipboard.writeText(cmd)
      setCopiedCmd(cmd)
      setTimeout(() => {
        setCopiedCmd((prev) => (prev === cmd ? null : prev))
      }, 1800)
    } catch {}
  }, [])

  const refreshLocalAgent = useCallback(
    async (showFeedback = false) => {
      if (isNativeAndroid) return
      setIsCheckingAgent(true)
      try {
        const res = await discoverLocalAgentPrinters()
        setAgentOnline(res.connected)
        setAgentPrinters(res.printers)
        if (showFeedback) {
          if (res.connected) {
            setStatusFeedback({
              type: 'ok',
              msg: `Terhubung ke komputer! ${res.printers.length} printer siap dipilih.`
            })
            setShowAgentGuide(false)
          } else {
            setStatusFeedback({
              type: 'err',
              msg: 'Penghubung printer komputer belum aktif. Jalankan file penghubung dulu, atau isi nama printer di bawah.'
            })
          }
        }
      } finally {
        setIsCheckingAgent(false)
      }
    },
    [isNativeAndroid]
  )

  useEffect(() => {
    refreshLocalAgent()
  }, [refreshLocalAgent])

  const extractIpFromPort = (portName?: string): string | null => {
    if (!portName) return null
    const match = portName.match(/\b(\d{1,3}(?:\.\d{1,3}){3})\b/)
    return match ? match[1] : null
  }

  const refreshWebBluetoothDevices = useCallback(async () => {
    if (isNativeAndroid || typeof window === 'undefined') return
    const collected: Array<{ id: string; name: string; source: 'web-bt' | 'active' | 'pc-com' }> = []
    const seen = new Set<string>()

    const addCandidate = (id: string, name: string, source: 'web-bt' | 'active' | 'pc-com') => {
      const cleanName = (name || '').trim()
      if (!cleanName) return
      const key = `${cleanName.toLowerCase()}:::${id}`
      if (seen.has(key)) return
      seen.add(key)
      collected.push({ id: id || cleanName, name: cleanName, source })
    }

    // 1. Authorized Web Bluetooth devices (Chrome/Edge Desktop & Android Web)
    try {
      const navBt = (navigator as Navigator & { bluetooth?: { getDevices?: () => Promise<Array<{ id: string; name?: string }>> } }).bluetooth
      if (navBt && typeof navBt.getDevices === 'function') {
        const devices = await navBt.getDevices()
        for (const d of devices) {
          addCandidate(d.id, d.name || `Bluetooth Printer (${d.id.slice(0, 6)})`, 'web-bt')
        }
      }
    } catch {
      // Ignore if getDevices is blocked or unsupported
    }

    // 2. Currently active/remembered Bluetooth printer in POS
    const activeName = getActiveBluetoothDeviceName()
    const activeId = getActiveBluetoothDeviceId()
    if (activeName) {
      addCandidate(activeId || activeName, activeName, 'active')
    }

    // 3. Bluetooth/COM printers installed on Windows/Mac PC via Local Print Agent
    for (const p of agentPrinters) {
      const port = (p.portName || '').toLowerCase()
      const pName = (p.name || '').toLowerCase()
      if (
        port.includes('bth') ||
        port.includes('bt') ||
        port.includes('com') ||
        pName.includes('bluetooth') ||
        isLikelyPrinterBluetoothDevice(p.name)
      ) {
        addCandidate(p.name, p.name, 'pc-com')
      }
    }

    setWebBtDevices(collected)
  }, [isNativeAndroid, agentPrinters])

  useEffect(() => {
    if (showAddForm && !isNativeAndroid) {
      void refreshWebBluetoothDevices()
    }
  }, [showAddForm, isNativeAndroid, refreshWebBluetoothDevices])

  // Auto-detect WiFi/LAN printers in APK when user opens LAN connection tab
  useEffect(() => {
    if (!showAddForm || addConnType !== 'lan' || !isNativeAndroid || !hasNativeApkLanBridge()) return
    let cancelled = false
    setIsScanningApkLan(true)
    const timer = setTimeout(async () => {
      try {
        const found = await scanApkLanPrinters()
        if (!cancelled) setApkLanPrinters(found)
      } finally {
        if (!cancelled) setIsScanningApkLan(false)
      }
    }, 60)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [showAddForm, addConnType, isNativeAndroid])

  const filteredAndroidBt = useMemo(() => {
    if (showAllBtDevices) return androidPairedList
    return androidPairedList.filter((d) => isLikelyPrinterBluetoothDevice(d.name))
  }, [androidPairedList, showAllBtDevices])

  const openAddPanel = async () => {
    setAddError(null)
    setAddName('')
    setAddAgentPrinterName(undefined)
    setAddAgentUrl(undefined)
    setAddUseAndroidSystemPrint(false)
    setAddLanIp('')
    setAddLanPort('9100')
    setManualPcAgentIp('')
    setManualPcPrinterName('')
    setRemoteAgentMsg(null)
    setSelectedAndroidBt(null)
    setSelectedWebBt(null)
    setAddRoleReceipt(printers.length === 0)
    setAddRoleKitchen(false)
    setAddCategoryIds([])
    setShowAddForm(true)

    if (isNativeAndroid) {
      onRefreshAndroidPaired()
    } else {
      await refreshLocalAgent()
      void refreshWebBluetoothDevices()
      const scan = await getSystemPrinters()
      if (scan.supported && scan.printers.length > 0) {
        setOsDetectedPrinters(scan.printers)
      } else {
        setOsDetectedPrinters([])
      }
    }
  }

  /**
   * Moka POS style: automatically upserts a Production Station for this printer
   * and maps the selected product categories to it (no separate station wizard required).
   */
  const syncPrinterKitchenCategories = async (
    printer: DevicePrinterEntry,
    enabled: boolean,
    categoryIds: string[]
  ) => {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (businessId) headers['x-business-id'] = businessId

    const existingStation = modularStations.find(
      (st) => st.printer_name === printer.name || printer.roles.stationIds.includes(st.id)
    )

    if (!enabled) {
      if (existingStation) {
        try {
          await fetch('/api/pos/stations', {
            method: 'POST',
            headers,
            body: JSON.stringify({
              action: 'save',
              id: existingStation.id,
              name: existingStation.name,
              code: existingStation.code,
              icon: existingStation.icon,
              paper_size: existingStation.paper_size || '58mm',
              printer_connection_type: 'same_as_cashier',
              printer_name: null,
              category_ids: []
            })
          })
          onStationsChanged()
        } catch {}
      }
      return
    }

    const conn = printer.connectionType === 'pdf' ? 'system' : printer.connectionType
    try {
      const res = await fetch('/api/pos/stations', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          action: 'save',
          id: existingStation?.id,
          name: existingStation?.name || printer.name,
          code: existingStation?.code || printer.name.slice(0, 6).toUpperCase().replace(/[^A-Z0-9]/g, ''),
          icon: existingStation?.icon || '🍳',
          paper_size: printer.paperSize,
          printer_connection_type: conn,
          printer_name: printer.name,
          category_ids: categoryIds
        })
      })
      const data = await res.json().catch(() => null)
      if (res.ok && data?.station?.id) {
        const nextList = printers.map((p) =>
          p.id === printer.id
            ? {
                ...p,
                roles: {
                  ...p.roles,
                  kitchenTicket: true,
                  categoryIds,
                  stationIds: Array.from(new Set([...(p.roles.stationIds || []), data.station.id]))
                }
              }
            : p
        )
        onUpdatePrinters(nextList)
      }
      onStationsChanged()
    } catch {
      // Non-blocking sync
    }
  }

  const handleAddPrinterSubmit = async () => {
    setAddError(null)
    const cleanPort = parseInt(addLanPort, 10) || 9100

    if (addConnType === 'bluetooth') {
      if (isNativeAndroid) {
        if (!selectedAndroidBt) {
          setAddError('Pilih salah satu printer Bluetooth dari daftar di atas.')
          return
        }
        selectAndroidPairedPrinter(selectedAndroidBt)
        const entry: DevicePrinterEntry = {
          id: `prt-${Date.now().toString(36)}`,
          name: selectedAndroidBt.name,
          connectionType: 'bluetooth',
          address: selectedAndroidBt.address,
          paperSize: addPaperSize,
          paperAlignment: 'auto',
          paperOffsetMm: 0,
          paperTopOffsetMm: 0,
          roles: {
            receipt: addRoleReceipt,
            kitchenTicket: addRoleKitchen,
            categoryIds: addCategoryIds,
            stationIds: []
          },
          deviceId,
          deviceLabel: platformLabel,
          isDefaultCashier: addRoleReceipt,
          createdAt: Date.now()
        }
        saveNewPrinterEntry(entry)
        return
      }

      if (selectedWebBt) {
        const entry: DevicePrinterEntry = {
          id: `prt-${Date.now().toString(36)}`,
          name: addName.trim() || selectedWebBt.name,
          connectionType: selectedWebBt.source === 'pc-com' ? 'system' : 'bluetooth',
          address: selectedWebBt.source === 'pc-com' ? `PC Bluetooth: ${selectedWebBt.name}` : selectedWebBt.id,
          agentPrinterName: selectedWebBt.source === 'pc-com' ? selectedWebBt.name : undefined,
          paperSize: addPaperSize,
          paperAlignment: 'auto',
          paperOffsetMm: 0,
          paperTopOffsetMm: 0,
          roles: {
            receipt: addRoleReceipt,
            kitchenTicket: addRoleKitchen,
            categoryIds: addCategoryIds,
            stationIds: []
          },
          deviceId,
          deviceLabel: platformLabel,
          isDefaultCashier: addRoleReceipt,
          createdAt: Date.now()
        }
        saveNewPrinterEntry(entry)
        return
      }

      if (!isWebBluetoothSupported()) {
        setAddError('Web Bluetooth tidak didukung di browser ini. Gunakan Google Chrome / Edge atau sambungkan via USB / LAN.')
        return
      }
      setIsAddingBusy(true)
      try {
        const res = await requestAndConnectBluetoothPrinter()
        if (!res.success || !res.deviceName) {
          setAddError(res.error || 'Pairing Bluetooth dibatalkan atau gagal.')
          return
        }
        const entry: DevicePrinterEntry = {
          id: `prt-${Date.now().toString(36)}`,
          name: res.deviceName,
          connectionType: 'bluetooth',
          address: res.deviceId || res.deviceName,
          paperSize: addPaperSize,
          paperAlignment: 'auto',
          paperOffsetMm: 0,
          paperTopOffsetMm: 0,
          roles: {
            receipt: addRoleReceipt,
            kitchenTicket: addRoleKitchen,
            categoryIds: addCategoryIds,
            stationIds: []
          },
          deviceId,
          deviceLabel: platformLabel,
          isDefaultCashier: addRoleReceipt,
          createdAt: Date.now()
        }
        saveNewPrinterEntry(entry)
      } finally {
        setIsAddingBusy(false)
      }
      return
    }

    if (addConnType === 'lan') {
      if (addAgentUrl && addAgentPrinterName) {
        const entry: DevicePrinterEntry = {
          id: `prt-${Date.now().toString(36)}`,
          name: addName.trim() || addAgentPrinterName,
          connectionType: 'lan',
          address: `PC WiFi: ${addAgentPrinterName}`,
          agentPrinterName: addAgentPrinterName,
          agentUrl: addAgentUrl,
          paperSize: addPaperSize,
          paperAlignment: 'auto',
          paperOffsetMm: 0,
          paperTopOffsetMm: 0,
          roles: {
            receipt: addRoleReceipt,
            kitchenTicket: addRoleKitchen,
            categoryIds: addCategoryIds,
            stationIds: []
          },
          deviceId,
          deviceLabel: platformLabel,
          isDefaultCashier: addRoleReceipt,
          createdAt: Date.now()
        }
        saveNewPrinterEntry(entry)
        return
      }

      const ip = addLanIp.trim()
      if (!ip) {
        setAddError('Alamat IP printer WiFi/LAN wajib diisi (atau pilih printer terdeteksi di atas).')
        return
      }
      const entry: DevicePrinterEntry = {
        id: `prt-${Date.now().toString(36)}`,
        name: addName.trim() || `Printer LAN (${ip})`,
        connectionType: 'lan',
        address: `${ip}:${cleanPort}`,
        lanIp: ip,
        lanPort: cleanPort,
        paperSize: addPaperSize,
        paperAlignment: 'auto',
        paperOffsetMm: 0,
        paperTopOffsetMm: 0,
        roles: {
          receipt: addRoleReceipt,
          kitchenTicket: addRoleKitchen,
          categoryIds: addCategoryIds,
          stationIds: []
        },
        deviceId,
        deviceLabel: platformLabel,
        isDefaultCashier: addRoleReceipt,
        createdAt: Date.now()
      }
      saveNewPrinterEntry(entry)
      return
    }

    // System / OS / USB / Android Print Service
    const useSysApk = isNativeAndroid || addUseAndroidSystemPrint
    const labelName =
      addName.trim() ||
      addAgentPrinterName ||
      (useSysApk ? 'Printer Sistem / Sharing Android' : 'Printer Sistem (OS / USB)')
    const entry: DevicePrinterEntry = {
      id: `prt-${Date.now().toString(36)}`,
      name: labelName,
      connectionType: 'system',
      address: useSysApk
        ? 'Android Print Service (Sharing/Mopria)'
        : addAgentPrinterName
        ? `PC Agent: ${addAgentPrinterName}`
        : 'Driver OS / USB',
      agentPrinterName: addAgentPrinterName,
      useAndroidSystemPrint: useSysApk ? true : undefined,
      paperSize: addPaperSize,
      paperAlignment: 'auto',
      paperOffsetMm: 0,
      paperTopOffsetMm: 0,
      roles: {
        receipt: addRoleReceipt,
        kitchenTicket: addRoleKitchen,
        categoryIds: addCategoryIds,
        stationIds: []
      },
      deviceId,
      deviceLabel: platformLabel,
      isDefaultCashier: addRoleReceipt,
      createdAt: Date.now()
    }
    saveNewPrinterEntry(entry)
  }

  const saveNewPrinterEntry = (entry: DevicePrinterEntry) => {
    const updated = printers.map((p) =>
      entry.roles.receipt ? { ...p, roles: { ...p.roles, receipt: false }, isDefaultCashier: false } : p
    )
    const nextList = [...updated, entry]
    onUpdatePrinters(nextList)
    if (entry.roles.receipt) {
      onActivateCashierPrinter(entry)
    }
    if (entry.roles.kitchenTicket) {
      void syncPrinterKitchenCategories(entry, true, entry.roles.categoryIds || [])
    }
    setShowAddForm(false)
    setStatusFeedback({ type: 'ok', msg: `Printer "${entry.name}" ditambahkan untuk perangkat ini.` })
  }

  const handleToggleReceiptRole = (printer: DevicePrinterEntry) => {
    if (printer.connectionType === 'bluetooth' && isNativeAndroid && printer.address) {
      selectAndroidPairedPrinter({ name: printer.name, address: printer.address })
    }
    const nextList = printers.map((p) => ({
      ...p,
      roles: { ...p.roles, receipt: p.id === printer.id },
      isDefaultCashier: p.id === printer.id
    }))
    onUpdatePrinters(nextList)
    onActivateCashierPrinter({ ...printer, roles: { ...printer.roles, receipt: true }, isDefaultCashier: true })
    setStatusFeedback({ type: 'ok', msg: `"${printer.name}" diaktifkan sebagai printer Struk Belanja.` })
  }

  const handleToggleKitchenRole = (printer: DevicePrinterEntry) => {
    const nextEnabled = !printer.roles.kitchenTicket
    const currentCats = printer.roles.categoryIds || []
    const nextList = printers.map((p) =>
      p.id === printer.id ? { ...p, roles: { ...p.roles, kitchenTicket: nextEnabled } } : p
    )
    onUpdatePrinters(nextList)
    if (nextEnabled) {
      setExpandedKitchenId(printer.id)
    }
    void syncPrinterKitchenCategories(printer, nextEnabled, currentCats)
  }

  const handleTogglePrinterCategory = (printer: DevicePrinterEntry, categoryId: string) => {
    const prevCats = printer.roles.categoryIds || []
    const isAdding = !prevCats.includes(categoryId)
    const nextCats = isAdding
      ? [...prevCats, categoryId]
      : prevCats.filter((id) => id !== categoryId)

    // Ensure a category belongs to at most 1 station printer in local UI state
    const nextList = printers.map((p) => {
      if (p.id === printer.id) {
        return { ...p, roles: { ...p.roles, kitchenTicket: true, categoryIds: nextCats } }
      }
      if (isAdding && p.roles.categoryIds?.includes(categoryId)) {
        return {
          ...p,
          roles: {
            ...p.roles,
            categoryIds: p.roles.categoryIds.filter((id) => id !== categoryId)
          }
        }
      }
      return p
    })
    onUpdatePrinters(nextList)
    void syncPrinterKitchenCategories(printer, true, nextCats)
  }

  const handleUpdateCalibration = (printerId: string, patch: Partial<DevicePrinterEntry>) => {
    const nextList = printers.map((p) => (p.id === printerId ? { ...p, ...patch } : p))
    onUpdatePrinters(nextList)
    const target = nextList.find((p) => p.id === printerId)
    if (target && target.roles.receipt) {
      onActivateCashierPrinter(target)
    }
  }

  const handleDeletePrinter = (printerId: string) => {
    const target = printers.find((p) => p.id === printerId)
    if (!target) return
    if (printers.length <= 1) {
      setStatusFeedback({ type: 'err', msg: 'Minimal harus ada 1 printer terdaftar pada perangkat.' })
      return
    }
    const remaining = printers.filter((p) => p.id !== printerId)
    if (target.roles.receipt && remaining.length > 0) {
      remaining[0] = {
        ...remaining[0],
        roles: { ...remaining[0].roles, receipt: true },
        isDefaultCashier: true
      }
      onActivateCashierPrinter(remaining[0])
    }
    onUpdatePrinters(remaining)
    setStatusFeedback({ type: 'ok', msg: `Printer "${target.name}" dihapus dari perangkat ini.` })
  }

  const handleTestPrint = async (printer: DevicePrinterEntry) => {
    setTestingPrinterId(printer.id)
    setStatusFeedback(null)
    try {
      if (printer.connectionType === 'bluetooth' && isNativeAndroid && printer.address) {
        selectAndroidPairedPrinter({ name: printer.name, address: printer.address })
      }
      const testReceipt: ReceiptData = {
        ...sampleReceipt,
        paperSize: printer.paperSize,
        paperAlignment: printer.paperAlignment || 'auto',
        paperOffsetMm: printer.paperOffsetMm ?? 0,
        paperTopOffsetMm: printer.paperTopOffsetMm ?? 0,
        agentPrinterName: printer.agentPrinterName,
        agentUrl: printer.agentUrl,
        useAndroidSystemPrint: printer.useAndroidSystemPrint,
        lanIp: printer.lanIp,
        lanPort: printer.lanPort,
        note: `TEST PRINT — ${printer.name} (${printer.paperSize})`
      }

      let res
      if (printer.connectionType === 'bluetooth') {
        const payload = encodeReceiptToEscPos(testReceipt, printer.paperSize)
        res = await sendBluetoothRawBytes(payload, printer.address || undefined, printer.name)
      } else {
        const adapter = getPrinterAdapter(printer.connectionType)
        res = await adapter.print(testReceipt, printer.paperSize)
      }

      if (res.success) {
        setStatusFeedback({ type: 'ok', msg: `✓ Uji cetak berhasil dikirim ke "${printer.name}".` })
      } else {
        setStatusFeedback({ type: 'err', msg: res.message || `Gagal uji cetak ke "${printer.name}".` })
      }
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : 'Gagal menjalankan uji cetak.'
      setStatusFeedback({ type: 'err', msg })
    } finally {
      setTestingPrinterId(null)
    }
  }

  const connBadge = (conn: ConnectionType) => {
    if (conn === 'bluetooth') return 'bg-blue-50 text-blue-700 border-blue-200'
    if (conn === 'lan') return 'bg-emerald-50 text-emerald-700 border-emerald-200'
    return 'bg-slate-100 text-slate-700 border-slate-200'
  }

  const connLabel = (conn: ConnectionType) => {
    if (conn === 'bluetooth') return 'Bluetooth'
    if (conn === 'lan') return 'WiFi / LAN'
    return 'OS / USB'
  }

  return (
    <div className="space-y-4">
      {/* Top Device Context, Local Agent Status & + Tambah Printer Bar */}
      <div className="bg-white border border-slate-200 rounded-xl p-4 flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-sm font-bold text-slate-900">Printer di Perangkat Ini</h3>
            <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-slate-100 text-slate-600 border border-slate-200">
              {platformLabel}
            </span>
            {!isNativeAndroid && (
              <button
                type="button"
                onClick={() => (agentOnline ? refreshLocalAgent() : setShowAgentGuide((v) => !v))}
                className={`text-[11px] font-semibold px-2.5 py-0.5 rounded-full border cursor-pointer ${
                  agentOnline
                    ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                    : 'bg-slate-50 text-slate-600 border-slate-200 hover:bg-slate-100'
                }`}
              >
                {isCheckingAgent
                  ? 'Memeriksa printer komputer...'
                  : agentOnline
                  ? `Agent Aktif (${agentPrinters.length} printer)`
                  : 'Hubungkan Printer Komputer'}
              </button>
            )}
          </div>
          <p className="text-xs text-slate-500 mt-1">
            Alur Moka POS: Tambah printer, centang tugasnya (Struk Kasir / Tiket Dapur &amp; Bar), lalu uji cetak.
          </p>
        </div>

        <button
          type="button"
          onClick={() => (showAddForm ? setShowAddForm(false) : openAddPanel())}
          className="w-full sm:w-auto min-h-[40px] px-4 py-2 rounded-lg text-xs font-semibold bg-blue-600 hover:bg-blue-700 text-white transition-colors cursor-pointer shrink-0 shadow-2xs"
        >
          {showAddForm ? 'Tutup Form' : '+ Tambah Printer'}
        </button>
      </div>

      {/* Collapsible PC Local Print Agent Guide (OS-aware: Ubuntu/Linux, Windows, macOS) */}
      {showAgentGuide && (
        <div className="bg-amber-50 border border-amber-200 rounded-xl p-3.5 text-xs text-amber-950 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="font-bold text-amber-900">
              Penghubung Printer Komputer (USB / Sharing WiFi — 100% Silent)
            </div>
            <button
              type="button"
              onClick={() => setShowAgentGuide(false)}
              className="text-[11px] font-semibold text-amber-800 hover:underline cursor-pointer"
            >
              Tutup
            </button>
          </div>

          <p className="text-[11px] text-amber-900/90">
            Cukup jalankan <strong>1 kali saja</strong> di komputer tempat printer USB/OS terpasang. Agent otomatis berjalan terus di background (terminal boleh ditutup &amp; aktif kembali saat PC restart), mendukung <strong>Thermal/Dot-Matrix</strong> maupun <strong>Printer A4 Laser/Inkjet</strong> secara silent:
          </p>

          {/* OS Selector Pills */}
          <div className="flex flex-wrap items-center gap-1.5">
            {(
              [
                { id: 'linux', label: 'Ubuntu / Linux' },
                { id: 'windows', label: 'Windows' },
                { id: 'macos', label: 'macOS' }
              ] as Array<{ id: AgentOsKey; label: string }>
            ).map((osOpt) => (
              <button
                key={osOpt.id}
                type="button"
                onClick={() => setSelectedAgentOs(osOpt.id)}
                className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold border cursor-pointer transition-colors ${
                  selectedAgentOs === osOpt.id
                    ? 'bg-amber-900 text-white border-amber-900'
                    : 'bg-white text-amber-900 border-amber-300 hover:bg-amber-100'
                }`}
              >
                {osOpt.label}
              </button>
            ))}
          </div>

          {/* Primary OS-Specific Download Button + Core Script Fallback */}
          <div className="flex flex-wrap items-center gap-2">
            {selectedAgentOs === 'linux' && (
              <a
                href="/downloads/shapeup-print-agent-ubuntu.sh"
                download="shapeup-print-agent-ubuntu.sh"
                className="px-3 py-1.5 rounded-lg bg-amber-800 hover:bg-amber-900 text-white text-[11px] font-semibold shadow-2xs"
              >
                ⬇ Unduh untuk Ubuntu / Linux (.sh)
              </a>
            )}
            {selectedAgentOs === 'windows' && (
              <a
                href="/downloads/shapeup-print-agent-windows.bat"
                download="shapeup-print-agent-windows.bat"
                className="px-3 py-1.5 rounded-lg bg-amber-800 hover:bg-amber-900 text-white text-[11px] font-semibold shadow-2xs"
              >
                ⬇ Unduh untuk Windows (.bat)
              </a>
            )}
            {selectedAgentOs === 'macos' && (
              <a
                href="/downloads/shapeup-print-agent-mac.command"
                download="shapeup-print-agent-mac.command"
                className="px-3 py-1.5 rounded-lg bg-amber-800 hover:bg-amber-900 text-white text-[11px] font-semibold shadow-2xs"
              >
                ⬇ Unduh untuk macOS (.command)
              </a>
            )}
            <a
              href="/downloads/shapeup-print-agent.mjs"
              download="shapeup-print-agent.mjs"
              className="px-2.5 py-1.5 rounded-lg bg-white border border-amber-300 text-amber-900 text-[11px] font-semibold hover:bg-amber-100"
            >
              ⬇ File Inti (.mjs lintas OS)
            </a>
            {!isNativeAndroid && (
              <button
                type="button"
                disabled={isCheckingAgent}
                onClick={() => refreshLocalAgent(true)}
                className="px-2.5 py-1.5 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-[11px] font-semibold cursor-pointer disabled:opacity-50"
              >
                {isCheckingAgent ? 'Memeriksa...' : 'Cek Ulang Koneksi'}
              </button>
            )}
          </div>

          {/* OS-Specific Usage Guide + 1-Click Copy Commands */}
          {selectedAgentOs === 'linux' && (
            <div className="bg-white/90 border border-amber-200 rounded-lg p-2.5 space-y-2 text-[11px] text-slate-800">
              <div className="font-bold text-amber-950">Cara Pakai di Ubuntu / Linux:</div>
              <ol className="list-decimal pl-4 space-y-1.5">
                <li>
                  Pastikan printer USB/LAN sudah terpasang di <strong>Settings → Printers</strong> dan <strong>Node.js</strong> sudah terinstall.
                </li>
                <li>
                  Buka Terminal di folder <code>Downloads</code> lalu jalankan (cukup 1 kali; service background otomatis aktif):
                  <div className="mt-1 flex items-center gap-1.5">
                    <code className="flex-1 bg-slate-900 text-emerald-300 px-2 py-1 rounded font-mono text-[10px] overflow-x-auto">
                      chmod +x shapeup-print-agent-ubuntu.sh &amp;&amp; ./shapeup-print-agent-ubuntu.sh
                    </code>
                    <button
                      type="button"
                      onClick={() =>
                        handleCopyCommand('chmod +x shapeup-print-agent-ubuntu.sh && ./shapeup-print-agent-ubuntu.sh')
                      }
                      className="px-2 py-1 rounded bg-slate-200 hover:bg-slate-300 text-slate-800 text-[10px] font-semibold shrink-0 cursor-pointer"
                    >
                      {copiedCmd === 'chmod +x shapeup-print-agent-ubuntu.sh && ./shapeup-print-agent-ubuntu.sh'
                        ? 'Tersalin!'
                        : 'Salin'}
                    </button>
                  </div>
                </li>
                <li>
                  Jika Tablet/HP APK ingin mencetak lewat WiFi dan Firewall Ubuntu (UFW) aktif, izinkan port <code>19191</code>:
                  <div className="mt-1 flex items-center gap-1.5">
                    <code className="flex-1 bg-slate-900 text-emerald-300 px-2 py-1 rounded font-mono text-[10px] overflow-x-auto">
                      sudo ufw allow 19191/tcp
                    </code>
                    <button
                      type="button"
                      onClick={() => handleCopyCommand('sudo ufw allow 19191/tcp')}
                      className="px-2 py-1 rounded bg-slate-200 hover:bg-slate-300 text-slate-800 text-[10px] font-semibold shrink-0 cursor-pointer"
                    >
                      {copiedCmd === 'sudo ufw allow 19191/tcp' ? 'Tersalin!' : 'Salin'}
                    </button>
                  </div>
                </li>
              </ol>
            </div>
          )}

          {selectedAgentOs === 'windows' && (
            <div className="bg-white/90 border border-amber-200 rounded-lg p-2.5 space-y-1.5 text-[11px] text-slate-800">
              <div className="font-bold text-amber-950">Cara Pakai di Windows:</div>
              <ol className="list-decimal pl-4 space-y-1">
                <li>
                  Pastikan <strong>Node.js LTS</strong> sudah terinstall di PC Windows.
                </li>
                <li>
                  Klik ganda file <code>shapeup-print-agent-windows.bat</code> yang sudah diunduh (cukup 1 kali; otomatis terpasang di background Windows Startup). Jika muncul Windows Firewall, klik <strong>Allow access</strong> agar Tablet/HP APK bisa konek via WiFi.
                </li>
                <li>
                  Catat alamat IP WiFi yang tampil di jendela terminal (mis. <code>http://192.168.1.10:19191</code>) bila ingin dipakai dari Tablet/HP APK.
                </li>
              </ol>
            </div>
          )}

          {selectedAgentOs === 'macos' && (
            <div className="bg-white/90 border border-amber-200 rounded-lg p-2.5 space-y-2 text-[11px] text-slate-800">
              <div className="font-bold text-amber-950">Cara Pakai di macOS:</div>
              <ol className="list-decimal pl-4 space-y-1.5">
                <li>
                  Pastikan printer sudah terpasang di <strong>System Settings → Printers &amp; Scanners</strong> dan <strong>Node.js</strong> sudah terinstall.
                </li>
                <li>
                  Buka Terminal di folder <code>Downloads</code> lalu jalankan (cukup 1 kali; LaunchAgent otomatis aktif di background):
                  <div className="mt-1 flex items-center gap-1.5">
                    <code className="flex-1 bg-slate-900 text-emerald-300 px-2 py-1 rounded font-mono text-[10px] overflow-x-auto">
                      chmod +x shapeup-print-agent-mac.command &amp;&amp; ./shapeup-print-agent-mac.command
                    </code>
                    <button
                      type="button"
                      onClick={() =>
                        handleCopyCommand('chmod +x shapeup-print-agent-mac.command && ./shapeup-print-agent-mac.command')
                      }
                      className="px-2 py-1 rounded bg-slate-200 hover:bg-slate-300 text-slate-800 text-[10px] font-semibold shrink-0 cursor-pointer"
                    >
                      {copiedCmd === 'chmod +x shapeup-print-agent-mac.command && ./shapeup-print-agent-mac.command'
                        ? 'Tersalin!'
                        : 'Salin'}
                    </button>
                  </div>
                </li>
              </ol>
            </div>
          )}

          <p className="text-[11px] text-amber-800/90">
            {isNativeAndroid
              ? 'Setelah Print Agent aktif di PC (Ubuntu / Windows / Mac), kembali ke Tablet/HP ini lalu ketuk "Pindai Printer WiFi/LAN" di menu WiFi / LAN / PC Sharing.'
              : 'Tanpa penghubung pun, Anda tetap bisa langsung menambahkan printer di bawah dan mencetak lewat dialog browser.'}
          </p>
        </div>
      )}

      {statusFeedback && (
        <div
          className={`px-3 py-2 rounded-lg text-xs font-medium border ${
            statusFeedback.type === 'ok'
              ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
              : 'bg-rose-50 text-rose-800 border-rose-200'
          }`}
        >
          {statusFeedback.msg}
        </div>
      )}

      {/* Inline "+ Tambah Printer" Panel */}
      {showAddForm && (
        <div className="bg-slate-50 border border-slate-200 rounded-xl p-4 space-y-4">
          <div className="text-xs font-bold text-gray-900 uppercase tracking-wider">
            Tambah Printer Baru
          </div>

          {/* Connection Type Selector */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
            {(
              (isNativeAndroid
                ? [
                    { id: 'bluetooth', label: 'Bluetooth', desc: 'Thermal portable • 100% Silent' },
                    { id: 'lan', label: 'WiFi / LAN / PC Sharing', desc: 'Thermal LAN 9100 & PC WiFi • 100% Silent' },
                    { id: 'system', label: 'Printer Sistem / Sharing', desc: 'Mopria / IPP • Muncul dialog Android' }
                  ]
                : [
                    { id: 'system', label: 'Kabel USB / Komputer', desc: agentOnline ? `${agentPrinters.length} printer tersedia` : 'Printer terpasang di PC' },
                    { id: 'bluetooth', label: 'Bluetooth', desc: 'Printer thermal portable' },
                    { id: 'lan', label: 'WiFi / Kabel LAN', desc: 'Printer jaringan (IP)' }
                  ]) as Array<{ id: ConnectionType; label: string; desc: string }>
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => {
                  setAddConnType(opt.id)
                  setAddError(null)
                }}
                className={`p-3 min-h-[48px] rounded-lg border text-left transition-all cursor-pointer ${
                  addConnType === opt.id
                    ? 'bg-blue-50/60 border-blue-600 ring-1 ring-blue-600'
                    : 'bg-white border-slate-200 hover:bg-slate-50'
                }`}
              >
                <div className="text-xs font-bold text-slate-900">{opt.label}</div>
                <div className="text-[11px] text-slate-500">{opt.desc}</div>
              </button>
            ))}
          </div>

          {/* Connection-Specific Inputs */}
          {addConnType === 'bluetooth' && (
            <div className="space-y-2.5 bg-white p-3 rounded-lg border border-gray-200">
              {isNativeAndroid ? (
                <>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-gray-800">
                      Pilih Printer Bluetooth Ter-pair ({filteredAndroidBt.length})
                    </span>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={onRefreshAndroidPaired}
                        className="text-[11px] font-semibold text-blue-600 hover:underline cursor-pointer"
                      >
                        Muat Ulang
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          (window as Window & { AndroidPrinter?: { openBluetoothSettings?: () => void } }).AndroidPrinter?.openBluetoothSettings?.()
                        }
                        className="text-[11px] font-semibold text-gray-600 hover:underline cursor-pointer"
                      >
                        Pengaturan BT
                      </button>
                    </div>
                  </div>

                  {filteredAndroidBt.length === 0 ? (
                    <p className="text-xs text-gray-500 py-2">
                      {androidPairedList.length === 0
                        ? 'Belum ada perangkat Bluetooth ter-pair di Android.'
                        : 'Tidak ada perangkat yang terdeteksi sebagai printer. Aktifkan opsi tampilkan semua di bawah.'}
                    </p>
                  ) : (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 max-h-40 overflow-y-auto">
                      {filteredAndroidBt.map((d) => {
                        const active = selectedAndroidBt?.address === d.address
                        return (
                          <button
                            key={d.address}
                            type="button"
                            onClick={() => setSelectedAndroidBt(d)}
                            className={`p-2 rounded-lg border text-left text-xs cursor-pointer ${
                              active
                                ? 'border-blue-600 bg-blue-50 text-blue-900 font-bold'
                                : 'border-gray-200 hover:bg-gray-50 text-gray-800'
                            }`}
                          >
                            <div className="truncate">{d.name}</div>
                            <div className="text-[10px] text-gray-500 font-mono">{d.address}</div>
                          </button>
                        )
                      })}
                    </div>
                  )}

                  {androidPairedList.length > 0 && (
                    <label className="flex items-center gap-2 text-[11px] text-gray-600 cursor-pointer pt-1">
                      <input
                        type="checkbox"
                        checked={showAllBtDevices}
                        onChange={(e) => setShowAllBtDevices(e.target.checked)}
                        className="rounded border-gray-300"
                      />
                      Tampilkan semua perangkat Bluetooth (termasuk non-printer)
                    </label>
                  )}
                </>
              ) : (
                <div className="space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-slate-800">
                      Printer Bluetooth Terdeteksi ({webBtDevices.length})
                    </span>
                    <button
                      type="button"
                      disabled={isScanningWebBt}
                      onClick={async () => {
                        if (!isWebBluetoothSupported()) {
                          setAddError('Web Bluetooth tidak didukung di browser ini. Gunakan Google Chrome / Edge.')
                          return
                        }
                        setIsScanningWebBt(true)
                        setAddError(null)
                        try {
                          const res = await requestAndConnectBluetoothPrinter()
                          if (res.success && res.deviceName) {
                            const picked = {
                              id: res.deviceId || res.deviceName,
                              name: res.deviceName,
                              source: 'web-bt' as const
                            }
                            setSelectedWebBt(picked)
                            if (!addName.trim()) setAddName(res.deviceName)
                            await refreshWebBluetoothDevices()
                          } else if (res.error) {
                            setAddError(res.error)
                          }
                        } finally {
                          setIsScanningWebBt(false)
                        }
                      }}
                      className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-blue-600 hover:bg-blue-700 text-white cursor-pointer disabled:opacity-50"
                    >
                      {isScanningWebBt ? 'Mencari...' : 'Cari & Hubungkan Bluetooth'}
                    </button>
                  </div>

                  {webBtDevices.length > 0 ? (
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 max-h-44 overflow-y-auto">
                      {webBtDevices.map((d) => {
                        const active = selectedWebBt?.id === d.id && selectedWebBt?.name === d.name
                        return (
                          <button
                            key={`${d.source}-${d.id}-${d.name}`}
                            type="button"
                            onClick={() => {
                              setSelectedWebBt(d)
                              setAddName(d.name)
                            }}
                            className={`p-2.5 rounded-lg border text-left text-xs cursor-pointer ${
                              active
                                ? 'border-blue-600 bg-blue-50 text-blue-900 font-bold'
                                : 'border-slate-200 hover:bg-slate-50 text-slate-800'
                            }`}
                          >
                            <div className="truncate">{d.name}</div>
                            <div className="text-[10px] text-slate-500 mt-0.5">
                              {d.source === 'pc-com'
                                ? 'Bluetooth / COM Terpasang di PC'
                                : d.source === 'active'
                                ? 'Terhubung di Browser Ini'
                                : 'Pernah Diizinkan di Chrome'}
                            </div>
                          </button>
                        )
                      })}
                    </div>
                  ) : (
                    <p className="text-xs text-slate-500 py-1">
                      Belum ada printer Bluetooth yang tersambung di browser ini. Klik <strong>Cari &amp; Hubungkan Bluetooth</strong> di atas untuk memindai perangkat sekitar.
                    </p>
                  )}
                </div>
              )}
            </div>
          )}

          {addConnType === 'lan' && (
            <div className="space-y-3 bg-white p-3 rounded-lg border border-slate-200">
              {isNativeAndroid ? (
                <div className="space-y-2 pb-2 border-b border-slate-100">
                  {hasNativeApkLanBridge() ? (
                    <>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="text-xs font-semibold text-slate-800">
                          Printer WiFi / LAN Terdeteksi ({apkLanPrinters.length})
                        </span>
                        <button
                          type="button"
                          disabled={isScanningApkLan}
                          onClick={async () => {
                            setIsScanningApkLan(true)
                            try {
                              const found = await scanApkLanPrinters()
                              setApkLanPrinters(found)
                            } finally {
                              setIsScanningApkLan(false)
                            }
                          }}
                          className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-blue-600 hover:bg-blue-700 text-white cursor-pointer disabled:opacity-50"
                        >
                          {isScanningApkLan ? 'Memindai WiFi...' : 'Pindai Printer WiFi/LAN'}
                        </button>
                      </div>
                      {apkLanPrinters.length > 0 ? (
                        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 max-h-48 overflow-y-auto">
                          {apkLanPrinters.map((p) => {
                            const isPcAgent = p.kind === 'pc-agent' && Boolean(p.agentUrl)
                            const isMdnsIpp = p.kind === 'mdns-ipp'
                            const active = isPcAgent
                              ? addAgentUrl === p.agentUrl && addAgentPrinterName === p.name
                              : addLanIp === p.ip && !addAgentUrl
                            const kindBadge = isPcAgent
                              ? { text: 'PC Sharing (Silent)', cls: 'bg-emerald-100 text-emerald-800' }
                              : isMdnsIpp
                              ? { text: 'WiFi / IPP (Android Print)', cls: 'bg-indigo-100 text-indigo-800' }
                              : { text: 'Thermal LAN 9100 (Silent)', cls: 'bg-blue-100 text-blue-800' }
                            return (
                              <button
                                key={`${p.kind || 'lan'}-${p.ip}:${p.port}-${p.name || ''}`}
                                type="button"
                                onClick={() => {
                                  if (isPcAgent && p.agentUrl) {
                                    setAddAgentUrl(p.agentUrl)
                                    setAddAgentPrinterName(p.name)
                                    setAddLanIp('')
                                    setAddUseAndroidSystemPrint(false)
                                    setAddName(p.name || `PC Printer (${p.ip})`)
                                  } else if (isMdnsIpp) {
                                    setAddAgentUrl(undefined)
                                    setAddAgentPrinterName(undefined)
                                    setAddLanIp('')
                                    setAddUseAndroidSystemPrint(true)
                                    setAddName(p.name || `Printer Sharing (${p.ip})`)
                                    setAddConnType('system')
                                  } else {
                                    setAddAgentUrl(undefined)
                                    setAddAgentPrinterName(undefined)
                                    setAddUseAndroidSystemPrint(false)
                                    setAddLanIp(p.ip)
                                    setAddLanPort(String(p.port || 9100))
                                    setAddName(p.name || `Printer LAN (${p.ip})`)
                                  }
                                }}
                                className={`p-2.5 rounded-lg border text-left text-xs cursor-pointer space-y-1 ${
                                  active
                                    ? 'bg-blue-50 border-blue-600 text-blue-900 font-semibold'
                                    : 'bg-slate-50 border-slate-200 hover:bg-slate-100 text-slate-800'
                                }`}
                              >
                                <div className="flex items-center justify-between gap-1.5">
                                  <span className="truncate font-semibold">{p.name || `Printer LAN (${p.ip})`}</span>
                                  <span className={`text-[9px] font-bold px-1.5 py-0.5 rounded shrink-0 ${kindBadge.cls}`}>
                                    {kindBadge.text}
                                  </span>
                                </div>
                                <div className="text-[10px] text-slate-500 font-mono truncate">
                                  {isPcAgent ? `${p.agentUrl} • ${p.name}` : `${p.ip}:${p.port || 9100}`}
                                </div>
                              </button>
                            )
                          })}
                        </div>
                      ) : (
                        <p className="text-[11px] text-slate-500">
                          Ketuk <strong>Pindai Printer WiFi/LAN</strong> untuk mendeteksi printer LAN (9100), mDNS, &amp; Printer Sharing PC (<code>shapeup-print-agent.mjs</code>), atau masukkan IP &amp; Port <code>9100</code> di bawah.
                        </p>
                      )}

                      {/* Direct PC Agent IP Lookup (if auto-scan is blocked by router AP isolation) */}
                      <div className="pt-2 border-t border-slate-100 space-y-1.5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <span className="text-[11px] font-semibold text-slate-700">
                            Atau ambil printer dari IP PC Print Agent (Silent):
                          </span>
                          <button
                            type="button"
                            onClick={() => setShowAgentGuide((v) => !v)}
                            className="text-[11px] font-semibold text-blue-600 hover:underline cursor-pointer"
                          >
                            {showAgentGuide ? 'Tutup Panduan PC' : 'Panduan PC (Ubuntu / Win / Mac)'}
                          </button>
                        </div>
                        <div className="flex items-center gap-2">
                          <input
                            type="text"
                            value={manualPcAgentIp}
                            onChange={(e) => {
                              setManualPcAgentIp(e.target.value)
                              setRemoteAgentMsg(null)
                            }}
                            placeholder="IP PC Print Agent (mis. 192.168.1.10)"
                            className="flex-1 min-w-0 px-2.5 py-1.5 text-xs border border-slate-300 rounded-lg font-mono"
                          />
                          <button
                            type="button"
                            disabled={isCheckingRemoteAgent || !manualPcAgentIp.trim()}
                            onClick={async () => {
                              setIsCheckingRemoteAgent(true)
                              setRemoteAgentMsg(null)
                              try {
                                const res = await discoverRemoteAgentPrinters(manualPcAgentIp)
                                if (res.ok && res.printers.length > 0) {
                                  setApkLanPrinters((prev) => {
                                    const seen = new Set(
                                      prev.map((x) => `${x.kind || 'lan'}|${x.agentUrl || x.ip}|${x.name || ''}`)
                                    )
                                    const merged = [...prev]
                                    for (const np of res.printers) {
                                      const k = `${np.kind || 'lan'}|${np.agentUrl || np.ip}|${np.name || ''}`
                                      if (!seen.has(k)) {
                                        seen.add(k)
                                        merged.unshift(np)
                                      }
                                    }
                                    return merged
                                  })
                                  setRemoteAgentMsg(`✓ Ditemukan ${res.printers.length} printer di ${res.agentUrl}`)
                                } else {
                                  setRemoteAgentMsg(
                                    (res.error || 'Tidak ada printer yang ditemukan di PC tersebut.') +
                                      ' Jika Cari PC terblokir WebView, isi Nama Printer di bawah lalu klik Pakai Manual.'
                                  )
                                }
                              } finally {
                                setIsCheckingRemoteAgent(false)
                              }
                            }}
                            className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-emerald-600 hover:bg-emerald-700 text-white cursor-pointer disabled:opacity-50 shrink-0"
                          >
                            {isCheckingRemoteAgent ? 'Mencari...' : 'Cari PC'}
                          </button>
                        </div>

                        {/* Fallback Manual Nama Printer PC (kebal Mixed Content WebView HTTPS -> HTTP) */}
                        {manualPcAgentIp.trim() && (
                          <div className="flex items-center gap-2 pt-1">
                            <input
                              type="text"
                              value={manualPcPrinterName}
                              onChange={(e) => setManualPcPrinterName(e.target.value)}
                              placeholder="Nama Printer di PC (mis. EPSON_TM_T82)"
                              className="flex-1 min-w-0 px-2.5 py-1.5 text-xs border border-slate-300 rounded-lg"
                            />
                            <button
                              type="button"
                              disabled={!manualPcPrinterName.trim()}
                              onClick={() => {
                                const rawIp = manualPcAgentIp.trim().replace(/\/+$/, '')
                                const rawUrl = /^https?:\/\//i.test(rawIp) ? rawIp : `http://${rawIp}`
                                try {
                                  const parsed = new URL(rawUrl)
                                  if (!parsed.port) parsed.port = '19191'
                                  const normalizedAgentUrl = parsed.origin
                                  const pName = manualPcPrinterName.trim()
                                  setAddAgentUrl(normalizedAgentUrl)
                                  setAddAgentPrinterName(pName)
                                  setAddLanIp(parsed.hostname)
                                  setAddLanPort('19191')
                                  setAddUseAndroidSystemPrint(false)
                                  if (!addName.trim()) setAddName(pName)
                                  setRemoteAgentMsg(
                                    `✓ Siap cetak silent langsung via APK ke ${normalizedAgentUrl} (${pName})`
                                  )
                                } catch {
                                  setRemoteAgentMsg('Format IP PC tidak valid (contoh: 192.168.1.10).')
                                }
                              }}
                              className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-slate-800 hover:bg-slate-900 text-white cursor-pointer disabled:opacity-50 shrink-0"
                            >
                              Pakai Manual
                            </button>
                          </div>
                        )}

                        {remoteAgentMsg && (
                          <p
                            className={`text-[11px] font-medium ${
                              remoteAgentMsg.startsWith('✓') ? 'text-emerald-700' : 'text-rose-600'
                            }`}
                          >
                            {remoteAgentMsg}
                          </p>
                        )}
                      </div>
                    </>
                  ) : (
                    <p className="text-[11px] text-amber-800 bg-amber-50 border border-amber-200 rounded-lg px-2.5 py-2">
                      APK versi ini belum memiliki bridge cetak WiFi/LAN langsung (<code>AndroidPrinter.printLan</code>). Untuk sementara gunakan printer Bluetooth, atau perbarui APK terlebih dahulu.
                    </p>
                  )}
                </div>
              ) : (
                <div className="space-y-2 pb-2 border-b border-slate-100">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-slate-800">
                      Printer Jaringan / Terdeteksi di PC ({agentPrinters.length || osDetectedPrinters.length})
                    </span>
                    <button
                      type="button"
                      disabled={isCheckingAgent}
                      onClick={async () => {
                        await refreshLocalAgent(true)
                        const scan = await getSystemPrinters()
                        if (scan.supported && scan.printers.length > 0) {
                          setOsDetectedPrinters(scan.printers)
                        }
                      }}
                      className="text-[11px] font-semibold text-blue-600 hover:underline cursor-pointer disabled:opacity-50"
                    >
                      {isCheckingAgent ? 'Memindai...' : 'Deteksi Ulang Printer PC'}
                    </button>
                  </div>

                  {agentPrinters.length > 0 ? (
                    <>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 max-h-40 overflow-y-auto">
                        {agentPrinters.map((p) => {
                          const detectedIp = extractIpFromPort(p.portName)
                          const active = addName === p.name || (detectedIp && addLanIp === detectedIp)
                          return (
                            <button
                              key={p.name}
                              type="button"
                              onClick={() => {
                                setAddName(p.name)
                                if (detectedIp) {
                                  setAddLanIp(detectedIp)
                                  setAddAgentPrinterName(undefined)
                                } else {
                                  setAddAgentPrinterName(p.name)
                                }
                              }}
                              className={`p-2 rounded-lg border text-left text-xs cursor-pointer ${
                                active
                                  ? 'bg-blue-50 border-blue-600 text-blue-900 font-semibold'
                                  : 'bg-slate-50 border-slate-200 hover:bg-slate-100 text-slate-800'
                              }`}
                            >
                              <div className="truncate">{p.name}</div>
                              <div className="text-[10px] text-slate-500 font-mono truncate">
                                {detectedIp ? `IP: ${detectedIp}` : p.portName || 'Port Jaringan / OS'}
                              </div>
                            </button>
                          )
                        })}
                      </div>
                      {addAgentPrinterName && !addLanIp.trim() && (
                        <p className="text-[11px] text-slate-500">
                          Port printer PC ini belum menampilkan IP langsung — isi IP LAN di bawah, atau pilih tab <strong>Kabel USB / Komputer</strong> untuk mencetak via driver Windows/Mac.
                        </p>
                      )}
                    </>
                  ) : osDetectedPrinters.length > 0 ? (
                    <div className="flex flex-wrap gap-1.5">
                      {osDetectedPrinters.map((p) => (
                        <button
                          key={p.name}
                          type="button"
                          onClick={() => setAddName(p.name)}
                          className="px-2.5 py-1 rounded border text-xs bg-slate-50 hover:bg-slate-100 border-slate-300 cursor-pointer"
                        >
                          {p.name}
                        </button>
                      ))}
                    </div>
                  ) : (
                    <p className="text-[11px] text-slate-500">
                      {agentOnline
                        ? 'Tidak ada printer jaringan terpasang di OS. Masukkan IP printer LAN secara manual di bawah.'
                        : 'Jalankan Penghubung Printer PC untuk mendeteksi printer jaringan di Windows/Mac, atau isi IP manual di bawah.'}
                    </p>
                  )}
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block text-[11px] font-semibold text-gray-700 mb-1">Nama Printer</label>
                  <input
                    type="text"
                    value={addName}
                    onChange={(e) => setAddName(e.target.value)}
                    placeholder="Mis. Printer Dapur LAN"
                    className="w-full px-2.5 py-1.5 text-xs border border-gray-300 rounded-lg"
                  />
                </div>
              <div>
                <label className="block text-[11px] font-semibold text-gray-700 mb-1">IP Address</label>
                <input
                  type="text"
                  value={addLanIp}
                  onChange={(e) => {
                    setAddLanIp(e.target.value)
                    if (e.target.value.trim()) {
                      setAddAgentUrl(undefined)
                    }
                  }}
                  placeholder="192.168.1.200"
                  className="w-full px-2.5 py-1.5 text-xs border border-gray-300 rounded-lg font-mono"
                />
              </div>
              <div>
                <label className="block text-[11px] font-semibold text-gray-700 mb-1">Port TCP</label>
                <input
                  type="number"
                  value={addLanPort}
                  onChange={(e) => setAddLanPort(e.target.value)}
                  placeholder="9100"
                  className="w-full px-2.5 py-1.5 text-xs border border-gray-300 rounded-lg font-mono"
                />
              </div>
              </div>
            </div>
          )}

          {addConnType === 'system' && (
            <div className="space-y-2.5 bg-white p-3 rounded-lg border border-gray-200">
              {isNativeAndroid && (
                <div
                  className={`text-[11px] rounded-lg px-2.5 py-2 border ${
                    hasNativeApkSystemPrintBridge()
                      ? 'bg-blue-50 text-blue-900 border-blue-200'
                      : 'bg-amber-50 text-amber-800 border-amber-200'
                  }`}
                >
                  {hasNativeApkSystemPrintBridge() ? (
                    <>
                      Menggunakan <strong>Layanan Cetak Android (Print Service / Mopria / Printer Sharing)</strong> sama seperti Chrome Android. Saat mencetak atau Uji Cetak, pilih printer sharing yang terdeteksi di dialog Android.
                    </>
                  ) : (
                    <>
                      APK versi ini belum memiliki bridge <code>AndroidPrinter.printSystemHtml</code>. Perbarui APK untuk memakai Printer Sharing / Mopria via layanan cetak Android.
                    </>
                  )}
                </div>
              )}
              {!isNativeAndroid && agentOnline && agentPrinters.length > 0 && (
                <div>
                  <div className="text-[11px] font-bold text-emerald-700 mb-1.5">
                    Printer Terdeteksi Otomatis di Komputer Ini (Klik untuk pilih):
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 max-h-40 overflow-y-auto">
                    {agentPrinters.map((p) => {
                      const active = addAgentPrinterName === p.name
                      return (
                        <button
                          key={p.name}
                          type="button"
                          onClick={() => {
                            setAddName(p.name)
                            setAddAgentPrinterName(p.name)
                          }}
                          className={`p-2 rounded-lg border text-left text-xs cursor-pointer ${
                            active
                              ? 'border-emerald-600 bg-emerald-50 text-emerald-900 font-bold'
                              : 'border-gray-200 hover:bg-gray-50 text-gray-800'
                          }`}
                        >
                          <div className="truncate">
                            {p.name} {p.isDefault ? '(Default OS)' : ''}
                          </div>
                          {p.portName && <div className="text-[10px] text-gray-500 font-mono">{p.portName}</div>}
                        </button>
                      )
                    })}
                  </div>
                </div>
              )}

              {!agentOnline && osDetectedPrinters.length > 0 && (
                <div>
                  <div className="text-[11px] font-semibold text-gray-700 mb-1">Terdeteksi dari Browser:</div>
                  <div className="flex flex-wrap gap-1.5">
                    {osDetectedPrinters.map((p) => (
                      <button
                        key={p.name}
                        type="button"
                        onClick={() => setAddName(p.name)}
                        className="px-2.5 py-1 rounded border text-xs bg-slate-50 hover:bg-slate-100 border-slate-300 cursor-pointer"
                      >
                        {p.name}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              <div>
                <label className="block text-[11px] font-semibold text-gray-700 mb-1">Nama Printer / Driver OS</label>
                <input
                  type="text"
                  value={addName}
                  onChange={(e) => {
                    setAddName(e.target.value)
                    setAddAgentPrinterName(undefined)
                  }}
                  placeholder="Mis. Kasir USB - EPSON TM-T82"
                  className="w-full px-2.5 py-1.5 text-xs border border-gray-300 rounded-lg"
                />
              </div>

              {!agentOnline && (
                <div className="flex flex-wrap gap-1.5">
                  {OS_PRINTER_PRESETS.map((preset) => (
                    <button
                      key={preset.label}
                      type="button"
                      onClick={() => {
                        setAddName(preset.label)
                        setAddPaperSize(preset.paperSize)
                      }}
                      className="px-2 py-1 rounded bg-gray-100 hover:bg-gray-200 text-[11px] text-gray-700 cursor-pointer"
                    >
                      + {preset.label}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Paper Size & Moka POS "Ngeprint Apa di Mana" */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 bg-white p-3 rounded-lg border border-gray-200">
            <div>
              <label className="block text-[11px] font-semibold text-gray-700 mb-1">Ukuran Kertas</label>
              <select
                value={addPaperSize}
                onChange={(e) => setAddPaperSize(e.target.value as PaperSize)}
                className="w-full px-2.5 py-1.5 text-xs border border-gray-300 rounded-lg bg-white"
              >
                {PAPER_SIZE_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-[11px] font-semibold text-gray-700 mb-1">Tugas Printer Ini</label>
              <div className="space-y-1.5 pt-0.5">
                <label className="flex items-center gap-2 text-xs text-gray-800 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={addRoleReceipt}
                    onChange={(e) => setAddRoleReceipt(e.target.checked)}
                    className="rounded border-gray-300"
                  />
                  <span>🧾 Struk Pembayaran Kasir</span>
                </label>
                {isFnbMode && (
                  <>
                    <label className="flex items-center gap-2 text-xs text-gray-800 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={addRoleKitchen}
                        onChange={(e) => setAddRoleKitchen(e.target.checked)}
                        className="rounded border-gray-300"
                      />
                      <span>Tiket Produksi (Dapur / Bar)</span>
                    </label>
                    {addRoleKitchen && categories.length > 0 && (
                      <div className="pl-5 pt-1 flex flex-wrap gap-1.5 max-h-24 overflow-y-auto">
                        {categories.map((cat) => {
                          const checked = addCategoryIds.includes(cat.id)
                          return (
                            <button
                              key={cat.id}
                              type="button"
                              onClick={() =>
                                setAddCategoryIds((prev) =>
                                  checked ? prev.filter((id) => id !== cat.id) : [...prev, cat.id]
                                )
                              }
                              className={`px-2 py-0.5 rounded-full text-[11px] border cursor-pointer ${
                                checked
                                  ? 'bg-emerald-600 text-white border-emerald-600'
                                  : 'bg-gray-50 text-gray-700 border-gray-200'
                              }`}
                            >
                              {cat.name}
                            </button>
                          )
                        })}
                      </div>
                    )}
                  </>
                )}
              </div>
            </div>
          </div>

          {addError && <p className="text-xs font-medium text-rose-600">{addError}</p>}

          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setShowAddForm(false)}
              className="px-3 py-1.5 rounded-lg text-xs font-semibold text-gray-600 hover:bg-gray-200 cursor-pointer"
            >
              Batal
            </button>
            <button
              type="button"
              disabled={isAddingBusy}
              onClick={handleAddPrinterSubmit}
              className="px-4 py-1.5 rounded-lg text-xs font-bold bg-gray-900 hover:bg-gray-800 text-white disabled:opacity-50 cursor-pointer"
            >
              {isAddingBusy ? 'Menghubungkan...' : 'Simpan Printer'}
            </button>
          </div>
        </div>
      )}

      {/* Registered Printers List (Moka POS Role Matrix + Direct Category Routing) */}
      <div className="space-y-3">
        {printers.map((printer) => {
          const isEditing = editingPrinterId === printer.id
          const isKitchenEnabled = Boolean(printer.roles.kitchenTicket)
          const isKitchenExpanded = expandedKitchenId === printer.id
          const dims = resolvePaperDimensions(printer.paperSize)
          const selectedCats = printer.roles.categoryIds || []

          return (
            <div
              key={printer.id}
              className={`rounded-xl border p-4 transition-all bg-white ${
                printer.roles.receipt ? 'border-blue-500/70 ring-1 ring-blue-500/15 shadow-2xs' : 'border-slate-200'
              }`}
            >
              <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-sm font-bold text-slate-900 truncate">{printer.name}</span>
                    <span className={`text-[10px] font-semibold px-2 py-0.5 rounded-full border ${connBadge(printer.connectionType)}`}>
                      {connLabel(printer.connectionType)}
                    </span>
                    <span className="text-[10px] font-medium px-2 py-0.5 rounded-full bg-slate-100 text-slate-600 border border-slate-200">
                      {dims.displayLabel}
                    </span>
                    {printer.useAndroidSystemPrint ||
                    (isNativeAndroid && printer.connectionType === 'system' && !printer.agentUrl) ? (
                      <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-amber-50 text-amber-800 border border-amber-200">
                        Dialog Android
                      </span>
                    ) : (
                      <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 border border-emerald-200">
                        Silent
                      </span>
                    )}
                    {printer.roles.receipt && (
                      <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-blue-600 text-white">
                        Struk Kasir
                      </span>
                    )}
                    {isFnbMode && isKitchenEnabled && (
                      <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-emerald-600 text-white">
                        Stasiun ({selectedCats.length} kategori)
                      </span>
                    )}
                  </div>
                  {printer.address && (
                    <div className="text-[11px] text-slate-500 font-mono mt-1 truncate">{printer.address}</div>
                  )}
                </div>

                {/* Quick Actions (Mobile touch-friendly >= 40px) */}
                <div className="grid grid-cols-3 sm:flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    disabled={testingPrinterId === printer.id}
                    onClick={() => handleTestPrint(printer)}
                    className="min-h-[40px] sm:min-h-0 px-3 py-1.5 rounded-lg text-xs font-semibold border border-slate-300 text-slate-700 hover:bg-slate-50 cursor-pointer disabled:opacity-50"
                  >
                    {testingPrinterId === printer.id ? 'Mencetak...' : 'Uji Cetak'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setEditingPrinterId(isEditing ? null : printer.id)}
                    className="min-h-[40px] sm:min-h-0 px-3 py-1.5 rounded-lg text-xs font-semibold border border-slate-300 text-slate-700 hover:bg-slate-50 cursor-pointer"
                  >
                    {isEditing ? 'Tutup' : 'Atur Kertas'}
                  </button>
                  <button
                    type="button"
                    onClick={() => handleDeletePrinter(printer.id)}
                    className="min-h-[40px] sm:min-h-0 px-3 py-1.5 rounded-lg text-xs font-semibold border border-rose-200 sm:border-transparent text-rose-600 hover:bg-rose-50 cursor-pointer"
                  >
                    Hapus
                  </button>
                </div>
              </div>

              {/* Moka POS Style: "Ngeprint Apa di Mana" */}
              <div className="mt-3 pt-3 border-t border-slate-100 flex flex-wrap items-center gap-2">
                <span className="text-[11px] font-semibold text-slate-400 uppercase tracking-wide mr-1">
                  Tugas:
                </span>
                <button
                  type="button"
                  onClick={() => handleToggleReceiptRole(printer)}
                  className={`min-h-[38px] sm:min-h-0 px-3 py-1.5 rounded-lg text-xs font-semibold border transition-colors cursor-pointer ${
                    printer.roles.receipt
                      ? 'bg-blue-600 text-white border-blue-600'
                      : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
                  }`}
                >
                  {printer.roles.receipt ? '✓ Struk Kasir' : 'Struk Kasir'}
                </button>
                {isFnbMode && (
                  <>
                    <button
                      type="button"
                      onClick={() => handleToggleKitchenRole(printer)}
                      className={`min-h-[38px] sm:min-h-0 px-3 py-1.5 rounded-lg text-xs font-semibold border transition-colors cursor-pointer ${
                        isKitchenEnabled
                          ? 'bg-emerald-600 text-white border-emerald-600'
                          : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
                      }`}
                    >
                      {isKitchenEnabled ? '✓ Tiket Dapur / Bar' : 'Tiket Dapur / Bar'}
                    </button>
                    {isKitchenEnabled && (
                      <button
                        type="button"
                        onClick={() => setExpandedKitchenId(isKitchenExpanded ? null : printer.id)}
                        className="min-h-[38px] sm:min-h-0 px-3 py-1.5 rounded-lg text-xs font-semibold text-emerald-700 bg-emerald-50 border border-emerald-200 hover:bg-emerald-100 cursor-pointer"
                      >
                        {isKitchenExpanded ? 'Tutup Kategori ▲' : `Atur Kategori (${selectedCats.length}) ▼`}
                      </button>
                    )}
                  </>
                )}
              </div>

              {/* Moka POS Direct Category Assignment inside Printer Card */}
              {isFnbMode && isKitchenEnabled && isKitchenExpanded && (
                <div className="mt-3 pt-3 border-t border-emerald-100 bg-emerald-50/40 rounded-lg p-3 space-y-2">
                  <div className="text-[11px] font-semibold text-emerald-900">
                    Pilih kategori produk yang dicetak ke &ldquo;{printer.name}&rdquo;:
                  </div>
                  {categories.length === 0 ? (
                    <p className="text-xs text-slate-500">Belum ada kategori produk.</p>
                  ) : (
                    <div className="flex flex-wrap gap-2">
                      {categories.map((cat) => {
                        const checked = selectedCats.includes(cat.id)
                        return (
                          <button
                            key={cat.id}
                            type="button"
                            onClick={() => handleTogglePrinterCategory(printer, cat.id)}
                            className={`min-h-[36px] sm:min-h-0 px-3 py-1.5 rounded-lg text-xs font-medium border cursor-pointer transition-colors ${
                              checked
                                ? 'bg-emerald-600 text-white border-emerald-600'
                                : 'bg-white text-slate-700 border-slate-200 hover:bg-slate-50'
                            }`}
                          >
                            {checked ? '✓ ' : ''}
                            {cat.name}
                          </button>
                        )
                      })}
                    </div>
                  )}
                </div>
              )}

              {/* Inline Calibration Panel (Per-Printer Paper & Margin Offset) */}
              {isEditing && (
                <div className="mt-3 pt-3 border-t border-gray-200 bg-slate-50 rounded-lg p-3 grid grid-cols-1 sm:grid-cols-4 gap-3">
                  <div>
                    <label className="block text-[11px] font-semibold text-gray-700 mb-1">Ukuran Kertas</label>
                    <select
                      value={printer.paperSize}
                      onChange={(e) => handleUpdateCalibration(printer.id, { paperSize: e.target.value as PaperSize })}
                      className="w-full px-2 py-1.5 text-xs border border-gray-300 rounded-lg bg-white"
                    >
                      {PAPER_SIZE_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div>
                    <label className="block text-[11px] font-semibold text-gray-700 mb-1">Posisi Kertas</label>
                    <select
                      value={printer.paperAlignment || 'auto'}
                      onChange={(e) =>
                        handleUpdateCalibration(printer.id, { paperAlignment: e.target.value as PaperAlignment })
                      }
                      className="w-full px-2 py-1.5 text-xs border border-gray-300 rounded-lg bg-white"
                    >
                      <option value="auto">Otomatis</option>
                      <option value="left">Rata Kiri</option>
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
                      value={printer.paperOffsetMm ?? 0}
                      onChange={(e) =>
                        handleUpdateCalibration(printer.id, {
                          paperOffsetMm: Math.max(0, parseFloat(e.target.value) || 0)
                        })
                      }
                      className="w-full px-2 py-1.5 text-xs border border-gray-300 rounded-lg bg-white"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-semibold text-gray-700 mb-1">Geser Atas (mm)</label>
                    <input
                      type="number"
                      min="0"
                      max="80"
                      step="0.5"
                      value={printer.paperTopOffsetMm ?? 0}
                      onChange={(e) =>
                        handleUpdateCalibration(printer.id, {
                          paperTopOffsetMm: Math.max(0, parseFloat(e.target.value) || 0)
                        })
                      }
                      className="w-full px-2 py-1.5 text-xs border border-gray-300 rounded-lg bg-white"
                    />
                  </div>
                </div>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}
