// ShapeUp POS Kitchen Multi-Station Printer Dispatcher
import {
  ConnectionType,
  PrintResult,
  hasPairedBluetoothPrinter,
  requestAndConnectBluetoothPrinter,
  ensureBluetoothPrinterConnection,
  sendBluetoothRawBytes,
  isAndroidApp
} from './printerAdapter'
import {
  KitchenTicketData,
  generateKitchenTicketHtml,
  encodeKitchenTicketToEscPos
} from './kitchenTicketBuilder'
import {
  getStoredKitchenSettings,
  KitchenSettings
} from './kitchenSettings'
import { getStoredReceiptSettings } from './receiptSettings'
import { loadDevicePrinters, type DevicePrinterEntry } from './devicePrinterRegistry'
import {
  printViaLocalAgent,
  hasNativeApkSystemPrintBridge,
  printViaAndroidSystem
} from './localPrintAgent'
import { uint8ArrayToBase64 } from './imageDither'

// Dynamic reference to active BLE write characteristic from printerAdapter
declare const window: any

/**
 * Resolves a local DevicePrinterEntry for a given KitchenTicketData so LAN IP,
 * Local Print Agent USB printer name, and Bluetooth MAC/deviceId are honored per station.
 */
function resolveLocalPrinterForTicket(ticket: KitchenTicketData): DevicePrinterEntry | undefined {
  if (typeof window === 'undefined') return undefined
  try {
    const printers = loadDevicePrinters()
    if (!printers || printers.length === 0) return undefined

    const stId = String(ticket.stationId || '')
    // 1. Match by explicit stationId in printer roles
    const byStation = printers.find((p) => p.roles?.stationIds?.includes(stId))
    if (byStation) return byStation

    // 2. Match by printerDeviceId (local entry id or Bluetooth MAC/deviceId)
    if (ticket.printerDeviceId) {
      const byDevId = printers.find(
        (p) => p.id === ticket.printerDeviceId || p.address === ticket.printerDeviceId
      )
      if (byDevId) return byDevId
    }

    // 3. Match by printerName
    if (ticket.printerName) {
      const targetName = ticket.printerName.trim().toLowerCase()
      const byName = printers.find(
        (p) =>
          p.name.trim().toLowerCase() === targetName ||
          (p.agentPrinterName && p.agentPrinterName.trim().toLowerCase() === targetName)
      )
      if (byName) return byName
    }

    // 3b. Prioritize any dedicated kitchen/station printer before falling back to cashier printer
    const dedicatedKitchenPrinter = printers.find((p) => p.roles?.kitchenTicket)
    if (dedicatedKitchenPrinter) {
      return dedicatedKitchenPrinter
    }

    // 4. If station explicitly uses cashier printer (and no dedicated kitchen printer exists), match default receipt printer
    if (!ticket.printerConnectionType || ticket.printerConnectionType === 'same_as_cashier') {
      return printers.find((p) => p.roles?.receipt || p.isDefaultCashier)
    }
  } catch {
    // Non-blocking fallback
  }
  return undefined
}

export function printKitchenTicketViaIframe(ticket: KitchenTicketData): Promise<PrintResult> {
  return new Promise((resolve) => {
    if (typeof window === 'undefined') {
      resolve({ success: false, message: 'Window tidak tersedia' })
      return
    }

    try {
      let iframe = document.getElementById('pos-kitchen-print-iframe') as HTMLIFrameElement | null
      if (!iframe) {
        iframe = document.createElement('iframe')
        iframe.id = 'pos-kitchen-print-iframe'
        iframe.setAttribute('style', 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden;')
        document.body.appendChild(iframe)
      }

      const iframeDoc = iframe.contentDocument || iframe.contentWindow?.document
      if (!iframeDoc) {
        resolve({ success: false, message: 'Gagal mengakses dokumen printer dapur' })
        return
      }

      const htmlContent = generateKitchenTicketHtml(ticket)

      iframeDoc.open()
      iframeDoc.write(htmlContent)
      iframeDoc.close()

      setTimeout(() => {
        try {
          if (iframe && iframe.contentWindow) {
            iframe.contentWindow.focus()
            iframe.contentWindow.print()
            resolve({ success: true, message: `Nota ${ticket.stationName} berhasil dikirim ke printer sistem.` })
          } else {
            resolve({ success: false, message: 'Window printer tidak merespon' })
          }
        } catch (e: any) {
          resolve({ success: false, message: e.message || 'Gagal memicu pencetakan sistem' })
        }
      }, 350)
    } catch (e: any) {
      resolve({ success: false, message: e.message || 'Gagal menyiapkan dokumen' })
    }
  })
}

/**
 * Prints a single KitchenTicketData using the designated connection type (bluetooth or system iframe).
 */
export async function printSingleKitchenTicket(
  ticket: KitchenTicketData,
  connectionType?: ConnectionType,
  settings?: KitchenSettings
): Promise<PrintResult> {
  const kSettings = settings || getStoredKitchenSettings(ticket.paperSize)
  const localPrinter = resolveLocalPrinterForTicket(ticket)

  // Effective ticket with local paper size if station didn't override
  const effectiveTicket: KitchenTicketData = {
    ...ticket,
    paperSize: ticket.paperSize || localPrinter?.paperSize || '58mm'
  }

  // Resolve station printer connection: a local station/kitchen printer configured on THIS device
  // always wins over shared DB printer_connection_type (safe when Tablet A uses LAN and Tablet B uses Bluetooth).
  let effectiveConn: ConnectionType = 'system'
  const isLocalStationPrinter = Boolean(
    localPrinter &&
      (localPrinter.roles?.stationIds?.includes(String(ticket.stationId || '')) || localPrinter.roles?.kitchenTicket)
  )
  if (isLocalStationPrinter && localPrinter) {
    const localConn = localPrinter.connectionType === 'pdf' ? 'system' : localPrinter.connectionType
    effectiveConn = isAndroidApp()
      ? (localConn === 'lan' || (localConn === 'system' && hasNativeApkSystemPrintBridge()) ? localConn : localPrinter.agentUrl ? 'lan' : 'bluetooth')
      : localConn
  } else if (ticket.printerConnectionType === 'lan') {
    effectiveConn = 'lan'
  } else if (ticket.printerConnectionType === 'bluetooth') {
    effectiveConn = 'bluetooth'
  } else if (ticket.printerConnectionType === 'system') {
    effectiveConn = isAndroidApp()
      ? (localPrinter?.useAndroidSystemPrint && hasNativeApkSystemPrintBridge() ? 'system' : localPrinter?.agentUrl ? 'lan' : 'bluetooth')
      : 'system'
  } else {
    // 'same_as_cashier' fallback to cashier settings (preserving 100% existing 1-printer behavior)
    const fallbackConn = localPrinter?.connectionType || connectionType || getStoredReceiptSettings().connectionType
    effectiveConn = isAndroidApp()
      ? (fallbackConn === 'lan' || (fallbackConn === 'system' && hasNativeApkSystemPrintBridge()) ? fallbackConn : 'bluetooth')
      : fallbackConn
  }

  // 0. PC Agent over WiFi/LAN (e.g., Android APK or Desktop printing silent to a PC's USB/Shared printer)
  const targetAgentUrl = effectiveTicket.agentUrl || localPrinter?.agentUrl
  const targetAgentName = effectiveTicket.agentPrinterName || localPrinter?.agentPrinterName
  if (targetAgentUrl && targetAgentName) {
    const payload = encodeKitchenTicketToEscPos(effectiveTicket, {
      soundBuzzer: effectiveTicket.soundBuzzer ?? kSettings.soundBuzzer,
      autoCut: effectiveTicket.autoCut ?? kSettings.autoCutPaper
    })
    const agentRes = await printViaLocalAgent({
      rawBase64: uint8ArrayToBase64(payload),
      agentUrl: targetAgentUrl,
      printerName: targetAgentName
    })
    if (agentRes.success) {
      return { success: true, message: `✓ Nota ${effectiveTicket.stationName} dikirim ke PC (${targetAgentName}).` }
    }
    return {
      success: false,
      message: agentRes.message || `Gagal mencetak ke PC ${targetAgentName}.`
    }
  }

  // 0b. Native Android System Print Spooler (Sharing / Mopria / IPP)
  if (
    isAndroidApp() &&
    (effectiveConn === 'system' || effectiveTicket.useAndroidSystemPrint || localPrinter?.useAndroidSystemPrint) &&
    hasNativeApkSystemPrintBridge()
  ) {
    const html = generateKitchenTicketHtml(effectiveTicket)
    return printViaAndroidSystem(html, `Tiket ${effectiveTicket.stationName}`)
  }

  // 1. LAN / WiFi Thermal Printer (Direct ESC/POS via Local Print Agent TCP:9100)
  if (effectiveConn === 'lan') {
    const lanIp = ticket.printerLanIp || localPrinter?.lanIp
    const lanPort = ticket.printerLanPort || localPrinter?.lanPort || 9100
    if (!lanIp) {
      return {
        success: false,
        message: `Printer ${effectiveTicket.stationName} belum memiliki alamat IP LAN.`
      }
    }
    const payload = encodeKitchenTicketToEscPos(effectiveTicket, {
      soundBuzzer: effectiveTicket.soundBuzzer ?? kSettings.soundBuzzer,
      autoCut: effectiveTicket.autoCut ?? kSettings.autoCutPaper
    })
    const agentRes = await printViaLocalAgent({
      rawBase64: uint8ArrayToBase64(payload),
      lanIp,
      lanPort
    })
    if (agentRes.success) {
      return { success: true, message: `✓ Nota ${effectiveTicket.stationName} dikirim ke LAN (${lanIp}).` }
    }
    return {
      success: false,
      message: agentRes.message || `Gagal mencetak ke LAN ${lanIp}. Pastikan Penghubung Printer PC berjalan.`
    }
  }

  // 2. Bluetooth Thermal Printer (Multi-device Web Bluetooth Pool & Android SPP Bridge)
  if (effectiveConn === 'bluetooth') {
    try {
      const targetDeviceId = localPrinter?.address || effectiveTicket.printerDeviceId || undefined
      const targetDeviceName = localPrinter?.name || effectiveTicket.printerName || undefined

      const hasPaired = hasPairedBluetoothPrinter()
      if (!hasPaired && !targetDeviceId && !targetDeviceName) {
        const pairRes = await requestAndConnectBluetoothPrinter()
        if (!pairRes.success) {
          if (isAndroidApp()) {
            return { success: false, message: pairRes.error || 'Printer Bluetooth belum dipasangkan.' }
          }
          console.warn('[KitchenPrinter] Bluetooth pairing cancelled, falling back to system print.')
          return printKitchenTicketViaIframe(effectiveTicket)
        }
      }

      const connRes = await ensureBluetoothPrinterConnection(false, targetDeviceId, targetDeviceName)
      if (!connRes.success) {
        if (isAndroidApp()) {
          return { success: false, message: connRes.error || 'Printer Bluetooth tidak terhubung.' }
        }
        console.warn('[KitchenPrinter] Silent reconnect failed, falling back to system print.')
        return printKitchenTicketViaIframe(effectiveTicket)
      }

      // Encode ESC/POS payload with buzzer & cut options
      const payload = encodeKitchenTicketToEscPos(effectiveTicket, {
        soundBuzzer: effectiveTicket.soundBuzzer ?? kSettings.soundBuzzer,
        autoCut: effectiveTicket.autoCut ?? kSettings.autoCutPaper
      })

      // Send ESC/POS bytes directly over Web Bluetooth / Android SPP to target station printer
      const sendRes = await sendBluetoothRawBytes(payload, targetDeviceId, targetDeviceName)
      if (sendRes.success || isAndroidApp()) {
        return sendRes
      }
      console.warn('[KitchenPrinter] Direct bluetooth transmission failed, falling back to iframe print:', sendRes.message)
      return printKitchenTicketViaIframe(effectiveTicket)
    } catch (err: any) {
      if (isAndroidApp()) {
        return { success: false, message: err.message || 'Gagal mencetak nota dapur via Bluetooth.' }
      }
      console.warn('[KitchenPrinter] Bluetooth exception, falling back to iframe:', err)
      return printKitchenTicketViaIframe(effectiveTicket)
    }
  }

  // 3. System / USB / OS Driver: Try Local Print Agent first if a specific OS printer name is configured
  const targetAgentPrinter =
    effectiveTicket.agentPrinterName ||
    localPrinter?.agentPrinterName ||
    (effectiveTicket.printerConnectionType === 'system' ? effectiveTicket.printerName : undefined)

  if (targetAgentPrinter) {
    const payload = encodeKitchenTicketToEscPos(effectiveTicket, {
      soundBuzzer: effectiveTicket.soundBuzzer ?? kSettings.soundBuzzer,
      autoCut: effectiveTicket.autoCut ?? kSettings.autoCutPaper
    })
    const agentRes = await printViaLocalAgent({
      rawBase64: uint8ArrayToBase64(payload),
      printerName: targetAgentPrinter
    })
    if (agentRes.success) {
      return { success: true, message: `✓ Nota ${effectiveTicket.stationName} dikirim ke ${targetAgentPrinter}.` }
    }
  }

  return printKitchenTicketViaIframe(effectiveTicket)
}

export interface DispatchKitchenResult {
  success: boolean
  message: string
  stationResults: Array<{ station: string; stationLabel: string; success: boolean; message?: string }>
}

/**
 * Dispatches all station tickets (Dapur, Bar, etc.) sequentially.
 */
export async function dispatchAllKitchenTickets(
  tickets: KitchenTicketData[],
  connectionType?: ConnectionType,
  settings?: KitchenSettings
): Promise<DispatchKitchenResult> {
  if (!tickets || tickets.length === 0) {
    return {
      success: false,
      message: 'Tidak ada item menu untuk dicetak ke dapur.',
      stationResults: []
    }
  }

  const stationResults: Array<{ station: string; stationLabel: string; success: boolean; message?: string }> = []
  let allSuccess = true

  for (let i = 0; i < tickets.length; i++) {
    const t = tickets[i]
    try {
      const res = await printSingleKitchenTicket(t, connectionType, settings)
      stationResults.push({
        station: t.stationId,
        stationLabel: t.stationLabel,
        success: res.success,
        message: res.message
      })
      if (!res.success) allSuccess = false

      // Slight delay between multi-station print jobs to avoid OS print queue collisions
      if (i < tickets.length - 1) {
        await new Promise((r) => setTimeout(r, 450))
      }
    } catch (err: any) {
      allSuccess = false
      stationResults.push({
        station: t.stationId,
        stationLabel: t.stationLabel,
        success: false,
        message: err.message || 'Gagal mencetak'
      })
    }
  }

  const stationNames = tickets.map(t => t.stationName).join(' & ')
  return {
    success: allSuccess,
    message: allSuccess
      ? `✓ Nota ${stationNames} berhasil dikirim ke antrean cetak.`
      : `⚠️ Beberapa nota dapur gagal dicetak. Periksa status printer.`,
    stationResults
  }
}

