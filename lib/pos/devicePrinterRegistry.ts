// Per-device POS Printer Registry & Smart Bluetooth Filtering
import {
  PaperSize,
  PaperAlignment,
  ConnectionType,
  isAndroidApp,
  getActiveBluetoothDeviceName,
  getActiveBluetoothDeviceId
} from './printerAdapter'
import { getStoredReceiptSettings } from './receiptSettings'

export interface DevicePrinterRoles {
  receipt: boolean
  kitchenTicket?: boolean
  categoryIds?: string[]
  stationIds: string[]
}

export interface DevicePrinterEntry {
  id: string
  name: string
  connectionType: ConnectionType
  address?: string
  agentPrinterName?: string
  agentUrl?: string
  useAndroidSystemPrint?: boolean
  lanIp?: string
  lanPort?: number
  paperSize: PaperSize
  paperAlignment?: PaperAlignment
  paperOffsetMm?: number
  paperTopOffsetMm?: number
  roles: DevicePrinterRoles
  deviceId: string
  deviceLabel: string
  isDefaultCashier: boolean
  createdAt: number
}

const DEVICE_ID_STORAGE_KEY = 'shapeup_pos_printer_device_id'
const REGISTRY_STORAGE_PREFIX = 'shapeup_pos_device_printers_v1_'

/** Returns or creates a stable device identifier for this browser/APK installation. */
export function getOrCreatePrinterDeviceId(): string {
  if (typeof window === 'undefined') return 'server'
  try {
    const existing = localStorage.getItem(DEVICE_ID_STORAGE_KEY)
    if (existing && existing.trim()) return existing.trim()
    const newId =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `dev-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
    localStorage.setItem(DEVICE_ID_STORAGE_KEY, newId)
    return newId
  } catch {
    return 'default-device'
  }
}

/** Human-readable label for the current POS device environment. */
export function detectDevicePlatformLabel(): string {
  if (typeof window === 'undefined') return 'Perangkat Kasir'
  if (isAndroidApp()) return 'Android POS App (APK)'
  const ua = navigator.userAgent || ''
  const isStandalone =
    window.matchMedia?.('(display-mode: standalone)')?.matches ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true
  if (/Android/i.test(ua)) return isStandalone ? 'Tablet/HP Android (PWA)' : 'Browser Android'
  if (/iPad|iPhone|iPod/i.test(ua)) return isStandalone ? 'iPad/iPhone (PWA)' : 'Browser iOS'
  if (/Windows/i.test(ua)) return isStandalone ? 'PC Windows (PWA Desktop)' : 'PC Windows (Browser)'
  if (/Mac/i.test(ua)) return isStandalone ? 'Mac (PWA Desktop)' : 'Mac (Browser)'
  return isStandalone ? 'Desktop (PWA)' : 'Desktop Browser'
}

const PRINTER_KEYWORDS = [
  'print', 'pos', 'rpp', 'mpt', 'thermal', 'xp-', 'xprinter', 'tm-', 'epson',
  'star', 'sunmi', 'zj-', 'zjiang', 'gp-', 'gprinter', 'bixolon', 'rongta',
  'panda', 'kassen', 'codeshop', 'blueprint', 'epos', '58', '80', 'bt-spp', 'spp'
]

const NON_PRINTER_KEYWORDS = [
  'airpods', 'buds', 'tws', 'earbud', 'headset', 'headphone', 'speaker',
  'jbl', 'sony wh', 'sony wf', 'beats', 'watch', 'band', 'mi band',
  'amazfit', 'garmin', 'car ', 'audio', 'soundbar', 'keyboard', 'mouse'
]

/**
 * Heuristic filter for Android paired Bluetooth devices so headsets/speakers
 * are hidden by default while keeping thermal printers visible.
 */
export function isLikelyPrinterBluetoothDevice(name?: string | null): boolean {
  const n = (name || '').trim().toLowerCase()
  if (!n) return false
  if (NON_PRINTER_KEYWORDS.some((kw) => n.includes(kw))) return false
  if (PRINTER_KEYWORDS.some((kw) => n.includes(kw))) return true
  return false
}

function getRegistryStorageKey(deviceId: string): string {
  return `${REGISTRY_STORAGE_PREFIX}${deviceId}`
}

/**
 * Loads device-scoped printers from localStorage.
 * Automatically seeds 1 backward-compatible printer from existing ReceiptSettings
 * if this device has never opened the new printer list before.
 */
export function loadDevicePrinters(defaultBusinessName: string = 'ShapeUp Store'): DevicePrinterEntry[] {
  if (typeof window === 'undefined') return []
  const deviceId = getOrCreatePrinterDeviceId()
  const deviceLabel = detectDevicePlatformLabel()
  const key = getRegistryStorageKey(deviceId)

  try {
    const raw = localStorage.getItem(key)
    if (raw) {
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed)) {
        return parsed
      }
    }
  } catch {
    // Fall through to seed
  }

  // Backward-compatible seed from existing stored settings (preserves 100% of user's current config)
  const stored = getStoredReceiptSettings(defaultBusinessName)
  const btName = getActiveBluetoothDeviceName()
  const btId = getActiveBluetoothDeviceId()
  const isBt = stored.connectionType === 'bluetooth' || (isAndroidApp() && Boolean(btName || btId))

  const seedEntry: DevicePrinterEntry = {
    id: `seed-${deviceId.slice(0, 8)}`,
    name: isBt ? (btName || 'Printer Thermal Bluetooth') : 'Printer Sistem (OS / USB)',
    connectionType: isBt ? 'bluetooth' : (stored.connectionType || 'system'),
    address: isBt ? (btId || btName || undefined) : 'Default OS Driver',
    paperSize: stored.paperSize || '58mm',
    paperAlignment: stored.paperAlignment || 'auto',
    paperOffsetMm: stored.paperOffsetMm ?? 0,
    paperTopOffsetMm: stored.paperTopOffsetMm ?? 0,
    roles: {
      receipt: true,
      stationIds: []
    },
    deviceId,
    deviceLabel,
    isDefaultCashier: true,
    createdAt: Date.now()
  }

  saveDevicePrinters([seedEntry])
  return [seedEntry]
}

export function saveDevicePrinters(printers: DevicePrinterEntry[]): void {
  if (typeof window === 'undefined') return
  const deviceId = getOrCreatePrinterDeviceId()
  try {
    localStorage.setItem(getRegistryStorageKey(deviceId), JSON.stringify(printers))
  } catch (e) {
    console.warn('Failed saving device printers:', e)
  }
}

