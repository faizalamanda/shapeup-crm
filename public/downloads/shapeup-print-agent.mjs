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

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    setCorsHeaders(res)
    res.writeHead(204)
    res.end()
    return
  }

  if (req.method === 'GET' && req.url === '/health') {
    return sendJson(res, 200, { ok: true, platform: os.platform(), version: '1.0.0' })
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
          await printToOsRaw(String(body.printerName), buffer)
          return sendJson(res, 200, { ok: true, message: `Terkirim ke ${body.printerName}` })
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

