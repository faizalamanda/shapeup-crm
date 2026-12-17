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
  kind?: 'lan' | 'pc-agent' | 'mdns-ipp'
  agentUrl?: string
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
 * Checks whether the ShapeUp Android APK has the native Android PrintManager bridge (`AndroidPrinter.printSystemHtml`).
 */
export function hasNativeApkSystemPrintBridge(): boolean {
  if (typeof window === 'undefined') return false
  const ap = (window as Window & { AndroidPrinter?: { printSystemHtml?: unknown } }).AndroidPrinter
  return typeof ap?.printSystemHtml === 'function'
}

/**
 * Opens Android System Print Spooler (PrintManager) for shared/Mopria/IPP printers just like Chrome Android.
 */
export function printViaAndroidSystem(
  html: string,
  jobName: string = 'ShapeUp POS'
): { success: boolean; message?: string } {
  if (typeof window === 'undefined') {
    return { success: false, message: 'Window tidak tersedia' }
  }
  const ap = (
    window as Window & {
      AndroidPrinter?: {
        printSystemHtml?: (htmlContent: string, job: string) => string
      }
    }
  ).AndroidPrinter

  if (typeof ap?.printSystemHtml !== 'function') {
    return {
      success: false,
      message: 'APK versi ini belum mendukung Printer Sistem Android (Sharing/Mopria). Perbarui APK terlebih dahulu.'
    }
  }

  try {
    const resultStr = ap.printSystemHtml(html, jobName)
    const ok = resultStr === 'SUCCESS' || (typeof resultStr === 'string' && resultStr.startsWith('SUCCESS'))
    if (ok) {
      return { success: true, message: 'Dialog layanan cetak Android dibuka.' }
    }
    return { success: false, message: resultStr || 'Gagal membuka layanan cetak Android.' }
  } catch (err: unknown) {
    return {
      success: false,
      message: err instanceof Error ? err.message : 'Gagal menjalankan layanan cetak Android.'
    }
  }
}

/**
 * Scans local WiFi subnet for thermal LAN (9100), mDNS/IPP, and PC Print Agent (19191) printers via APK native bridge.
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

    const mapped: ApkLanPrinterInfo[] = parsed
      .filter((item) => item && typeof item.ip === 'string' && item.ip.trim())
      .map((item) => ({
        ip: String(item.ip).trim(),
        port: Number(item.port) || 9100,
        name: item.name ? String(item.name).trim() : undefined,
        kind:
          item.kind === 'pc-agent' || item.kind === 'mdns-ipp' || item.kind === 'lan'
            ? item.kind
            : undefined,
        agentUrl: item.agentUrl ? String(item.agentUrl).trim() : undefined
      }))

    // Merge duplicate IP entries where both silent LAN (9100) or PC Agent (19191) and mdns-ipp exist:
    // keep silent transports ('pc-agent' and 'lan' port 9100) and suppress duplicate mdns-ipp on the same IP.
    const lanByIp = new Map<string, ApkLanPrinterInfo>()
    const pcAgentIps = new Set<string>()
    const mdnsNamesByIp = new Map<string, string>()

    for (const item of mapped) {
      if (item.kind === 'pc-agent' && item.agentUrl) {
        pcAgentIps.add(item.ip)
      }
      if (item.kind === 'mdns-ipp' && item.name && !mdnsNamesByIp.has(item.ip)) {
        mdnsNamesByIp.set(item.ip, item.name)
      }
      if ((item.kind === 'lan' || !item.kind) && !lanByIp.has(item.ip)) {
        lanByIp.set(item.ip, item)
      }
    }

    const result: ApkLanPrinterInfo[] = []
    const emittedLanIps = new Set<string>()
    for (const item of mapped) {
      if (item.kind === 'mdns-ipp' && (lanByIp.has(item.ip) || pcAgentIps.has(item.ip))) {
        continue
      }
      if (item.kind === 'lan' || !item.kind) {
        if (emittedLanIps.has(item.ip)) continue
        emittedLanIps.add(item.ip)
        result.push({
          ...item,
          kind: 'lan',
          port: 9100,
          name: item.name || mdnsNamesByIp.get(item.ip)
        })
      } else {
        result.push(item)
      }
    }

    const kindOrder = (k?: ApkLanPrinterInfo['kind']) => (k === 'pc-agent' ? 0 : k === 'lan' || !k ? 1 : 2)
    result.sort((a, b) => kindOrder(a.kind) - kindOrder(b.kind))
    return result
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
 * Fetches installed/shared OS printers from a remote ShapeUp PC Print Agent on the same WiFi/LAN.
 */
export async function discoverRemoteAgentPrinters(pcIpOrUrl: string): Promise<{
  ok: boolean
  printers: ApkLanPrinterInfo[]
  agentUrl: string
  error?: string
}> {
  const raw = pcIpOrUrl.trim().replace(/\/+$/, '')
  if (!raw) {
    return { ok: false, printers: [], agentUrl: '', error: 'Masukkan alamat IP PC terlebih dahulu.' }
  }

  let agentUrl = /^https?:\/\//i.test(raw) ? raw : `http://${raw}`
  try {
    const parsedUrl = new URL(agentUrl)
    if (!parsedUrl.port) {
      parsedUrl.port = '19191'
    }
    agentUrl = parsedUrl.origin
    const hostIp = parsedUrl.hostname

    const res = await fetchWithTimeout(`${agentUrl}/printers`, { method: 'GET' }, 2200)
    if (!res.ok) {
      return {
        ok: false,
        printers: [],
        agentUrl,
        error: `PC Print Agent merespons HTTP ${res.status}.`
      }
    }
    const data = (await res.json().catch(() => null)) as {
      ok?: boolean
      printers?: AgentPrinterInfo[]
    } | null
    if (!data?.ok || !Array.isArray(data.printers)) {
      return {
        ok: false,
        printers: [],
        agentUrl,
        error: 'Respons dari PC Print Agent tidak valid.'
      }
    }

    const printers: ApkLanPrinterInfo[] = data.printers
      .filter((p) => p && typeof p.name === 'string' && p.name.trim())
      .map((p) => ({
        ip: hostIp,
        port: Number(parsedUrl.port) || 19191,
        name: p.name.trim(),
        kind: 'pc-agent' as const,
        agentUrl
      }))

    return { ok: true, printers, agentUrl }
  } catch {
    return {
      ok: false,
      printers: [],
      agentUrl,
      error: `Tidak dapat menghubungi ${agentUrl}. Pastikan shapeup-print-agent.mjs berjalan di PC dan Firewall mengizinkan port 19191.`
    }
  }
}

/**
 * Sends raw ESC/POS Base64 bytes to the Local Print Agent for silent OS USB or TCP LAN:9100 printing.
 */
export async function printViaLocalAgent(params: {
  rawBase64: string
  printerName?: string
  agentUrl?: string
  lanIp?: string
  lanPort?: number
}): Promise<{ success: boolean; message?: string }> {
  // Fast-path for Native Android APK: route PC Agent WiFi or direct TCP LAN:9100 via AndroidPrinter bridge
  if (typeof window !== 'undefined' && (params.agentUrl || params.lanIp)) {
    const ap = (
      window as Window & {
        AndroidPrinter?: {
          printLan?: (base64Data: string, ip: string, port: number) => string
          printViaAgentLan?: (base64Data: string, agentUrl: string, printerName: string) => string
        }
      }
    ).AndroidPrinter

    if (ap) {
      if (params.agentUrl && params.printerName) {
        if (typeof ap.printViaAgentLan === 'function') {
          try {
            const resultStr = ap.printViaAgentLan(params.rawBase64, params.agentUrl, params.printerName)
            const ok = resultStr === 'SUCCESS' || (typeof resultStr === 'string' && resultStr.startsWith('SUCCESS'))
            if (ok) {
              return { success: true, message: `✓ Struk dikirim ke PC (${params.printerName})` }
            }
            return {
              success: false,
              message: resultStr || `Gagal mencetak ke printer PC ${params.printerName}`
            }
          } catch (err: unknown) {
            return {
              success: false,
              message: err instanceof Error ? err.message : 'Gagal mengirim ke PC Print Agent'
            }
          }
        }
        return {
          success: false,
          message: 'APK versi ini belum mendukung cetak langsung ke Printer Sharing PC. Perbarui APK terlebih dahulu.'
        }
      }

      if (params.lanIp) {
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
  }

  const targetBaseUrl = (params.agentUrl || LOCAL_PRINT_AGENT_URL).replace(/\/$/, '')
  try {
    const res = await fetchWithTimeout(
      `${targetBaseUrl}/print`,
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

