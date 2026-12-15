"use client"

import React, { useState, useMemo } from 'react'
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
  type AndroidPairedPrinter,
  type ReceiptData
} from '@/lib/pos/printerAdapter'
import {
  type DevicePrinterEntry,
  detectDevicePlatformLabel,
  getOrCreatePrinterDeviceId,
  isLikelyPrinterBluetoothDevice
} from '@/lib/pos/devicePrinterRegistry'
import { ProductionStation } from '@/lib/pos/productionRoutingService'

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

interface Props {
  businessId?: string
  printers: DevicePrinterEntry[]
  onUpdatePrinters: (next: DevicePrinterEntry[]) => void
  onActivateCashierPrinter: (printer: DevicePrinterEntry) => void
  modularStations: ProductionStation[]
  onStationsChanged: () => void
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
  onStationsChanged,
  sampleReceipt,
  isNativeAndroid,
  androidPairedList,
  onRefreshAndroidPaired
}: Props) {
  const platformLabel = useMemo(() => detectDevicePlatformLabel(), [])
  const deviceId = useMemo(() => getOrCreatePrinterDeviceId(), [])

  // Add Printer Drawer State (inside Daftar Printer tab)
  const [showAddForm, setShowAddForm] = useState(false)
  const [addConnType, setAddConnType] = useState<ConnectionType>(isNativeAndroid ? 'bluetooth' : 'system')
  const [addName, setAddName] = useState('')
  const [addLanIp, setAddLanIp] = useState('')
  const [addLanPort, setAddLanPort] = useState('9100')
  const [addPaperSize, setAddPaperSize] = useState<PaperSize>('58mm')
  const [addRoleReceipt, setAddRoleReceipt] = useState(true)
  const [addStationIds, setAddStationIds] = useState<string[]>([])
  const [showAllBtDevices, setShowAllBtDevices] = useState(false)
  const [selectedAndroidBt, setSelectedAndroidBt] = useState<AndroidPairedPrinter | null>(null)
  const [osDetectedPrinters, setOsDetectedPrinters] = useState<Array<{ name: string; isDefault?: boolean }>>([])
  const [osScanNote, setOsScanNote] = useState<string | null>(null)
  const [isAddingBusy, setIsAddingBusy] = useState(false)
  const [addError, setAddError] = useState<string | null>(null)

  // Card Calibration / Test State
  const [editingPrinterId, setEditingPrinterId] = useState<string | null>(null)
  const [testingPrinterId, setTestingPrinterId] = useState<string | null>(null)
  const [statusFeedback, setStatusFeedback] = useState<{ type: 'ok' | 'err'; msg: string } | null>(null)

  const filteredAndroidBt = useMemo(() => {
    if (showAllBtDevices) return androidPairedList
    return androidPairedList.filter((d) => isLikelyPrinterBluetoothDevice(d.name))
  }, [androidPairedList, showAllBtDevices])

  const openAddPanel = async () => {
    setAddError(null)
    setAddName('')
    setAddLanIp('')
    setAddLanPort('9100')
    setSelectedAndroidBt(null)
    setAddRoleReceipt(printers.length === 0)
    setAddStationIds([])
    setShowAddForm(true)

    if (isNativeAndroid) {
      onRefreshAndroidPaired()
    } else {
      const scan = await getSystemPrinters()
      if (scan.supported && scan.printers.length > 0) {
        setOsDetectedPrinters(scan.printers)
        setOsScanNote(null)
      } else {
        setOsDetectedPrinters([])
        setOsScanNote('Browser membatasi baca otomatis driver OS. Beri nama label atau pilih model di bawah.')
      }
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
          roles: { receipt: addRoleReceipt, stationIds: addStationIds },
          deviceId,
          deviceLabel: platformLabel,
          isDefaultCashier: addRoleReceipt,
          createdAt: Date.now()
        }
        saveNewPrinterEntry(entry)
        return
      }

      if (!isWebBluetoothSupported()) {
        setAddError('Web Bluetooth tidak didukung di browser ini. Gunakan Google Chrome.')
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
          roles: { receipt: addRoleReceipt, stationIds: addStationIds },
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
      const ip = addLanIp.trim()
      if (!ip) {
        setAddError('Alamat IP printer WiFi/LAN wajib diisi (contoh: 192.168.1.200).')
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
        roles: { receipt: addRoleReceipt, stationIds: addStationIds },
        deviceId,
        deviceLabel: platformLabel,
        isDefaultCashier: addRoleReceipt,
        createdAt: Date.now()
      }
      saveNewPrinterEntry(entry)
      return
    }

    // System / OS / USB
    const labelName = addName.trim() || 'Printer Sistem (OS / USB)'
    const entry: DevicePrinterEntry = {
      id: `prt-${Date.now().toString(36)}`,
      name: labelName,
      connectionType: 'system',
      address: 'Driver OS / USB',
      paperSize: addPaperSize,
      paperAlignment: 'auto',
      paperOffsetMm: 0,
      paperTopOffsetMm: 0,
      roles: { receipt: addRoleReceipt, stationIds: addStationIds },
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
    if (entry.roles.stationIds.length > 0) {
      syncStationsToPrinter(entry, entry.roles.stationIds)
    }
    setShowAddForm(false)
    setStatusFeedback({ type: 'ok', msg: `Printer "${entry.name}" ditambahkan untuk perangkat ini.` })
  }

  const syncStationsToPrinter = async (
    printer: DevicePrinterEntry,
    stationIds: string[],
    mode: 'assign' | 'unassign' = 'assign'
  ) => {
    const conn = printer.connectionType === 'pdf' ? 'system' : printer.connectionType
    const headers: Record<string, string> = { 'Content-Type': 'application/json' }
    if (businessId) headers['x-business-id'] = businessId

    for (const stId of stationIds) {
      const st = modularStations.find((s) => s.id === stId)
      if (!st) continue
      try {
        await fetch('/api/pos/stations', {
          method: 'POST',
          headers,
          body: JSON.stringify({
            action: 'save',
            id: st.id,
            name: st.name,
            code: st.code,
            icon: st.icon,
            paper_size: mode === 'assign' ? printer.paperSize : (st.paper_size || '58mm'),
            printer_connection_type: mode === 'assign' ? conn : 'same_as_cashier',
            printer_name: mode === 'assign' ? printer.name : null
          })
        })
      } catch {
        // Non-blocking sync
      }
    }
    onStationsChanged()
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
    setStatusFeedback({ type: 'ok', msg: `"${printer.name}" diaktifkan sebagai printer Struk Kasir.` })
  }

  const handleToggleStationRole = (printer: DevicePrinterEntry, stationId: string) => {
    const exists = printer.roles.stationIds.includes(stationId)
    const nextStationIds = exists
      ? printer.roles.stationIds.filter((id) => id !== stationId)
      : [...printer.roles.stationIds, stationId]

    const nextList = printers.map((p) =>
      p.id === printer.id ? { ...p, roles: { ...p.roles, stationIds: nextStationIds } } : p
    )
    onUpdatePrinters(nextList)
    syncStationsToPrinter(printer, [stationId], exists ? 'unassign' : 'assign')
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
      const adapter = getPrinterAdapter(printer.connectionType)
      const testReceipt: ReceiptData = {
        ...sampleReceipt,
        paperSize: printer.paperSize,
        paperAlignment: printer.paperAlignment || 'auto',
        paperOffsetMm: printer.paperOffsetMm ?? 0,
        paperTopOffsetMm: printer.paperTopOffsetMm ?? 0,
        note: `TEST PRINT — ${printer.name} (${printer.paperSize})`
      }
      const res = await adapter.print(testReceipt, printer.paperSize)
      if (res.success) {
        setStatusFeedback({ type: 'ok', msg: `Test print berhasil dikirim ke "${printer.name}".` })
      } else {
        setStatusFeedback({ type: 'err', msg: res.message || `Gagal test print ke "${printer.name}".` })
      }
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : 'Gagal menjalankan test print.'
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
      {/* Top Device Context & + Tambah Printer Bar (Zoho POS Style) */}
      <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-gray-200">
        <div>
          <div className="flex items-center gap-2">
            <h3 className="text-sm font-bold text-gray-900">Daftar Printer Perangkat</h3>
            <span className="text-[11px] font-semibold px-2 py-0.5 rounded-full bg-slate-100 text-slate-700 border border-slate-200">
              {platformLabel}
            </span>
          </div>
          <p className="text-xs text-gray-500 mt-0.5">
            Atur printer di perangkat ini dan tentukan apa yang dicetak di masing-masing printer.
          </p>
        </div>

        <button
          type="button"
          onClick={() => (showAddForm ? setShowAddForm(false) : openAddPanel())}
          className="px-3.5 py-2 rounded-lg text-xs font-bold bg-gray-900 hover:bg-gray-800 text-white transition-colors cursor-pointer shrink-0"
        >
          {showAddForm ? 'Tutup Form Tambah' : '+ Tambah Printer'}
        </button>
      </div>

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
          <div className="flex items-center justify-between">
            <span className="text-xs font-bold text-gray-900 uppercase tracking-wider">
              Tambah Printer Baru ke Perangkat Ini
            </span>
          </div>

          {/* Connection Type Selector */}
          <div className="grid grid-cols-3 gap-2">
            {(
              [
                { id: 'system', label: 'USB / Sistem OS', desc: 'Driver PC / Kabel' },
                { id: 'bluetooth', label: 'Bluetooth', desc: 'Thermal Portable' },
                { id: 'lan', label: 'WiFi / LAN', desc: 'IP & Port 9100' }
              ] as const
            ).map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => {
                  setAddConnType(opt.id)
                  setAddError(null)
                }}
                className={`p-2.5 rounded-lg border text-left transition-all cursor-pointer ${
                  addConnType === opt.id
                    ? 'bg-white border-gray-900 ring-1 ring-gray-900'
                    : 'bg-white/60 border-gray-200 hover:bg-white'
                }`}
              >
                <div className="text-xs font-bold text-gray-900">{opt.label}</div>
                <div className="text-[11px] text-gray-500">{opt.desc}</div>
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
                        ? 'Belum ada perangkat Bluetooth ter-pair di Android. Pasangkan printer di Pengaturan Bluetooth dulu.'
                        : 'Tidak ada perangkat yang terdeteksi sebagai printer. Coba tampilkan semua perangkat di bawah.'}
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
                <p className="text-xs text-gray-600">
                  Klik <strong>Simpan &amp; Hubungkan</strong> di bawah untuk membuka pemilih perangkat Web Bluetooth Chrome.
                </p>
              )}
            </div>
          )}

          {addConnType === 'lan' && (
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 bg-white p-3 rounded-lg border border-gray-200">
              <div className="sm:col-span-1">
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
                  onChange={(e) => setAddLanIp(e.target.value)}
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
              <p className="sm:col-span-3 text-[11px] text-amber-700 bg-amber-50 px-2.5 py-1.5 rounded border border-amber-200">
                Di PC PWA, pastikan driver printer network sudah terpasang di OS. Untuk cetak TCP 9100 langsung dari APK Android akan aktif pada update APK Tahap 2.
              </p>
            </div>
          )}

          {addConnType === 'system' && (
            <div className="space-y-2.5 bg-white p-3 rounded-lg border border-gray-200">
              {osDetectedPrinters.length > 0 && (
                <div>
                  <div className="text-[11px] font-semibold text-gray-700 mb-1">Terdeteksi dari Sistem OS:</div>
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
                  onChange={(e) => setAddName(e.target.value)}
                  placeholder="Mis. Kasir USB - EPSON TM-T82"
                  className="w-full px-2.5 py-1.5 text-xs border border-gray-300 rounded-lg"
                />
              </div>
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
              {osScanNote && <p className="text-[11px] text-gray-500">{osScanNote}</p>}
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
              <label className="block text-[11px] font-semibold text-gray-700 mb-1">Cetak Apa di Printer Ini?</label>
              <div className="space-y-1.5 pt-0.5">
                <label className="flex items-center gap-2 text-xs text-gray-800 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={addRoleReceipt}
                    onChange={(e) => setAddRoleReceipt(e.target.checked)}
                    className="rounded border-gray-300"
                  />
                  <span>Struk Kasir (Receipt Pelanggan)</span>
                </label>
                {modularStations.map((st) => (
                  <label key={st.id} className="flex items-center gap-2 text-xs text-gray-700 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={addStationIds.includes(st.id)}
                      onChange={(e) =>
                        setAddStationIds((prev) =>
                          e.target.checked ? [...prev, st.id] : prev.filter((id) => id !== st.id)
                        )
                      }
                      className="rounded border-gray-300"
                    />
                    <span>
                      {st.icon || '🍳'} Tiket {st.name}
                    </span>
                  </label>
                ))}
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

      {/* Registered Printers List (Moka POS Role Matrix) */}
      <div className="space-y-3">
        {printers.map((printer) => {
          const isEditing = editingPrinterId === printer.id
          const dims = resolvePaperDimensions(printer.paperSize)
          return (
            <div
              key={printer.id}
              className={`rounded-xl border p-4 transition-all ${
                printer.roles.receipt
                  ? 'bg-white border-gray-900 shadow-xs'
                  : 'bg-white border-gray-200'
              }`}
            >
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-bold text-gray-900 truncate">{printer.name}</span>
                    <span className={`text-[10px] font-bold px-2 py-0.5 rounded border ${connBadge(printer.connectionType)}`}>
                      {connLabel(printer.connectionType)}
                    </span>
                    <span className="text-[10px] font-semibold px-2 py-0.5 rounded bg-gray-100 text-gray-700 border border-gray-200">
                      {dims.displayLabel}
                    </span>
                    {printer.roles.receipt && (
                      <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-emerald-600 text-white">
                        Aktif: Struk Kasir
                      </span>
                    )}
                  </div>
                  {printer.address && (
                    <div className="text-[11px] text-gray-500 font-mono mt-0.5">{printer.address}</div>
                  )}
                </div>

                {/* Quick Actions */}
                <div className="flex items-center gap-1.5 shrink-0">
                  <button
                    type="button"
                    disabled={testingPrinterId === printer.id}
                    onClick={() => handleTestPrint(printer)}
                    className="px-2.5 py-1.5 rounded-lg text-xs font-semibold border border-gray-300 text-gray-700 hover:bg-gray-50 cursor-pointer disabled:opacity-50"
                  >
                    {testingPrinterId === printer.id ? 'Mencetak...' : 'Test Print'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setEditingPrinterId(isEditing ? null : printer.id)}
                    className="px-2.5 py-1.5 rounded-lg text-xs font-semibold border border-gray-300 text-gray-700 hover:bg-gray-50 cursor-pointer"
                  >
                    {isEditing ? 'Tutup' : 'Kalibrasi'}
                  </button>
                  <button
                    type="button"
                    onClick={() => handleDeletePrinter(printer.id)}
                    className="px-2.5 py-1.5 rounded-lg text-xs font-semibold text-rose-600 hover:bg-rose-50 cursor-pointer"
                  >
                    Hapus
                  </button>
                </div>
              </div>

              {/* Moka POS Style: "Ngeprint Apa di Mana" */}
              <div className="mt-3 pt-3 border-t border-gray-100 flex flex-wrap items-center gap-2">
                <span className="text-[11px] font-bold text-gray-500 uppercase tracking-wide mr-1">
                  Cetak:
                </span>
                <button
                  type="button"
                  onClick={() => handleToggleReceiptRole(printer)}
                  className={`px-2.5 py-1 rounded-full text-xs font-semibold border transition-colors cursor-pointer ${
                    printer.roles.receipt
                      ? 'bg-gray-900 text-white border-gray-900'
                      : 'bg-gray-50 text-gray-600 border-gray-200 hover:bg-gray-100'
                  }`}
                >
                  🧾 Struk Kasir
                </button>

                {modularStations.map((st) => {
                  const assigned = printer.roles.stationIds.includes(st.id)
                  return (
                    <button
                      key={st.id}
                      type="button"
                      onClick={() => handleToggleStationRole(printer, st.id)}
                      className={`px-2.5 py-1 rounded-full text-xs font-semibold border transition-colors cursor-pointer ${
                        assigned
                          ? 'bg-amber-600 text-white border-amber-600'
                          : 'bg-gray-50 text-gray-600 border-gray-200 hover:bg-gray-100'
                      }`}
                    >
                      {st.icon || '🍳'} {st.name}
                    </button>
                  )
                })}
              </div>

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

