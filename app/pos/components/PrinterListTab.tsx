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
import { useModalBackHandler } from '@/hooks/useModalBackHandler'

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

type AgentOsKey = 'linux' | 'windows' | 'macos'
type DetailPaneMode = 'detail' | 'add'

function detectClientPcOs(): AgentOsKey {
  if (typeof navigator === 'undefined') return 'windows'
  const ua = (navigator.userAgent || '').toLowerCase()
  const platform = (
    (navigator as Navigator & { userAgentData?: { platform?: string } }).userAgentData?.platform ||
    navigator.platform ||
    ''
  ).toLowerCase()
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
  printers,
  onUpdatePrinters,
  onActivateCashierPrinter,
  modularStations,
  posMode,
  sampleReceipt,
  isNativeAndroid,
  androidPairedList,
  onRefreshAndroidPaired
}: Props) {
  const isFnbMode = posMode ? !posMode.isRetail : true
  const platformLabel = useMemo(() => detectDevicePlatformLabel(), [])
  const deviceId = useMemo(() => getOrCreatePrinterDeviceId(), [])

  // Single-pane drill-down on right side of SettingsModal (keeps overall modal 2-column on desktop/tablet)
  const [activePane, setActivePane] = useState<'list' | DetailPaneMode>('list')
  const [selectedPrinterId, setSelectedPrinterId] = useState<string | null>(() => printers[0]?.id ?? null)

  // Local Print Agent state (Desktop & PC Sharing)
  const [agentOnline, setAgentOnline] = useState(false)
  const [agentPrinters, setAgentPrinters] = useState<AgentPrinterInfo[]>([])
  const [isCheckingAgent, setIsCheckingAgent] = useState(false)
  const [showAgentGuide, setShowAgentGuide] = useState(false)
  const [selectedAgentOs, setSelectedAgentOs] = useState<AgentOsKey>('windows')
  const [copiedCmd, setCopiedCmd] = useState<string | null>(null)

  // Add Printer discovery state
  const [addConnType, setAddConnType] = useState<ConnectionType>(isNativeAndroid ? 'bluetooth' : 'system')
  const [showAllBtDevices, setShowAllBtDevices] = useState(false)
  const [webBtDevices, setWebBtDevices] = useState<
    Array<{ id: string; name: string; source: 'web-bt' | 'active' | 'pc-com' }>
  >([])
  const [isScanningWebBt, setIsScanningWebBt] = useState(false)
  const [apkLanPrinters, setApkLanPrinters] = useState<ApkLanPrinterInfo[]>([])
  const [isScanningApkLan, setIsScanningApkLan] = useState(false)
  const [osDetectedPrinters, setOsDetectedPrinters] = useState<Array<{ name: string; isDefault?: boolean }>>([])
  const [showManualAdd, setShowManualAdd] = useState(false)
  const [manualName, setManualName] = useState('')
  const [manualLanIp, setManualLanIp] = useState('')
  const [manualLanPort, setManualLanPort] = useState('9100')
  const [manualPcAgentIp, setManualPcAgentIp] = useState('')
  const [manualPcPrinterName, setManualPcPrinterName] = useState('')
  const [isCheckingRemoteAgent, setIsCheckingRemoteAgent] = useState(false)
  const [remoteAgentMsg, setRemoteAgentMsg] = useState<string | null>(null)
  const [addError, setAddError] = useState<string | null>(null)

  // Detail Panel state
  const [showCalibration, setShowCalibration] = useState(false)
  const [testingPrinterId, setTestingPrinterId] = useState<string | null>(null)
  const [statusFeedback, setStatusFeedback] = useState<{ type: 'ok' | 'err'; msg: string } | null>(null)

  useEffect(() => {
    setSelectedAgentOs(detectClientPcOs())
  }, [])

  // Hardware Back support for drill-down (LIFO inside SettingsModal)
  useModalBackHandler(activePane !== 'list', () => {
    setActivePane('list')
  })

  // Keep selectedPrinterId valid when printers array updates
  useEffect(() => {
    if (printers.length === 0) {
      if (selectedPrinterId !== null) setSelectedPrinterId(null)
      return
    }
    if (!selectedPrinterId || !printers.some((p) => p.id === selectedPrinterId)) {
      setSelectedPrinterId(printers[0].id)
    }
  }, [printers, selectedPrinterId])

  const selectedPrinter = useMemo(
    () => printers.find((p) => p.id === selectedPrinterId) || null,
    [printers, selectedPrinterId]
  )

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
              msg: `Terhubung ke komputer (${res.printers.length} printer tersedia).`
            })
            setShowAgentGuide(false)
          } else {
            setStatusFeedback({
              type: 'err',
              msg: 'Penghubung printer komputer belum aktif. Jalankan file penghubung di bawah terlebih dahulu.'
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
    void refreshLocalAgent()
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

    try {
      const navBt = (
        navigator as Navigator & {
          bluetooth?: { getDevices?: () => Promise<Array<{ id: string; name?: string }>> }
        }
      ).bluetooth
      if (navBt && typeof navBt.getDevices === 'function') {
        const devices = await navBt.getDevices()
        for (const d of devices) {
          addCandidate(d.id, d.name || `Bluetooth (${d.id.slice(0, 6)})`, 'web-bt')
        }
      }
    } catch {}

    const activeName = getActiveBluetoothDeviceName()
    const activeId = getActiveBluetoothDeviceId()
    if (activeName) {
      addCandidate(activeId || activeName, activeName, 'active')
    }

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

  const isAddViewActive = activePane === 'add'

  useEffect(() => {
    if (isAddViewActive && !isNativeAndroid) {
      void refreshWebBluetoothDevices()
    }
  }, [isAddViewActive, isNativeAndroid, refreshWebBluetoothDevices])

  useEffect(() => {
    if (!isAddViewActive || addConnType !== 'lan' || !isNativeAndroid || !hasNativeApkLanBridge()) return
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
  }, [isAddViewActive, addConnType, isNativeAndroid])

  const filteredAndroidBt = useMemo(() => {
    if (showAllBtDevices) return androidPairedList
    return androidPairedList.filter((d) => isLikelyPrinterBluetoothDevice(d.name))
  }, [androidPairedList, showAllBtDevices])

  const openAddPanel = async () => {
    setAddError(null)
    setShowManualAdd(false)
    setManualName('')
    setManualLanIp('')
    setManualLanPort('9100')
    setManualPcAgentIp('')
    setManualPcPrinterName('')
    setRemoteAgentMsg(null)
    setStatusFeedback(null)

    setActivePane('add')

    if (isNativeAndroid) {
      onRefreshAndroidPaired()
    } else {
      await refreshLocalAgent()
      void refreshWebBluetoothDevices()
      const scan = await getSystemPrinters()
      setOsDetectedPrinters(scan.supported ? scan.printers : [])
    }
  }

  const getLinkedStationsForPrinter = useCallback(
    (printer: DevicePrinterEntry): ProductionStation[] => {
      return modularStations.filter((st) => {
        if (printer.roles.stationIds?.includes(st.id)) return true
        const claimedByOther = printers.some(
          (other) => other.id !== printer.id && other.roles.stationIds?.includes(st.id)
        )
        if (claimedByOther) return false
        return Boolean(
          st.printer_name && st.printer_name.trim().toLowerCase() === printer.name.trim().toLowerCase()
        )
      })
    },
    [modularStations, printers]
  )

  /**
   * 1-Click Add Printer: saves immediately with sensible defaults and opens its Detail panel
   * so user can configure Struk Kasir & paper size right away.
   */
  const quickAddPrinter = (
    draft: Omit<
      DevicePrinterEntry,
      'id' | 'paperSize' | 'paperAlignment' | 'paperOffsetMm' | 'paperTopOffsetMm' | 'roles' | 'deviceId' | 'deviceLabel' | 'isDefaultCashier' | 'createdAt'
    >
  ) => {
    const isFirstPrinter = printers.length === 0
    const entry: DevicePrinterEntry = {
      id: `prt-${Date.now().toString(36)}`,
      ...draft,
      paperSize: '58mm',
      paperAlignment: 'auto',
      paperOffsetMm: 0,
      paperTopOffsetMm: 0,
      roles: {
        receipt: isFirstPrinter,
        kitchenTicket: false,
        categoryIds: [],
        stationIds: []
      },
      deviceId,
      deviceLabel: platformLabel,
      isDefaultCashier: isFirstPrinter,
      createdAt: Date.now()
    }

    const updated = printers.map((p) =>
      entry.roles.receipt ? { ...p, roles: { ...p.roles, receipt: false }, isDefaultCashier: false } : p
    )
    const nextList = [...updated, entry]
    onUpdatePrinters(nextList)
    if (entry.roles.receipt) {
      onActivateCashierPrinter(entry)
    }

    setSelectedPrinterId(entry.id)
    setShowCalibration(false)
    setShowManualAdd(false)
    setActivePane('detail')
    setStatusFeedback({
      type: 'ok',
      msg: `Printer "${entry.name}" ditambahkan. Atur tugasnya di bawah lalu Uji Cetak.`
    })
  }

  const handleToggleReceiptRole = (printer: DevicePrinterEntry) => {
    if (printer.connectionType === 'bluetooth' && isNativeAndroid && printer.address) {
      selectAndroidPairedPrinter({ name: printer.name, address: printer.address })
    }
    const nextEnabled = !printer.roles.receipt
    const nextList = printers.map((p) => ({
      ...p,
      roles: { ...p.roles, receipt: p.id === printer.id ? nextEnabled : false },
      isDefaultCashier: p.id === printer.id ? nextEnabled : false
    }))
    onUpdatePrinters(nextList)
    if (nextEnabled) {
      onActivateCashierPrinter({ ...printer, roles: { ...printer.roles, receipt: true }, isDefaultCashier: true })
    }
    setStatusFeedback({
      type: 'ok',
      msg: nextEnabled
        ? `"${printer.name}" diaktifkan sebagai printer Struk Kasir.`
        : `Peran Struk Kasir dinonaktifkan dari "${printer.name}".`
    })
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
    const nextList = printers.filter((p) => p.id !== printerId)
    onUpdatePrinters(nextList)
    setSelectedPrinterId(nextList[0]?.id ?? null)
    setActivePane('list')
    setStatusFeedback({ type: 'ok', msg: `Printer "${target.name}" dihapus dari perangkat ini.` })
  }

  const handleTestPrint = async (printer: DevicePrinterEntry) => {
    setTestingPrinterId(printer.id)
    setStatusFeedback(null)
    try {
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
      setStatusFeedback({ type: 'err', msg: e instanceof Error ? e.message : 'Gagal menjalankan uji cetak.' })
    } finally {
      setTestingPrinterId(null)
    }
  }

  const formatConnLabel = (printer: DevicePrinterEntry) => {
    if (printer.agentUrl) return 'WiFi PC'
    if (printer.useAndroidSystemPrint) return 'Sistem Android'
    if (printer.connectionType === 'bluetooth') return 'Bluetooth'
    if (printer.connectionType === 'lan') return 'WiFi / LAN'
    return 'USB / PC'
  }

  const formatPrinterSubtitle = (printer: DevicePrinterEntry) => {
    const parts: string[] = [formatConnLabel(printer)]
    const roles: string[] = []
    if (printer.roles.receipt) roles.push('Struk Kasir')
    if (isFnbMode) {
      const linkedStations = getLinkedStationsForPrinter(printer)
      if (linkedStations.length > 0) {
        roles.push(linkedStations.map((s) => s.name).join(', '))
      } else if (printer.roles.kitchenTicket) {
        roles.push('Produksi')
      }
    }
    parts.push(roles.length > 0 ? roles.join(' • ') : 'Belum diatur')
    return parts.join(' • ')
  }

  const handleManualSubmit = () => {
    setAddError(null)
    const cleanPort = parseInt(manualLanPort, 10) || 9100

    if (addConnType === 'lan') {
      if (isNativeAndroid && manualPcAgentIp.trim() && manualPcPrinterName.trim()) {
        const rawIp = manualPcAgentIp.trim().replace(/\/+$/, '')
        const rawUrl = /^https?:\/\//i.test(rawIp) ? rawIp : `http://${rawIp}`
        try {
          const parsed = new URL(rawUrl)
          if (!parsed.port) parsed.port = '19191'
          quickAddPrinter({
            name: manualName.trim() || manualPcPrinterName.trim(),
            connectionType: 'lan',
            address: `PC WiFi: ${manualPcPrinterName.trim()}`,
            agentUrl: parsed.origin,
            agentPrinterName: manualPcPrinterName.trim()
          })
          return
        } catch {
          setAddError('Format IP PC tidak valid (contoh: 192.168.1.10).')
          return
        }
      }

      const ip = manualLanIp.trim()
      if (!ip) {
        setAddError('Masukkan IP printer LAN terlebih dahulu.')
        return
      }
      quickAddPrinter({
        name: manualName.trim() || `Printer LAN (${ip})`,
        connectionType: 'lan',
        address: `${ip}:${cleanPort}`,
        lanIp: ip,
        lanPort: cleanPort
      })
      return
    }

    if (addConnType === 'system') {
      const pName = manualName.trim()
      if (isNativeAndroid) {
        quickAddPrinter({
          name: pName || 'Printer Sistem Android',
          connectionType: 'system',
          address: 'Android Print Service',
          useAndroidSystemPrint: true
        })
        return
      }
      if (!pName) {
        setAddError('Masukkan nama printer di komputer terlebih dahulu.')
        return
      }
      quickAddPrinter({
        name: pName,
        connectionType: 'system',
        address: agentOnline ? `PC: ${pName}` : 'Driver OS / USB',
        agentPrinterName: agentOnline ? pName : undefined
      })
    }
  }

  // OS-aware PC Agent Setup Guide (collapsible, clean)
  const renderAgentGuide = () => {
    if (!showAgentGuide) return null
    return (
      <div className="bg-amber-50 border border-amber-200 rounded-xl p-3 text-xs text-amber-950 space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <span className="font-bold text-amber-900">Hubungkan Printer PC (1x Setup)</span>
          <button
            type="button"
            onClick={() => setShowAgentGuide(false)}
            className="text-[11px] font-semibold text-amber-800 hover:underline cursor-pointer"
          >
            Tutup
          </button>
        </div>

        <div className="flex flex-wrap gap-1.5">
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
              className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold border cursor-pointer ${
                selectedAgentOs === osOpt.id
                  ? 'bg-amber-900 text-white border-amber-900'
                  : 'bg-white text-amber-900 border-amber-300'
              }`}
            >
              {osOpt.label}
            </button>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {selectedAgentOs === 'linux' && (
            <a
              href="/downloads/shapeup-print-agent-ubuntu.sh"
              download="shapeup-print-agent-ubuntu.sh"
              className="px-3 py-1.5 rounded-lg bg-amber-800 hover:bg-amber-900 text-white text-[11px] font-semibold"
            >
              ⬇ Unduh untuk Ubuntu (.sh)
            </a>
          )}
          {selectedAgentOs === 'windows' && (
            <a
              href="/downloads/shapeup-print-agent-windows.bat"
              download="shapeup-print-agent-windows.bat"
              className="px-3 py-1.5 rounded-lg bg-amber-800 hover:bg-amber-900 text-white text-[11px] font-semibold"
            >
              ⬇ Unduh untuk Windows (.bat)
            </a>
          )}
          {selectedAgentOs === 'macos' && (
            <a
              href="/downloads/shapeup-print-agent-mac.command"
              download="shapeup-print-agent-mac.command"
              className="px-3 py-1.5 rounded-lg bg-amber-800 hover:bg-amber-900 text-white text-[11px] font-semibold"
            >
              ⬇ Unduh untuk macOS (.command)
            </a>
          )}
          {!isNativeAndroid && (
            <button
              type="button"
              disabled={isCheckingAgent}
              onClick={() => refreshLocalAgent(true)}
              className="px-2.5 py-1.5 rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white text-[11px] font-semibold cursor-pointer disabled:opacity-50"
            >
              {isCheckingAgent ? 'Memeriksa...' : 'Cek Koneksi'}
            </button>
          )}
        </div>

        {selectedAgentOs === 'linux' && (
          <div className="bg-white/90 border border-amber-200 rounded-lg p-2.5 space-y-2 text-[11px]">
            <div>
              <span className="font-semibold text-slate-800">1. Pastikan Node.js terpasang</span> (jika belum):
            </div>
            <div className="flex items-center gap-1.5">
              <code className="flex-1 bg-slate-900 text-emerald-300 px-2 py-1 rounded font-mono text-[10px] overflow-x-auto">
                sudo apt update &amp;&amp; sudo apt install -y nodejs
              </code>
              <button
                type="button"
                onClick={() => handleCopyCommand('sudo apt update && sudo apt install -y nodejs')}
                className="px-2 py-1 rounded bg-slate-200 text-slate-800 text-[10px] font-semibold shrink-0 cursor-pointer"
              >
                {copiedCmd === 'sudo apt update && sudo apt install -y nodejs' ? 'Tersalin' : 'Salin'}
              </button>
            </div>
            <div>
              <span className="font-semibold text-slate-800">2. Jalankan 1x di Terminal</span> (otomatis aktif di background &amp; saat PC restart):
            </div>
            <div className="flex items-center gap-1.5">
              <code className="flex-1 bg-slate-900 text-emerald-300 px-2 py-1 rounded font-mono text-[10px] overflow-x-auto">
                chmod +x shapeup-print-agent-ubuntu.sh &amp;&amp; ./shapeup-print-agent-ubuntu.sh
              </code>
              <button
                type="button"
                onClick={() =>
                  handleCopyCommand('chmod +x shapeup-print-agent-ubuntu.sh && ./shapeup-print-agent-ubuntu.sh')
                }
                className="px-2 py-1 rounded bg-slate-200 text-slate-800 text-[10px] font-semibold shrink-0 cursor-pointer"
              >
                {copiedCmd === 'chmod +x shapeup-print-agent-ubuntu.sh && ./shapeup-print-agent-ubuntu.sh'
                  ? 'Tersalin'
                  : 'Salin'}
              </button>
            </div>
            <div>
              <span className="font-semibold text-slate-800">3. Buka akses firewall</span> (opsional jika diakses dari HP/Tablet WiFi):
            </div>
            <div className="flex items-center gap-1.5">
              <code className="flex-1 bg-slate-900 text-emerald-300 px-2 py-1 rounded font-mono text-[10px] overflow-x-auto">
                sudo ufw allow 19191/tcp
              </code>
              <button
                type="button"
                onClick={() => handleCopyCommand('sudo ufw allow 19191/tcp')}
                className="px-2 py-1 rounded bg-slate-200 text-slate-800 text-[10px] font-semibold shrink-0 cursor-pointer"
              >
                {copiedCmd === 'sudo ufw allow 19191/tcp' ? 'Tersalin' : 'Salin'}
              </button>
            </div>
            <div className="text-[10px] text-slate-500 pt-0.5">
              Cek status service: <code className="font-mono text-slate-700">systemctl --user status shapeup-print-agent.service</code>
            </div>
          </div>
        )}

        {selectedAgentOs === 'windows' && (
          <div className="bg-white/90 border border-amber-200 rounded-lg p-2.5 space-y-1.5 text-[11px] text-slate-700">
            <div>
              <span className="font-semibold text-slate-800">1. Pastikan Node.js LTS terpasang</span> dari{' '}
              <span className="font-mono text-slate-900">https://nodejs.org</span>.
            </div>
            <div>
              <span className="font-semibold text-slate-800">2. Klik ganda</span>{' '}
              <code>shapeup-print-agent-windows.bat</code> (cukup 1 kali; otomatis jalan senyap di background termasuk saat Windows restart).
            </div>
            <div className="text-[10px] text-slate-500">
              Jika muncul pop-up Windows Defender Firewall, klik <strong>Allow access</strong>.
            </div>
          </div>
        )}

        {selectedAgentOs === 'macos' && (
          <div className="bg-white/90 border border-amber-200 rounded-lg p-2.5 space-y-1.5 text-[11px]">
            <div>
              <span className="font-semibold text-slate-800">1. Pastikan Node.js terpasang</span>, lalu jalankan 1x di Terminal (otomatis jalan terus di background):
            </div>
            <div className="flex items-center gap-1.5">
              <code className="flex-1 bg-slate-900 text-emerald-300 px-2 py-1 rounded font-mono text-[10px] overflow-x-auto">
                chmod +x shapeup-print-agent-mac.command &amp;&amp; ./shapeup-print-agent-mac.command
              </code>
              <button
                type="button"
                onClick={() =>
                  handleCopyCommand('chmod +x shapeup-print-agent-mac.command && ./shapeup-print-agent-mac.command')
                }
                className="px-2 py-1 rounded bg-slate-200 text-slate-800 text-[10px] font-semibold shrink-0 cursor-pointer"
              >
                {copiedCmd === 'chmod +x shapeup-print-agent-mac.command && ./shapeup-print-agent-mac.command'
                  ? 'Tersalin'
                  : 'Salin'}
              </button>
            </div>
          </div>
        )}
      </div>
    )
  }

  // Clean Printer List (Master column on Tablet/Desktop, Home screen on Smartphone)
  const renderMasterList = () => (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-bold text-slate-900">Daftar Printer</h3>
          <p className="text-[11px] text-slate-500">Pilih printer untuk mengatur tugasnya.</p>
        </div>
        <button
          type="button"
          onClick={openAddPanel}
          className="min-h-[38px] px-3 py-1.5 rounded-lg text-xs font-semibold bg-blue-600 hover:bg-blue-700 text-white cursor-pointer shrink-0"
        >
          + Tambah
        </button>
      </div>

      {!isNativeAndroid && (
        <div
          className={`w-full px-3.5 py-2.5 rounded-xl border text-[11px] flex flex-wrap items-center justify-between gap-2 ${
            agentOnline
              ? 'bg-emerald-50/70 border-emerald-200 text-emerald-900'
              : 'bg-slate-50 border-slate-200 text-slate-700'
          }`}
        >
          <span className="font-semibold">
            {isCheckingAgent
              ? 'Memeriksa service printer PC...'
              : agentOnline
              ? `Service Printer PC Aktif (${agentPrinters.length} printer)`
              : 'Service Printer PC Belum Aktif'}
          </span>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => setShowAgentGuide((v) => !v)}
              className="px-2.5 py-1 rounded-lg bg-white border border-slate-200 hover:bg-slate-100 text-[11px] font-semibold text-slate-700 cursor-pointer"
            >
              {showAgentGuide ? 'Tutup Panduan' : 'Panduan'}
            </button>
            <button
              type="button"
              disabled={isCheckingAgent}
              onClick={() => refreshLocalAgent(true)}
              className="px-2.5 py-1 rounded-lg bg-white border border-slate-200 hover:bg-slate-100 text-[11px] font-semibold text-blue-600 cursor-pointer disabled:opacity-50"
            >
              {isCheckingAgent ? 'Cek...' : 'Cek Ulang'}
            </button>
          </div>
        </div>
      )}

      {printers.length === 0 ? (
        <div className="bg-white border border-dashed border-slate-300 rounded-xl p-6 text-center space-y-2">
          <div className="text-xs font-semibold text-slate-700">Belum ada printer</div>
          <p className="text-[11px] text-slate-500">Ketuk tombol &ldquo;+ Tambah&rdquo; untuk memilih printer.</p>
        </div>
      ) : (
        <div className="bg-white border border-slate-200 rounded-xl overflow-hidden divide-y divide-slate-100 shadow-2xs">
          {printers.map((printer) => {
            return (
              <button
                key={printer.id}
                type="button"
                onClick={() => {
                  setSelectedPrinterId(printer.id)
                  setShowCalibration(false)
                  setStatusFeedback(null)
                  setActivePane('detail')
                }}
                className="w-full text-left px-3.5 py-3 min-h-[54px] flex items-center justify-between gap-2 transition-colors cursor-pointer hover:bg-slate-50 active:bg-slate-100"
              >
                <div className="min-w-0">
                  <div className="text-sm truncate font-semibold text-slate-900">
                    {printer.name}
                  </div>
                  <div className="text-[11px] text-slate-500 truncate mt-0.5">
                    {formatPrinterSubtitle(printer)}
                  </div>
                </div>
                <span className="text-base leading-none shrink-0 text-slate-300">
                  ›
                </span>
              </button>
            )
          })}
        </div>
      )}
    </div>
  )

  // Clean "Tambah Printer" View: Printer Name Only -> 1 Click adds & opens Detail
  const renderAddPrinterPanel = () => (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2.5">
          <button
            type="button"
            onClick={() => setActivePane('list')}
            className="min-h-[36px] px-2.5 py-1 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 cursor-pointer shrink-0"
          >
            ‹ Daftar Printer
          </button>
          <div>
            <h4 className="text-sm font-bold text-slate-900">Tambah Printer</h4>
            <p className="text-[11px] text-slate-500">Ketuk nama printer untuk langsung menambahkan.</p>
          </div>
        </div>
      </div>

      {/* Connection Selector */}
      <div className="grid grid-cols-3 gap-1.5 bg-slate-100 p-1 rounded-xl">
        {(
          (isNativeAndroid
            ? [
                { id: 'bluetooth', label: 'Bluetooth' },
                { id: 'lan', label: 'WiFi / PC' },
                { id: 'system', label: 'Sistem' }
              ]
            : [
                { id: 'system', label: 'USB / PC' },
                { id: 'bluetooth', label: 'Bluetooth' },
                { id: 'lan', label: 'WiFi / LAN' }
              ]) as Array<{ id: ConnectionType; label: string }>
        ).map((tab) => (
          <button
            key={tab.id}
            type="button"
            onClick={() => {
              setAddConnType(tab.id)
              setAddError(null)
              setShowManualAdd(false)
            }}
            className={`min-h-[36px] px-2 py-1.5 rounded-lg text-xs font-semibold transition-all cursor-pointer ${
              addConnType === tab.id ? 'bg-white text-slate-900 shadow-2xs' : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {addError && (
        <div className="px-3 py-2 rounded-lg text-xs font-medium bg-rose-50 text-rose-700 border border-rose-200">
          {addError}
        </div>
      )}

      {/* 1. BLUETOOTH NAMES LIST */}
      {addConnType === 'bluetooth' && (
        <div className="space-y-2.5">
          {isNativeAndroid ? (
            <>
              <div className="flex items-center justify-between text-xs">
                <span className="font-semibold text-slate-700">Pilih Printer Bluetooth</span>
                <div className="flex items-center gap-3">
                  <button type="button" onClick={onRefreshAndroidPaired} className="font-semibold text-blue-600 cursor-pointer">
                    Segarkan
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      (window as Window & { AndroidPrinter?: { openBluetoothSettings?: () => void } }).AndroidPrinter?.openBluetoothSettings?.()
                    }
                    className="font-semibold text-slate-600 cursor-pointer"
                  >
                    Pairing BT
                  </button>
                </div>
              </div>

              {filteredAndroidBt.length === 0 ? (
                <div className="bg-white border border-slate-200 rounded-xl p-4 text-xs text-slate-500 text-center">
                  {androidPairedList.length === 0
                    ? 'Belum ada perangkat Bluetooth ter-pair.'
                    : 'Tidak ada nama printer Bluetooth terdeteksi.'}
                </div>
              ) : (
                <div className="bg-white border border-slate-200 rounded-xl overflow-hidden divide-y divide-slate-100">
                  {filteredAndroidBt.map((d) => (
                    <button
                      key={d.address}
                      type="button"
                      onClick={() => {
                        if (printers.length === 0) {
                          selectAndroidPairedPrinter(d)
                        }
                        quickAddPrinter({
                          name: d.name,
                          connectionType: 'bluetooth',
                          address: d.address
                        })
                      }}
                      className="w-full px-3.5 py-3 min-h-[46px] flex items-center justify-between text-left hover:bg-blue-50/60 cursor-pointer"
                    >
                      <span className="text-sm font-medium text-slate-900 truncate">{d.name}</span>
                      <span className="text-slate-400 text-base">›</span>
                    </button>
                  ))}
                </div>
              )}

              {androidPairedList.length > 0 && (
                <label className="flex items-center gap-2 text-[11px] text-slate-600 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={showAllBtDevices}
                    onChange={(e) => setShowAllBtDevices(e.target.checked)}
                    className="rounded border-slate-300"
                  />
                  Tampilkan semua perangkat Bluetooth
                </label>
              )}
            </>
          ) : (
            <>
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-slate-700">Printer Bluetooth</span>
                <button
                  type="button"
                  disabled={isScanningWebBt}
                  onClick={async () => {
                    if (!isWebBluetoothSupported()) {
                      setAddError('Web Bluetooth belum didukung di browser ini. Gunakan Google Chrome / Edge.')
                      return
                    }
                    setIsScanningWebBt(true)
                    setAddError(null)
                    try {
                      const res = await requestAndConnectBluetoothPrinter()
                      if (res.success && res.deviceName) {
                        quickAddPrinter({
                          name: res.deviceName,
                          connectionType: 'bluetooth',
                          address: res.deviceId || res.deviceName
                        })
                      } else if (res.error) {
                        setAddError(res.error)
                      }
                    } finally {
                      setIsScanningWebBt(false)
                    }
                  }}
                  className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-blue-600 hover:bg-blue-700 text-white cursor-pointer disabled:opacity-50"
                >
                  {isScanningWebBt ? 'Mencari...' : 'Cari Bluetooth Baru'}
                </button>
              </div>

              {webBtDevices.length === 0 ? (
                <div className="bg-white border border-slate-200 rounded-xl p-4 text-xs text-slate-500 text-center">
                  Klik &ldquo;Cari Bluetooth Baru&rdquo; untuk memilih printer.
                </div>
              ) : (
                <div className="bg-white border border-slate-200 rounded-xl overflow-hidden divide-y divide-slate-100">
                  {webBtDevices.map((d) => (
                    <button
                      key={`${d.source}-${d.id}-${d.name}`}
                      type="button"
                      onClick={() =>
                        quickAddPrinter({
                          name: d.name,
                          connectionType: d.source === 'pc-com' ? 'system' : 'bluetooth',
                          address: d.source === 'pc-com' ? `PC Bluetooth: ${d.name}` : d.id,
                          agentPrinterName: d.source === 'pc-com' ? d.name : undefined
                        })
                      }
                      className="w-full px-3.5 py-3 min-h-[46px] flex items-center justify-between text-left hover:bg-blue-50/60 cursor-pointer"
                    >
                      <span className="text-sm font-medium text-slate-900 truncate">{d.name}</span>
                      <span className="text-slate-400 text-base">›</span>
                    </button>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      )}

      {/* 2. WIFI / LAN / PC AGENT NAMES LIST */}
      {addConnType === 'lan' && (
        <div className="space-y-2.5">
          {isNativeAndroid ? (
            hasNativeApkLanBridge() ? (
              <>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-slate-700">Printer WiFi / PC Terdeteksi</span>
                  <button
                    type="button"
                    disabled={isScanningApkLan}
                    onClick={async () => {
                      setIsScanningApkLan(true)
                      try {
                        setApkLanPrinters(await scanApkLanPrinters())
                      } finally {
                        setIsScanningApkLan(false)
                      }
                    }}
                    className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-blue-600 hover:bg-blue-700 text-white cursor-pointer disabled:opacity-50"
                  >
                    {isScanningApkLan ? 'Memindai...' : 'Pindai Ulang'}
                  </button>
                </div>

                {apkLanPrinters.length === 0 ? (
                  <div className="bg-white border border-slate-200 rounded-xl p-4 text-xs text-slate-500 text-center">
                    {isScanningApkLan
                      ? 'Sedang memindai printer WiFi & PC di jaringan...'
                      : 'Belum ada printer WiFi/PC ditemukan. Pastikan 1 jaringan WiFi atau masukkan manual.'}
                  </div>
                ) : (
                  <div className="bg-white border border-slate-200 rounded-xl overflow-hidden divide-y divide-slate-100">
                    {apkLanPrinters.map((p) => {
                      const isPcAgent = p.kind === 'pc-agent' && Boolean(p.agentUrl)
                      const isMdnsIpp = p.kind === 'mdns-ipp'
                      return (
                        <button
                          key={`${p.kind || 'lan'}-${p.ip}:${p.port}-${p.name || ''}`}
                          type="button"
                          onClick={() => {
                            if (isPcAgent && p.agentUrl) {
                              quickAddPrinter({
                                name: p.name || `Printer PC (${p.ip})`,
                                connectionType: 'lan',
                                address: `PC WiFi: ${p.name || p.ip}`,
                                agentUrl: p.agentUrl,
                                agentPrinterName: p.name
                              })
                            } else if (isMdnsIpp) {
                              quickAddPrinter({
                                name: p.name || `Printer Sharing (${p.ip})`,
                                connectionType: 'system',
                                address: 'Android Print Service',
                                useAndroidSystemPrint: true
                              })
                            } else {
                              quickAddPrinter({
                                name: p.name || `Printer LAN (${p.ip})`,
                                connectionType: 'lan',
                                address: `${p.ip}:${p.port || 9100}`,
                                lanIp: p.ip,
                                lanPort: p.port || 9100
                              })
                            }
                          }}
                          className="w-full px-3.5 py-3 min-h-[46px] flex items-center justify-between gap-2 text-left hover:bg-blue-50/60 cursor-pointer"
                        >
                          <span className="text-sm font-medium text-slate-900 truncate">
                            {p.name || `Printer LAN (${p.ip})`}
                          </span>
                          <span className="flex items-center gap-2 shrink-0">
                            <span
                              className={`text-[10px] font-semibold px-2 py-0.5 rounded-full ${
                                isMdnsIpp
                                  ? 'bg-amber-50 text-amber-800'
                                  : 'bg-emerald-50 text-emerald-700'
                              }`}
                            >
                              {isMdnsIpp ? 'Dialog' : 'Silent'}
                            </span>
                            <span className="text-slate-400 text-base">›</span>
                          </span>
                        </button>
                      )
                    })}
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => setShowManualAdd((v) => !v)}
                    className="text-xs font-semibold text-blue-600 hover:underline cursor-pointer"
                  >
                    {showManualAdd ? 'Tutup Input Manual' : '+ Masukkan IP Manual'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowAgentGuide((v) => !v)}
                    className="text-xs font-semibold text-slate-600 hover:underline cursor-pointer"
                  >
                    {showAgentGuide ? 'Tutup Panduan PC' : 'Panduan Printer PC'}
                  </button>
                </div>
              </>
            ) : (
              <div className="bg-amber-50 border border-amber-200 rounded-xl p-3 text-xs text-amber-800">
                APK versi ini belum memiliki bridge WiFi/LAN langsung. Perbarui APK atau gunakan Bluetooth.
              </div>
            )
          ) : (
            <>
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-slate-700">Printer Jaringan Terdeteksi</span>
                <button
                  type="button"
                  disabled={isCheckingAgent}
                  onClick={() => refreshLocalAgent(true)}
                  className="text-xs font-semibold text-blue-600 hover:underline cursor-pointer"
                >
                  {isCheckingAgent ? 'Memindai...' : 'Pindai Ulang'}
                </button>
              </div>

              {agentPrinters.length > 0 ? (
                <div className="bg-white border border-slate-200 rounded-xl overflow-hidden divide-y divide-slate-100">
                  {agentPrinters.map((p) => {
                    const detectedIp = extractIpFromPort(p.portName)
                    return (
                      <button
                        key={p.name}
                        type="button"
                        onClick={() =>
                          quickAddPrinter({
                            name: p.name,
                            connectionType: detectedIp ? 'lan' : 'system',
                            address: detectedIp ? `${detectedIp}:9100` : `PC: ${p.name}`,
                            lanIp: detectedIp || undefined,
                            lanPort: detectedIp ? 9100 : undefined,
                            agentPrinterName: detectedIp ? undefined : p.name
                          })
                        }
                        className="w-full px-3.5 py-3 min-h-[46px] flex items-center justify-between text-left hover:bg-blue-50/60 cursor-pointer"
                      >
                        <span className="text-sm font-medium text-slate-900 truncate">{p.name}</span>
                        <span className="text-slate-400 text-base">›</span>
                      </button>
                    )
                  })}
                </div>
              ) : (
                <div className="bg-white border border-slate-200 rounded-xl p-4 text-xs text-slate-500 text-center">
                  Masukkan IP printer LAN di bawah atau hubungkan Penghubung Printer PC.
                </div>
              )}

              <button
                type="button"
                onClick={() => setShowManualAdd((v) => !v)}
                className="text-xs font-semibold text-blue-600 hover:underline cursor-pointer"
              >
                {showManualAdd ? 'Tutup Input IP' : '+ Masukkan IP LAN Manual'}
              </button>
            </>
          )}

          {showManualAdd && (
            <div className="bg-white border border-slate-200 rounded-xl p-3 space-y-2.5">
              {isNativeAndroid && (
                <div className="space-y-2 pb-2 border-b border-slate-100">
                  <div className="text-[11px] font-semibold text-slate-700">Cari dari IP PC Print Agent</div>
                  <div className="flex gap-2">
                    <input
                      type="text"
                      value={manualPcAgentIp}
                      onChange={(e) => {
                        setManualPcAgentIp(e.target.value)
                        setRemoteAgentMsg(null)
                      }}
                      placeholder="IP PC (mis. 192.168.1.10)"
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
                              const seen = new Set(prev.map((x) => `${x.kind || 'lan'}|${x.agentUrl || x.ip}|${x.name || ''}`))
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
                            setRemoteAgentMsg(`✓ ${res.printers.length} printer PC ditambahkan ke daftar di atas.`)
                          } else {
                            setRemoteAgentMsg('Gagal terhubung langsung. Isi Nama Printer PC di bawah lalu Simpan.')
                          }
                        } finally {
                          setIsCheckingRemoteAgent(false)
                        }
                      }}
                      className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-emerald-600 text-white cursor-pointer disabled:opacity-50"
                    >
                      {isCheckingRemoteAgent ? '...' : 'Cari PC'}
                    </button>
                  </div>
                  {manualPcAgentIp.trim() && (
                    <input
                      type="text"
                      value={manualPcPrinterName}
                      onChange={(e) => setManualPcPrinterName(e.target.value)}
                      placeholder="Atau ketik Nama Printer di PC (mis. HP-LaserJet-P1005)"
                      className="w-full px-2.5 py-1.5 text-xs border border-slate-300 rounded-lg"
                    />
                  )}
                  {remoteAgentMsg && <p className="text-[11px] text-slate-600">{remoteAgentMsg}</p>}
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                <input
                  type="text"
                  value={manualName}
                  onChange={(e) => setManualName(e.target.value)}
                  placeholder="Nama Printer"
                  className="px-2.5 py-1.5 text-xs border border-slate-300 rounded-lg"
                />
                <input
                  type="text"
                  value={manualLanIp}
                  onChange={(e) => setManualLanIp(e.target.value)}
                  placeholder="IP LAN (192.168.1.200)"
                  className="px-2.5 py-1.5 text-xs border border-slate-300 rounded-lg font-mono"
                />
                <input
                  type="number"
                  value={manualLanPort}
                  onChange={(e) => setManualLanPort(e.target.value)}
                  placeholder="9100"
                  className="px-2.5 py-1.5 text-xs border border-slate-300 rounded-lg font-mono"
                />
              </div>
              <button
                type="button"
                onClick={handleManualSubmit}
                className="w-full min-h-[38px] rounded-lg text-xs font-semibold bg-slate-900 text-white cursor-pointer"
              >
                Simpan Printer
              </button>
            </div>
          )}
        </div>
      )}

      {/* 3. USB / PC / SYSTEM PRINT NAMES LIST */}
      {addConnType === 'system' && (
        <div className="space-y-2.5">
          {isNativeAndroid ? (
            <div className="bg-white border border-slate-200 rounded-xl overflow-hidden divide-y divide-slate-100">
              <button
                type="button"
                disabled={!hasNativeApkSystemPrintBridge()}
                onClick={() =>
                  quickAddPrinter({
                    name: 'Printer Sistem Android',
                    connectionType: 'system',
                    address: 'Android Print Service',
                    useAndroidSystemPrint: true
                  })
                }
                className="w-full px-3.5 py-3 min-h-[48px] flex items-center justify-between text-left hover:bg-blue-50/60 cursor-pointer disabled:opacity-50"
              >
                <span className="text-sm font-medium text-slate-900">Layanan Cetak Android (Mopria / Sharing)</span>
                <span className="flex items-center gap-2 shrink-0">
                  <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-amber-50 text-amber-800">Dialog</span>
                  <span className="text-slate-400 text-base">›</span>
                </span>
              </button>
            </div>
          ) : (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2 bg-slate-50 border border-slate-200 rounded-xl px-3 py-2 text-[11px]">
                <span className="text-slate-600">
                  {agentOnline
                    ? `Print Agent PC aktif (${agentPrinters.length} printer terdeteksi).`
                    : 'Aktifkan service Print Agent agar cetak USB/PC berjalan langsung tanpa dialog.'}
                </span>
                <button
                  type="button"
                  onClick={() => setShowAgentGuide((v) => !v)}
                  className="font-semibold text-blue-600 hover:underline cursor-pointer shrink-0"
                >
                  {showAgentGuide ? 'Tutup Panduan' : 'Panduan Aktivasi Service PC'}
                </button>
              </div>

              {(agentPrinters.length > 0 || osDetectedPrinters.length > 0) ? (
                <div className="bg-white border border-slate-200 rounded-xl overflow-hidden divide-y divide-slate-100">
                  {(agentPrinters.length > 0 ? agentPrinters : osDetectedPrinters).map((p) => (
                    <button
                      key={p.name}
                      type="button"
                      onClick={() =>
                        quickAddPrinter({
                          name: p.name,
                          connectionType: 'system',
                          address: agentOnline ? `PC: ${p.name}` : 'Driver OS / USB',
                          agentPrinterName: agentOnline ? p.name : undefined
                        })
                      }
                      className="w-full px-3.5 py-3 min-h-[46px] flex items-center justify-between text-left hover:bg-blue-50/60 cursor-pointer"
                    >
                      <span className="text-sm font-medium text-slate-900 truncate">{p.name}</span>
                      <span className="text-slate-400 text-base">›</span>
                    </button>
                  ))}
                </div>
              ) : (
                <div className="bg-white border border-slate-200 rounded-xl p-4 text-xs text-slate-500 text-center space-y-2">
                  <div>Belum ada printer komputer terdeteksi otomatis.</div>
                  <button
                    type="button"
                    onClick={() => setShowAgentGuide(true)}
                    className="text-xs font-semibold text-blue-600 hover:underline cursor-pointer"
                  >
                    Hubungkan Penghubung Printer PC
                  </button>
                </div>
              )}

              <button
                type="button"
                onClick={() => setShowManualAdd((v) => !v)}
                className="text-xs font-semibold text-blue-600 hover:underline cursor-pointer"
              >
                {showManualAdd ? 'Tutup Input Manual' : '+ Ketik Nama Printer Manual'}
              </button>

              {showManualAdd && (
                <div className="bg-white border border-slate-200 rounded-xl p-3 flex gap-2">
                  <input
                    type="text"
                    value={manualName}
                    onChange={(e) => setManualName(e.target.value)}
                    placeholder="Contoh: EPSON TM-T82"
                    className="flex-1 min-w-0 px-2.5 py-1.5 text-xs border border-slate-300 rounded-lg"
                  />
                  <button
                    type="button"
                    onClick={handleManualSubmit}
                    className="px-3 py-1.5 rounded-lg text-xs font-semibold bg-slate-900 text-white cursor-pointer"
                  >
                    Simpan
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </div>
  )

  // Clean Printer Detail Panel (Right column on Tablet/Desktop, Drill-Down screen on Smartphone)
  const renderDetailPanel = () => {
    if (!selectedPrinter) {
      return (
        <div className="bg-white border border-slate-200 rounded-xl p-8 text-center space-y-3">
          <div className="text-sm font-semibold text-slate-800">Belum Ada Printer Dipilih</div>
          <p className="text-xs text-slate-500">
            Pilih printer dari daftar di sebelah kiri, atau tambah printer baru untuk mulai mencetak.
          </p>
          <button
            type="button"
            onClick={openAddPanel}
            className="px-4 py-2 rounded-lg text-xs font-semibold bg-blue-600 hover:bg-blue-700 text-white cursor-pointer"
          >
            + Tambah Printer
          </button>
        </div>
      )
    }

    const linkedStations = isFnbMode ? getLinkedStationsForPrinter(selectedPrinter) : []
    const isDialogOnly = Boolean(
      selectedPrinter.useAndroidSystemPrint ||
        (isNativeAndroid && selectedPrinter.connectionType === 'system' && !selectedPrinter.agentUrl)
    )

    return (
      <div className="space-y-3">
        {/* Header */}
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5 min-w-0">
            <button
              type="button"
              onClick={() => setActivePane('list')}
              className="min-h-[36px] px-2.5 py-1 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 shrink-0 cursor-pointer"
            >
              ‹ Daftar Printer
            </button>
            <div className="min-w-0">
              <h4 className="text-sm font-bold text-slate-900 truncate">{selectedPrinter.name}</h4>
              <div className="text-[11px] text-slate-500 truncate">
                {formatConnLabel(selectedPrinter)} • {isDialogOnly ? 'Dialog Android' : 'Silent'}
              </div>
            </div>
          </div>
          <button
            type="button"
            disabled={testingPrinterId === selectedPrinter.id}
            onClick={() => handleTestPrint(selectedPrinter)}
            className="min-h-[36px] px-3 py-1.5 rounded-lg text-xs font-semibold bg-slate-900 hover:bg-slate-800 text-white cursor-pointer disabled:opacity-50 shrink-0"
          >
            {testingPrinterId === selectedPrinter.id ? 'Mencetak...' : 'Uji Cetak'}
          </button>
        </div>

        {/* Clean Settings List */}
        <div className="bg-white border border-slate-200 rounded-xl overflow-hidden divide-y divide-slate-100 shadow-2xs">
          {/* Role: Receipt */}
          <div className="px-4 py-3 flex items-center justify-between gap-3">
            <div>
              <div className="text-xs font-semibold text-slate-900">Cetak Struk Kasir</div>
              <div className="text-[11px] text-slate-500">Jadikan printer utama untuk struk belanja</div>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={Boolean(selectedPrinter.roles.receipt)}
              onClick={() => handleToggleReceiptRole(selectedPrinter)}
              className={`w-11 h-6 rounded-full transition-colors p-0.5 cursor-pointer shrink-0 ${
                selectedPrinter.roles.receipt ? 'bg-blue-600' : 'bg-slate-200'
              }`}
            >
              <span
                className={`block w-5 h-5 rounded-full bg-white shadow transition-transform ${
                  selectedPrinter.roles.receipt ? 'translate-x-5' : 'translate-x-0'
                }`}
              />
            </button>
          </div>

          {/* Linked Production Stations Read-Only Summary (Single-Door UX: managed in Stasiun Produksi) */}
          {isFnbMode && (
            <div className="px-4 py-3 flex items-start justify-between gap-3">
              <div>
                <div className="text-xs font-semibold text-slate-900">Stasiun Produksi Terhubung</div>
                <div className="text-[11px] text-slate-500">
                  {linkedStations.length > 0
                    ? linkedStations.map((st) => `${st.icon || '🍳'} ${st.name}`).join(', ')
                    : 'Atur pembagian dapur, bar, & kategori di menu Stasiun Produksi.'}
                </div>
              </div>
              <span className="text-[11px] font-medium px-2 py-0.5 rounded-full bg-slate-100 text-slate-600 shrink-0">
                {linkedStations.length > 0 ? `${linkedStations.length} stasiun` : 'Kosong'}
              </span>
            </div>
          )}

          {/* Paper Size */}
          <div className="px-4 py-3 flex items-center justify-between gap-3">
            <label className="text-xs font-semibold text-slate-900">Ukuran Kertas</label>
            <select
              value={selectedPrinter.paperSize}
              onChange={(e) =>
                handleUpdateCalibration(selectedPrinter.id, { paperSize: e.target.value as PaperSize })
              }
              className="px-2.5 py-1.5 text-xs border border-slate-200 rounded-lg bg-slate-50 text-slate-800 font-medium"
            >
              {PAPER_SIZE_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>

          {/* Collapsible Calibration */}
          <div>
            <button
              type="button"
              onClick={() => setShowCalibration((v) => !v)}
              className="w-full px-4 py-3 flex items-center justify-between text-left hover:bg-slate-50 cursor-pointer"
            >
              <span className="text-xs font-medium text-slate-600">Kalibrasi Posisi &amp; Margin</span>
              <span className="text-xs text-slate-400">{showCalibration ? '▲' : '▼'}</span>
            </button>
            {showCalibration && (
              <div className="px-4 pb-3 pt-1 grid grid-cols-1 sm:grid-cols-3 gap-2.5 bg-slate-50/70">
                <div>
                  <label className="block text-[11px] font-medium text-slate-600 mb-1">Posisi Kertas</label>
                  <select
                    value={selectedPrinter.paperAlignment || 'auto'}
                    onChange={(e) =>
                      handleUpdateCalibration(selectedPrinter.id, {
                        paperAlignment: e.target.value as PaperAlignment
                      })
                    }
                    className="w-full px-2 py-1.5 text-xs border border-slate-200 rounded-lg bg-white"
                  >
                    <option value="auto">Otomatis</option>
                    <option value="left">Rata Kiri</option>
                    <option value="center">Rata Tengah</option>
                    <option value="right">Rata Kanan</option>
                  </select>
                </div>
                <div>
                  <label className="block text-[11px] font-medium text-slate-600 mb-1">Geser Samping (mm)</label>
                  <input
                    type="number"
                    min="0"
                    max="80"
                    step="0.5"
                    value={selectedPrinter.paperOffsetMm ?? 0}
                    onChange={(e) =>
                      handleUpdateCalibration(selectedPrinter.id, {
                        paperOffsetMm: Math.max(0, parseFloat(e.target.value) || 0)
                      })
                    }
                    className="w-full px-2 py-1.5 text-xs border border-slate-200 rounded-lg bg-white"
                  />
                </div>
                <div>
                  <label className="block text-[11px] font-medium text-slate-600 mb-1">Geser Atas (mm)</label>
                  <input
                    type="number"
                    min="0"
                    max="80"
                    step="0.5"
                    value={selectedPrinter.paperTopOffsetMm ?? 0}
                    onChange={(e) =>
                      handleUpdateCalibration(selectedPrinter.id, {
                        paperTopOffsetMm: Math.max(0, parseFloat(e.target.value) || 0)
                      })
                    }
                    className="w-full px-2 py-1.5 text-xs border border-slate-200 rounded-lg bg-white"
                  />
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Delete Action */}
        <div className="pt-1 flex justify-end">
          <button
            type="button"
            onClick={() => handleDeletePrinter(selectedPrinter.id)}
            className="min-h-[38px] px-3 py-1.5 rounded-lg text-xs font-semibold text-rose-600 hover:bg-rose-50 border border-rose-200/80 cursor-pointer"
          >
            Hapus Printer
          </button>
        </div>
      </div>
    )
  }

  return (
    <div className="space-y-3">
      {renderAgentGuide()}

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

      {activePane === 'list'
        ? renderMasterList()
        : activePane === 'add'
        ? renderAddPrinterPanel()
        : renderDetailPanel()}
    </div>
  )
}
