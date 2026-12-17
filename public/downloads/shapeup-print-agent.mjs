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

export function parseEscPosToDocument(buffer) {
  const blocks = []
  let align = 'left'
  let bold = false
  let scaleX = 1
  let scaleY = 1
  let lineChars = []
  let lineAlign = align
  let lineBold = bold
  let lineScaleX = scaleX
  let lineScaleY = scaleY

  const syncLineStyleIfEmpty = () => {
    if (lineChars.length === 0) {
      lineAlign = align
      lineBold = bold
      lineScaleX = scaleX
      lineScaleY = scaleY
    }
  }

  const flushLine = () => {
    const text = lineChars.join('')
    blocks.push({
      type: 'line',
      text,
      align: lineAlign,
      bold: lineBold,
      scaleX: lineScaleX,
      scaleY: lineScaleY
    })
    lineChars = []
    lineAlign = align
    lineBold = bold
    lineScaleX = scaleX
    lineScaleY = scaleY
  }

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
        const widthBytes = xL + xH * 256
        const height = yL + yH * 256
        const dataBytes = widthBytes * height
        if (lineChars.length > 0) flushLine()
        if (widthBytes > 0 && height > 0 && i + 8 + dataBytes <= len) {
          blocks.push({
            type: 'image',
            widthBytes,
            height,
            align,
            data: Buffer.from(buffer.subarray(i + 8, i + 8 + dataBytes))
          })
        }
        i += 8 + dataBytes
        continue
      }
      // GS ! n (character size)
      if (cmd === 0x21) {
        const n = buffer[i + 2] || 0
        scaleX = Math.min(2, ((n >> 4) & 0x07) + 1)
        scaleY = Math.min(2, (n & 0x07) + 1)
        syncLineStyleIfEmpty()
        i += 3
        continue
      }
      // GS V m [n] (cut)
      if (cmd === 0x56) {
        if (lineChars.length > 0) flushLine()
        const m = buffer[i + 2]
        i += m === 65 || m === 66 ? 4 : 3
        continue
      }
      // GS L nL nH / GS W nL nH (2-byte args)
      if (cmd === 0x4c || cmd === 0x57) {
        i += 4
        continue
      }
      // GS B, h, w, H, f (1-byte arg)
      if (cmd === 0x42 || cmd === 0x68 || cmd === 0x77 || cmd === 0x48 || cmd === 0x66) {
        i += 3
        continue
      }
      i += 2
      continue
    }

    // ESC (0x1B)
    if (b === 0x1b) {
      const cmd = buffer[i + 1]
      // ESC @ (init/reset)
      if (cmd === 0x40) {
        align = 'left'
        bold = false
        scaleX = 1
        scaleY = 1
        syncLineStyleIfEmpty()
        i += 2
        continue
      }
      // ESC a n (justification: 0=left, 1=center, 2=right)
      if (cmd === 0x61) {
        const n = buffer[i + 2] || 0
        align = n === 1 || n === 49 ? 'center' : n === 2 || n === 50 ? 'right' : 'left'
        syncLineStyleIfEmpty()
        i += 3
        continue
      }
      // ESC E n (emphasized / bold)
      if (cmd === 0x45) {
        const n = buffer[i + 2] || 0
        bold = (n & 1) !== 0
        syncLineStyleIfEmpty()
        i += 3
        continue
      }
      // ESC ! n (master select print mode)
      if (cmd === 0x21) {
        const n = buffer[i + 2] || 0
        bold = (n & 8) !== 0
        scaleY = (n & 16) !== 0 ? 2 : 1
        scaleX = (n & 32) !== 0 ? 2 : 1
        syncLineStyleIfEmpty()
        i += 3
        continue
      }
      // ESC d n (feed n lines)
      if (cmd === 0x64) {
        if (lineChars.length > 0) flushLine()
        const feeds = Math.min(2, buffer[i + 2] || 0)
        for (let f = 0; f < feeds; f++) {
          blocks.push({ type: 'line', text: '', align, bold: false, scaleX: 1, scaleY: 1 })
        }
        i += 3
        continue
      }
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
      // ESC M, t, -, 3, J, R (1-byte arg)
      if (cmd === 0x4d || cmd === 0x74 || cmd === 0x2d || cmd === 0x33 || cmd === 0x4a || cmd === 0x52) {
        i += 3
        continue
      }
      i += 2
      continue
    }

    if (b === 0x0a) {
      flushLine()
    } else if (b === 0x09) {
      syncLineStyleIfEmpty()
      lineChars.push('  ')
    } else if (b >= 0x20 && b <= 0x7e) {
      syncLineStyleIfEmpty()
      lineChars.push(String.fromCharCode(b))
    }
    i += 1
  }

  if (lineChars.length > 0) flushLine()

  while (blocks.length > 0) {
    const last = blocks[blocks.length - 1]
    if (last.type === 'line' && !last.text.trim()) {
      blocks.pop()
    } else {
      break
    }
  }

  let maxCols = 32
  for (const blk of blocks) {
    if (blk.type === 'line' && blk.text.length > maxCols) {
      const effectiveCols = blk.text.length * (blk.scaleX || 1)
      if (effectiveCols > maxCols) maxCols = effectiveCols
    }
  }
  maxCols = Math.max(32, Math.min(90, maxCols))

  return { blocks, maxCols }
}

function escapePsString(str) {
  return String(str).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)')
}

export function renderDocumentToPostScript(doc) {
  const pageWidth = 595
  const pageHeight = 842
  const marginX = 36
  const marginY = 36
  const usableWidth = pageWidth - marginX * 2
  const baseFontSize = doc.maxCols <= 36 ? 10 : doc.maxCols <= 52 ? 9.5 : 8.5
  const rawReceiptWidth = doc.maxCols * (baseFontSize * 0.6)
  const fontSize = rawReceiptWidth > usableWidth ? Number(((usableWidth / (doc.maxCols * 0.6))).toFixed(2)) : baseFontSize
  const receiptWidthPt = Math.min(usableWidth, doc.maxCols * (fontSize * 0.6))
  const receiptLeftX = marginX
  const lineStep = Number((fontSize * 1.32).toFixed(2))

  const ps = [
    '%!PS-Adobe-3.0',
    '%%Title: ShapeUp POS Receipt',
    '%%Creator: ShapeUp Local Print Agent',
    `%%BoundingBox: 0 0 ${pageWidth} ${pageHeight}`,
    '%%EndComments',
    '%%BeginProlog',
    '/drawStr { /str exch def /sy exch def /sx exch def /y exch def /x exch def /fn exch def',
    `  fn findfont ${fontSize} scalefont setfont`,
    '  gsave x y moveto sx sy scale str show grestore } def',
    '/drawStrCenter { /str exch def /sy exch def /sx exch def /y exch def /cx exch def /fn exch def',
    `  fn findfont ${fontSize} scalefont setfont`,
    '  str stringwidth pop sx mul 2 div /hw exch def',
    '  gsave cx hw sub y moveto sx sy scale str show grestore } def',
    '/drawStrRight { /str exch def /sy exch def /sx exch def /y exch def /rx exch def /fn exch def',
    `  fn findfont ${fontSize} scalefont setfont`,
    '  str stringwidth pop sx mul /w exch def',
    '  gsave rx w sub y moveto sx sy scale str show grestore } def',
    '%%EndProlog'
  ]

  let pageNum = 1
  let curY = pageHeight - marginY
  ps.push(`%%Page: ${pageNum} ${pageNum}`)

  const nextPage = () => {
    ps.push('showpage')
    pageNum += 1
    ps.push(`%%Page: ${pageNum} ${pageNum}`)
    curY = pageHeight - marginY
  }

  for (const blk of doc.blocks) {
    if (blk.type === 'image') {
      const widthPx = blk.widthBytes * 8
      const maxImgW = Math.min(receiptWidthPt * 0.72, 160)
      const scalePt = Math.min(0.45, maxImgW / widthPx)
      const imgW = Number((widthPx * scalePt).toFixed(2))
      const imgH = Number((blk.height * scalePt).toFixed(2))
      if (curY - imgH - 6 < marginY) {
        nextPage()
      }
      const imgX =
        blk.align === 'right'
          ? receiptLeftX + receiptWidthPt - imgW
          : blk.align === 'left'
          ? receiptLeftX
          : receiptLeftX + (receiptWidthPt - imgW) / 2
      const imgBottomY = curY - imgH
      ps.push('gsave')
      ps.push(`${imgX.toFixed(2)} ${imgBottomY.toFixed(2)} translate`)
      ps.push(`${imgW.toFixed(2)} ${imgH.toFixed(2)} scale`)
      ps.push('<<')
      ps.push('  /ImageType 1')
      ps.push(`  /Width ${widthPx}`)
      ps.push(`  /Height ${blk.height}`)
      ps.push('  /BitsPerComponent 1')
      ps.push('  /Decode [1 0]')
      ps.push(`  /ImageMatrix [${widthPx} 0 0 -${blk.height} 0 ${blk.height}]`)
      ps.push('  /DataSource currentfile /ASCIIHexDecode filter')
      ps.push('>> image')
      const hex = blk.data.toString('hex')
      for (let h = 0; h < hex.length; h += 120) {
        ps.push(hex.slice(h, h + 120))
      }
      ps.push('>')
      ps.push('grestore')
      curY -= imgH + 6
      continue
    }

    const sx = blk.scaleX || 1
    const sy = blk.scaleY || 1
    const step = lineStep * sy
    if (curY - step < marginY) {
      nextPage()
    }
    curY -= step
    if (!blk.text) continue

    const fontName = blk.bold ? '/Courier-Bold' : '/Courier'
    const escaped = escapePsString(blk.text)
    const yStr = curY.toFixed(2)
    if (blk.align === 'center') {
      const cx = (receiptLeftX + receiptWidthPt / 2).toFixed(2)
      ps.push(`${fontName} ${cx} ${yStr} ${sx} ${sy} (${escaped}) drawStrCenter`)
    } else if (blk.align === 'right') {
      const rx = (receiptLeftX + receiptWidthPt).toFixed(2)
      ps.push(`${fontName} ${rx} ${yStr} ${sx} ${sy} (${escaped}) drawStrRight`)
    } else {
      ps.push(`${fontName} ${receiptLeftX.toFixed(2)} ${yStr} ${sx} ${sy} (${escaped}) drawStr`)
    }
  }

  ps.push('showpage')
  ps.push('%%EOF')
  return ps.join('\n') + '\n'
}

export function stripEscPosToText(buffer) {
  const doc = parseEscPosToDocument(buffer)
  return doc.blocks
    .filter((b) => b.type === 'line')
    .map((b) => b.text)
    .join('\n')
    .trimEnd() + '\n'
}

function printToOsDocumentText(printerName, buffer) {
  return new Promise((resolve, reject) => {
    const doc = parseEscPosToDocument(buffer)
    const platform = os.platform()

    if (platform === 'win32') {
      const tmpJson = path.join(os.tmpdir(), `shapeup_pos_${Date.now()}.json`)
      const winPayload = {
        maxCols: doc.maxCols,
        lines: doc.blocks
          .filter((b) => b.type === 'line')
          .map((b) => ({
            text: b.text,
            align: b.align,
            bold: b.bold,
            scaleY: b.scaleY
          }))
      }
      fs.writeFileSync(tmpJson, JSON.stringify(winPayload), 'utf8')
      const cleanupWin = () => {
        try {
          fs.unlinkSync(tmpJson)
        } catch {}
      }

      const safeName = String(printerName).replace(/'/g, "''")
      const safePath = tmpJson.replace(/'/g, "''")
      const psScript = `
Add-Type -AssemblyName System.Drawing
$payload = Get-Content -Raw -Encoding UTF8 '${safePath}' | ConvertFrom-Json
$lines = $payload.lines
$script:lineIdx = 0
$doc = New-Object System.Drawing.Printing.PrintDocument
$doc.PrinterSettings.PrinterName = '${safeName}'
$doc.DocumentName = 'ShapeUp POS Receipt'
$baseSize = if ($payload.maxCols -le 36) { 10 } elseif ($payload.maxCols -le 52) { 9 } else { 8 }
$fReg = New-Object System.Drawing.Font('Consolas', $baseSize, [System.Drawing.FontStyle]::Regular)
$fBold = New-Object System.Drawing.Font('Consolas', $baseSize, [System.Drawing.FontStyle]::Bold)
$fBig = New-Object System.Drawing.Font('Consolas', ($baseSize * 1.45), [System.Drawing.FontStyle]::Bold)
$boxW = [Math]::Min(380, [Math]::Max(220, ($payload.maxCols * ($baseSize * 0.62))))
$doc.add_PrintPage({
  param($sender, $ev)
  $x0 = $ev.MarginBounds.Left
  $y = $ev.MarginBounds.Top
  while ($script:lineIdx -lt $lines.Length) {
    $ln = $lines[$script:lineIdx]
    $font = if ($ln.scaleY -gt 1) { $fBig } elseif ($ln.bold) { $fBold } else { $fReg }
    $lineH = $font.GetHeight($ev.Graphics)
    if (($y + $lineH) -gt $ev.MarginBounds.Bottom) { break }
    $sf = New-Object System.Drawing.StringFormat
    $sf.Alignment = if ($ln.align -eq 'center') { [System.Drawing.StringAlignment]::Center } elseif ($ln.align -eq 'right') { [System.Drawing.StringAlignment]::Far } else { [System.Drawing.StringAlignment]::Near }
    $rect = New-Object System.Drawing.RectangleF($x0, $y, $boxW, $lineH + 2)
    if ($ln.text) {
      $ev.Graphics.DrawString($ln.text, $font, [System.Drawing.Brushes]::Black, $rect, $sf)
    }
    $y += $lineH
    $script:lineIdx++
  }
  $ev.HasMorePages = ($script:lineIdx -lt $lines.Length)
})
$doc.Print()
`
      execFile('powershell', ['-NoProfile', '-Command', psScript], { timeout: 10000 }, (err) => {
        cleanupWin()
        if (err) return reject(new Error(`Gagal mencetak dokumen ke "${printerName}"`))
        resolve()
      })
      return
    }

    // macOS / Linux (CUPS PostScript rendering for LaserJet / Inkjet drivers)
    const psContent = renderDocumentToPostScript(doc)
    const tmpFile = path.join(os.tmpdir(), `shapeup_pos_${Date.now()}.ps`)
    fs.writeFileSync(tmpFile, psContent, 'utf8')
    const cleanupPs = () => {
      try {
        fs.unlinkSync(tmpFile)
      } catch {}
    }

    const args = printerName ? ['-d', printerName, tmpFile] : [tmpFile]
    execFile('lp', args, { timeout: 8000 }, (err) => {
      cleanupPs()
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
    return sendJson(res, 200, { ok: true, platform: os.platform(), version: '1.2.0' })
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

