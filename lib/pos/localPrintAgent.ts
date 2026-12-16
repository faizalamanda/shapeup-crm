// Client connector for ShapeUp Local Print Agent (localhost:19191)
// Enables Desktop PWA/Browser to auto-discover OS printers and silent-print ESC/POS to USB or LAN:9100.

export const LOCAL_PRINT_AGENT_URL = 'http://127.0.0.1:19191'

export interface AgentPrinterInfo {
  name: string
  driverName?: string
  portName?: string
  isDefault?: boolean
}

export interface AgentDiscoveryResult {
  connected: boolean
  platform?: string
  printers: AgentPrinterInfo[]
  error?: string
}

export interface ApkLanPrinterInfo {
  ip: string
  port: number
  name?: string
}

/**
 * Checks whether the ShapeUp Android APK has the native WiFi/LAN TCP print bridge (`AndroidPrinter.printLan`).
 */
export function hasNativeApkLanBridge(): boolean {
  if (typeof window === 'undefined') return false
  const ap = (window as Window & { AndroidPrinter?: { printLan?: unknown } }).AndroidPrinter
  return typeof ap?.printLan === 'function'
}

/**
 * Scans local WiFi subnet for TCP port 9100 printers using the APK native bridge (if supported).
 */
export async function scanApkLanPrinters(): Promise<ApkLanPrinterInfo[]> {
  if (typeof window === 'undefined') return []
  try {
    const ap = (window as Window & { AndroidPrinter?: { scanLanPrinters?: () => string } }).AndroidPrinter
    if (typeof ap?.scanLanPrinters !== 'function') return []
    const raw = ap.scanLanPrinters()
    if (!raw) return []
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return []
    return parsed
      .filter((item) => item && typeof item.ip === 'string' && item.ip.trim())
      .map((item) => ({
        ip: String(item.ip).trim(),
        port: Number(item.port) || 9100,
        name: item.name ? String(item.name).trim() : undefined
      }))
  } catch {
    return []
  }
}

async function fetchWithTimeout(url: string, init: RequestInit = {}, timeoutMs = 900): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetch(url, { ...init, signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Checks if ShapeUp Local Print Agent is running on the cashier PC and fetches OS printers.
 */
export async function discoverLocalAgentPrinters(): Promise<AgentDiscoveryResult> {
  if (typeof window === 'undefined') {
    return { connected: false, printers: [] }
  }
  try {
    const res = await fetchWithTimeout(`${LOCAL_PRINT_AGENT_URL}/printers`, { method: 'GET' }, 900)
    if (!res.ok) {
      return { connected: false, printers: [], error: `HTTP ${res.status}` }
    }
    const data = (await res.json().catch(() => null)) as {
      ok?: boolean
      platform?: string
      printers?: AgentPrinterInfo[]
    } | null
    if (!data?.ok) {
      return { connected: false, printers: [] }
    }
    return {
      connected: true,
      platform: data.platform,
      printers: Array.isArray(data.printers) ? data.printers : []
    }
  } catch {
    return { connected: false, printers: [] }
  }
}

/**
 * Sends raw ESC/POS Base64 bytes to the Local Print Agent for silent OS USB or TCP LAN:9100 printing.
 */
export async function printViaLocalAgent(params: {
  rawBase64: string
  printerName?: string
  lanIp?: string
  lanPort?: number
}): Promise<{ success: boolean; message?: string }> {
  // Fast-path for Native Android APK: use AndroidPrinter.printLan(base64, ip, port) instead of localhost PC Agent
  if (typeof window !== 'undefined' && params.lanIp) {
    const ap = (
      window as Window & {
        AndroidPrinter?: {
          printLan?: (base64Data: string, ip: string, port: number) => string
        }
      }
    ).AndroidPrinter

    if (ap) {
      if (typeof ap.printLan === 'function') {
        try {
          const port = params.lanPort || 9100
          const resultStr = ap.printLan(params.rawBase64, params.lanIp, port)
          const ok = resultStr === 'SUCCESS' || (typeof resultStr === 'string' && resultStr.startsWith('SUCCESS'))
          if (ok) {
            return { success: true, message: `✓ Struk dikirim ke LAN (${params.lanIp}:${port})` }
          }
          return {
            success: false,
            message: resultStr || `Gagal mencetak ke printer LAN ${params.lanIp}:${port}`
          }
        } catch (err: unknown) {
          return {
            success: false,
            message: err instanceof Error ? err.message : 'Gagal menjalankan cetak LAN di APK Android'
          }
        }
      }

      return {
        success: false,
        message: 'APK Android versi ini belum mendukung cetak WiFi/LAN langsung. Perbarui APK atau gunakan printer Bluetooth.'
      }
    }
  }

  try {
    const res = await fetchWithTimeout(
      `${LOCAL_PRINT_AGENT_URL}/print`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(params)
      },
      5000
    )
    const data = (await res.json().catch(() => null)) as { ok?: boolean; error?: string; message?: string } | null
    if (!res.ok || !data?.ok) {
      return { success: false, message: data?.error || `Agent gagal mencetak (HTTP ${res.status})` }
    }
    return { success: true, message: data.message || 'Berhasil dicetak via Local Print Agent' }
  } catch (err: unknown) {
    return {
      success: false,
      message: err instanceof Error ? err.message : 'Local Print Agent tidak merespons'
    }
  }
}

