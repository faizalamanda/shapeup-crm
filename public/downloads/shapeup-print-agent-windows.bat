@echo off
chcp 65001 >nul
cd /d "%~dp0"

echo ==================================================
echo  ShapeUp POS Print Agent Setup (Windows)
echo ==================================================
echo.

where node >nul 2>&1
if errorlevel 1 (
    echo [ERROR] Node.js belum terpasang di Windows ini.
    echo Silakan unduh dan pasang Node.js LTS dari: https://nodejs.org
    echo Setelah terpasang, tutup dan klik ganda file ini lagi.
    echo.
    pause
    exit /b 1
)

set "INSTALL_DIR=%LOCALAPPDATA%\ShapeUpPrintAgent"
set "AGENT_FILE=%INSTALL_DIR%\shapeup-print-agent.mjs"
set "STARTUP_VBS=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\ShapeUpPrintAgent.vbs"

if not exist "%INSTALL_DIR%" mkdir "%INSTALL_DIR%"

echo [1/3] Menyiapkan file ShapeUp Print Agent terbaru...
powershell -NoProfile -Command "try { Invoke-WebRequest -Uri 'https://app.shapeupcrm.biz.id/downloads/shapeup-print-agent.mjs' -OutFile '%AGENT_FILE%.tmp' -TimeoutSec 6 -UseBasicParsing; Move-Item -Force '%AGENT_FILE%.tmp' '%AGENT_FILE%'; exit 0 } catch { Remove-Item -ErrorAction SilentlyContinue '%AGENT_FILE%.tmp'; exit 1 }"
if errorlevel 1 (
    if exist "%~dp0shapeup-print-agent.mjs" (
        copy /y "%~dp0shapeup-print-agent.mjs" "%AGENT_FILE%" >nul
    ) else if not exist "%AGENT_FILE%" (
        echo [ERROR] Gagal mengunduh shapeup-print-agent.mjs dan file lokal tidak ditemukan.
        pause
        exit /b 1
    )
)

echo [2/3] Mengatur auto-start senyap di background...
powershell -NoProfile -Command "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*shapeup-print-agent.mjs*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"

(
  echo Set WshShell = CreateObject^("WScript.Shell"^)
  echo WshShell.Run "cmd /c node ""%AGENT_FILE%""", 0, False
) > "%STARTUP_VBS%"

wscript.exe "%STARTUP_VBS%"

echo [3/3] Informasi IP WiFi/LAN PC untuk Tablet / HP APK:
powershell -NoProfile -Command "Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' } | ForEach-Object { Write-Host ('  -> http://' + $_.IPAddress + ':19191') }"
echo.
echo Tips Firewall: Jika muncul pop-up Windows Defender Firewall, klik "Allow access".
echo SELESAI! Print Agent aktif terus di background (termasuk saat Windows restart). Anda boleh menutup jendela ini.
echo.
pause
