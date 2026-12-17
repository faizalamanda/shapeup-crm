// ShapeUp Local Print Agent (Zero-Dependency Node.js Service)
// Run on cashier PC: node agent.mjs
// Listens on http://127.0.0.1:19191 for OS printer discovery & silent ESC/POS printing (USB/OS & TCP LAN:9100).

import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { execFile } from 'node:child_process'

const PORT = 19191
const HOST = '0.0.0.0'

function setCorsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*')
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
  res.setHeader('Access-Control-Allow-Private-Network', 'true')
}

function sendJson(res, status, payload) {
  setCorsHeaders(res)
  res.writeHead(status, { 'Content-Type': 'application/json' })
  res.end(JSON.stringify(payload))
}

function listOsPrinters() {
  return new Promise((resolve) => {
    const platform = os.platform()
    if (platform === 'win32') {
      execFile(
        'powershell',
        ['-NoProfile', '-Command', 'Get-Printer | Select-Object Name,DriverName,PortName,Default | ConvertTo-Json'],
        { timeout: 4000 },
        (err, stdout) => {
          if (err || !stdout) return resolve([])
          try {
            const parsed = JSON.parse(stdout.trim())
            const arr = Array.isArray(parsed) ? parsed : [parsed]
            resolve(
              arr
                .filter((p) => p && p.Name)
                .map((p) => ({
                  name: String(p.Name),
                  driverName: p.DriverName ? String(p.DriverName) : undefined,
                  portName: p.PortName ? String(p.PortName) : undefined,
                  isDefault: Boolean(p.Default)
                }))
            )
          } catch {
            resolve([])
          }
        }
      )
      return
    }

    // macOS / Linux (CUPS lpstat)
    execFile('lpstat', ['-p', '-d'], { timeout: 4000 }, (err, stdout) => {
      if (err || !stdout) return resolve([])
      const lines = stdout.split('\n')
      let defaultPrinter = ''
      const printers = []
      for (const line of lines) {
        const defMatch = line.match(/system default destination:\s*(.+)/i)
        if (defMatch) defaultPrinter = defMatch[1].trim()
        const pMatch = line.match(/^printer\s+(\S+)\s+/i)
        if (pMatch) printers.push({ name: pMatch[1], isDefault: false })
      }
      resolve(
        printers.map((p) => ({
          ...p,
          isDefault: p.name === defaultPrinter
        }))
      )
    })
  })
}

function printTcpLan(ip, port, buffer) {
  return new Promise((resolve, reject) => {
    const socket = new net.Socket()
    socket.setTimeout(4000)
    socket.on('timeout', () => {
      socket.destroy()
      reject(new Error(`Timeout koneksi ke printer ${ip}:${port}`))
    })
    socket.on('error', (err) => {
      socket.destroy()
      reject(err)
    })
    socket.connect(port, ip, () => {
      socket.write(buffer, () => {
        socket.end()
        resolve()
      })
    })
  })
}

function printToOsRaw(printerName, buffer) {
  return new Promise((resolve, reject) => {
    const tmpFile = path.join(os.tmpdir(), `shapeup_pos_${Date.now()}.bin`)
    fs.writeFileSync(tmpFile, buffer)

    const cleanup = () => {
      try {
        fs.unlinkSync(tmpFile)
      } catch {}
    }

    const platform = os.platform()
    if (platform === 'win32') {
      // Send raw ESC/POS bytes to Windows Spooler via .NET Win32 RawPrinterHelper
      const safeName = String(printerName).replace(/'/g, "''")
      const safePath = tmpFile.replace(/'/g, "''")
      const psScript = `
$code = @"
using System;
using System.Runtime.InteropServices;
public class RawPrinter {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Ansi)]
  public class DOCINFOA { [MarshalAs(UnmanagedType.LPStr)] public string pDocName; [MarshalAs(UnmanagedType.LPStr)] public string pOutputFile; [MarshalAs(UnmanagedType.LPStr)] public string pDataType; }
  [DllImport("winspool.Drv", EntryPoint="OpenPrinterA", SetLastError=true, CharSet=CharSet.Ansi)]
  public static extern bool OpenPrinter(string szPrinter, out IntPtr hPrinter, IntPtr pd);
  [DllImport("winspool.Drv", EntryPoint="ClosePrinter", SetLastError=true)]
  public static extern bool ClosePrinter(IntPtr hPrinter);
  [DllImport("winspool.Drv", EntryPoint="StartDocPrinterA", SetLastError=true, CharSet=CharSet.Ansi)]
  public static extern bool StartDocPrinter(IntPtr hPrinter, int level, [In, MarshalAs(UnmanagedType.LPStruct)] DOCINFOA di);
  [DllImport("winspool.Drv", EntryPoint="EndDocPrinter", SetLastError=true)]
  public static extern bool EndDocPrinter(IntPtr hPrinter);
  [DllImport("winspool.Drv", EntryPoint="StartPagePrinter", SetLastError=true)]
  public static extern bool StartPagePrinter(IntPtr hPrinter);
  [DllImport("winspool.Drv", EntryPoint="EndPagePrinter", SetLastError=true)]
  public static extern bool EndPagePrinter(IntPtr hPrinter);
  [DllImport("winspool.Drv", EntryPoint="WritePrinter", SetLastError=true)]
  public static extern bool WritePrinter(IntPtr hPrinter, IntPtr pBytes, int dwCount, out int dwWritten);
  public static bool SendBytes(string printer, byte[] bytes) {
    IntPtr h; var di = new DOCINFOA { pDocName = "ShapeUp POS Receipt", pDataType = "RAW" };
    if (!OpenPrinter(printer, out h, IntPtr.Zero)) return false;
    bool ok = false;
    if (StartDocPrinter(h, 1, di)) {
      if (StartPagePrinter(h)) {
        IntPtr p = Marshal.AllocCoTaskMem(bytes.Length);
        Marshal.Copy(bytes, 0, p, bytes.Length);
        int written;
        ok = WritePrinter(h, p, bytes.Length, out written);
        Marshal.FreeCoTaskMem(p);
        EndPagePrinter(h);
      }
      EndDocPrinter(h);
    }
    ClosePrinter(h);
    return ok;
  }
}
"@
Add-Type -TypeDefinition $code
$bytes = [System.IO.File]::ReadAllBytes('${safePath}')
$ok = [RawPrinter]::SendBytes('${safeName}', $bytes)
if (-not $ok) { exit 1 }
`
      execFile('powershell', ['-NoProfile', '-Command', psScript], { timeout: 6000 }, (err) => {
        cleanup()
        if (err) return reject(new Error(`Gagal mencetak ke "${printerName}"`))
        resolve()
      })
      return
    }

    // macOS / Linux CUPS raw printing
    const args = printerName ? ['-d', printerName, '-o', 'raw', tmpFile] : ['-o', 'raw', tmpFile]
    execFile('lp', args, { timeout: 6000 }, (err) => {
      cleanup()
      if (err) return reject(new Error(`Gagal mencetak ke "${printerName || 'default'}"`))
      resolve()
    })
  })
}

const THERMAL_DOTMATRIX_REGEX =
  /(tm-?t|tm-?u|tm-?m|lx-?\d|lq-?\d|xprinter|xp-?\d|pos-?58|pos-?80|thermal|receipt|struk|panda|rpp|codesoft|eppos|vsc|bixolon|star[\s_-]?tsp|citizen|gprinter|zjiang|58mm|80mm|dot[\s_-]?matrix)/i

const DOCUMENT_PRINTER_REGEX =
  /(laserjet|deskjet|officejet|envy|smart[\s_-]?tank|ink[\s_-]?tank|pixma|imageclass|ecosys|mfc-?|dcp-?|hl-?\d|brother|canon|hp[\s_-]|epson[\s_-]?l\d{3,4}|^l\d{3,4}$|l\d{3,4}[\s_-]|ecotank|workforce|stylus|inkjet|laser)/i

export function isDocumentPrinter(printerName) {
  const name = String(printerName || '').trim()
  if (!name) return false
  if (THERMAL_DOTMATRIX_REGEX.test(name)) return false
  return DOCUMENT_PRINTER_REGEX.test(name)
}

export function stripEscPosToText(buffer) {
  const out = []
  let i = 0
  const len = buffer.length

  while (i < len) {
    const b = buffer[i]

    // GS (0x1D)
    if (b === 0x1d) {
      const cmd = buffer[i + 1]
      // GS v 0 m xL xH yL yH <raster>
      if (cmd === 0x76 && buffer[i + 2] === 0x30) {
        const xL = buffer[i + 4] || 0
        const xH = buffer[i + 5] || 0
        const yL = buffer[i + 6] || 0
        const yH = buffer[i + 7] || 0
        const dataBytes = (xL + xH * 256) * (yL + yH * 256)
        i += 8 + dataBytes
        continue
      }
      // GS V m [n] (cut)
      if (cmd === 0x56) {
        const m = buffer[i + 2]
        i += m === 65 || m === 66 ? 4 : 3
        continue
      }
      // GS L nL nH / GS W nL nH (2-byte args)
      if (cmd === 0x4c || cmd === 0x57) {
        i += 4
        continue
      }
      // GS !, B, h, w, H, f (1-byte arg)
      if (
        cmd === 0x21 ||
        cmd === 0x42 ||
        cmd === 0x68 ||
        cmd === 0x77 ||
        cmd === 0x48 ||
        cmd === 0x66
      ) {
        i += 3
        continue
      }
      i += 2
      continue
    }

    // ESC (0x1B)
    if (b === 0x1b) {
      const cmd = buffer[i + 1]
      // ESC * m nL nH <data> (bit image)
      if (cmd === 0x2a) {
        const m = buffer[i + 2] || 0
        const nL = buffer[i + 3] || 0
        const nH = buffer[i + 4] || 0
        const cols = nL + nH * 256
        const bytesPerCol = m === 32 || m === 33 ? 3 : 1
        i += 5 + cols * bytesPerCol
        continue
      }
      // ESC p m t1 t2 (cash drawer kick)
      if (cmd === 0x70) {
        i += 5
        continue
      }
      // ESC a, E, M, d, t, !, -, 3, J, R (1-byte arg)
      if (
        cmd === 0x61 ||
        cmd === 0x45 ||
        cmd === 0x4d ||
        cmd === 0x64 ||
        cmd === 0x74 ||
        cmd === 0x21 ||
        cmd === 0x2d ||
        cmd === 0x33 ||
        cmd === 0x4a ||
        cmd === 0x52
      ) {
        i += 3
        continue
      }
      i += 2
      continue
    }

    if (b === 0x0a) {
      out.push('\n')
    } else if (b === 0x09) {
      out.push('\t')
    } else if (b >= 0x20 && b <= 0x7e) {
      out.push(String.fromCharCode(b))
    }
    i += 1
  }

  return out.join('').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n'
}

function printToOsDocumentText(printerName, buffer) {
  return new Promise((resolve, reject) => {
    const textContent = stripEscPosToText(buffer)
    const tmpFile = path.join(os.tmpdir(), `shapeup_pos_${Date.now()}.txt`)
    fs.writeFileSync(tmpFile, textContent, 'utf8')

    const cleanup = () => {
      try {
        fs.unlinkSync(tmpFile)
      } catch {}
    }

    const platform = os.platform()
    if (platform === 'win32') {
      const safeName = String(printerName).replace(/'/g, "''")
      const safePath = tmpFile.replace(/'/g, "''")
      const psScript = `
Add-Type -AssemblyName System.Drawing
$lines = [System.IO.File]::ReadAllLines('${safePath}', [System.Text.Encoding]::UTF8)
$script:lineIdx = 0
$doc = New-Object System.Drawing.Printing.PrintDocument
$doc.PrinterSettings.PrinterName = '${safeName}'
$doc.DocumentName = 'ShapeUp POS Receipt'
$font = New-Object System.Drawing.Font('Consolas', 9)
$doc.add_PrintPage({
  param($sender, $ev)
  $y = $ev.MarginBounds.Top
  $lineH = $font.GetHeight($ev.Graphics)
  while ($script:lineIdx -lt $lines.Length -and ($y + $lineH) -le $ev.MarginBounds.Bottom) {
    $ev.Graphics.DrawString($lines[$script:lineIdx], $font, [System.Drawing.Brushes]::Black, $ev.MarginBounds.Left, $y)
    $y += $lineH
    $script:lineIdx++
  }
  $ev.HasMorePages = ($script:lineIdx -lt $lines.Length)
})
$doc.Print()
`
      execFile('powershell', ['-NoProfile', '-Command', psScript], { timeout: 10000 }, (err) => {
        cleanup()
        if (err) return reject(new Error(`Gagal mencetak dokumen ke "${printerName}"`))
        resolve()
      })
      return
    }

    // macOS / Linux (CUPS formatted text for LaserJet / Inkjet drivers, no -o raw)
    const args = printerName
      ? ['-d', printerName, '-o', 'cpi=15', '-o', 'lpi=7', '-o', 'page-left=24', '-o', 'page-top=24', tmpFile]
      : ['-o', 'cpi=15', '-o', 'lpi=7', '-o', 'page-left=24', '-o', 'page-top=24', tmpFile]
    execFile('lp', args, { timeout: 8000 }, (err) => {
      cleanup()
      if (err) return reject(new Error(`Gagal mencetak dokumen ke "${printerName || 'default'}"`))
      resolve()
    })
  })
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    setCorsHeaders(res)
    res.writeHead(204)
    res.end()
    return
  }

  if (req.method === 'GET' && req.url === '/health') {
    return sendJson(res, 200, { ok: true, platform: os.platform(), version: '1.1.0' })
  }

  if (req.method === 'GET' && req.url === '/printers') {
    const printers = await listOsPrinters()
    return sendJson(res, 200, { ok: true, platform: os.platform(), printers })
  }

  if (req.method === 'POST' && req.url === '/print') {
    let rawBody = ''
    req.on('data', (chunk) => {
      rawBody += chunk
    })
    req.on('end', async () => {
      try {
        const body = JSON.parse(rawBody || '{}')
        if (!body.rawBase64) {
          return sendJson(res, 400, { ok: false, error: 'rawBase64 kosong' })
        }
        const buffer = Buffer.from(body.rawBase64, 'base64')
        if (body.lanIp) {
          await printTcpLan(String(body.lanIp), Number(body.lanPort) || 9100, buffer)
          return sendJson(res, 200, { ok: true, message: `Terkirim ke LAN ${body.lanIp}:${body.lanPort || 9100}` })
        }
        if (body.printerName) {
          const targetPrinter = String(body.printerName)
          if (isDocumentPrinter(targetPrinter)) {
            await printToOsDocumentText(targetPrinter, buffer)
          } else {
            await printToOsRaw(targetPrinter, buffer)
          }
          return sendJson(res, 200, { ok: true, message: `Terkirim ke ${targetPrinter}` })
        }
        return sendJson(res, 400, { ok: false, error: 'printerName atau lanIp wajib diisi' })
      } catch (err) {
        return sendJson(res, 500, { ok: false, error: err?.message || 'Gagal mencetak' })
      }
    })
    return
  }

  sendJson(res, 404, { ok: false, error: 'Not found' })
})

server.listen(PORT, HOST, () => {
  console.log(`ShapeUp Local Print Agent aktif di http://127.0.0.1:${PORT}`)
  const nets = os.networkInterfaces()
  for (const name of Object.keys(nets)) {
    for (const netInfo of nets[name] || []) {
      if (netInfo.family === 'IPv4' && !netInfo.internal) {
        console.log(`  -> Akses WiFi/LAN (Tablet/HP APK): http://${netInfo.address}:${PORT}`)
      }
    }
  }
})

