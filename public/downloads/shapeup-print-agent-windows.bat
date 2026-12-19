@echo off
chcp 65001 >nul
cd /d "%~dp0"

echo ==================================================
echo  ShapeUp POS Print Agent Setup (Windows)
echo ==================================================
echo.

set "NODE_EXE=node"
where node >nul 2>&1
if errorlevel 1 (
    if exist "%ProgramFiles%\nodejs\node.exe" (
        set "NODE_EXE=%ProgramFiles%\nodejs\node.exe"
        set "PATH=%ProgramFiles%\nodejs;%PATH%"
    ) else (
        echo [INFO] Node.js belum terpasang. Memasang Node.js LTS secara otomatis...
        echo        Pastikan komputer terhubung ke koneksi internet.
        echo.
        where winget >nul 2>&1
        if not errorlevel 1 (
            winget install --id OpenJS.NodeJS.LTS -e --accept-package-agreements --accept-source-agreements --silent
        ) else (
            echo [INFO] Mengunduh installer resmi Node.js LTS...
            powershell -NoProfile -Command "try { $dist = Invoke-RestMethod -Uri 'https://nodejs.org/dist/index.json' -TimeoutSec 15; $lts = $dist | Where-Object { $_.lts -ne $false } | Select-Object -First 1; $arch = if ([Environment]::Is64BitOperatingSystem) { 'x64' } else { 'x86' }; $url = 'https://nodejs.org/dist/' + $lts.version + '/node-' + $lts.version + '-' + $arch + '.msi'; $out = Join-Path $env:TEMP 'nodejs-lts-installer.msi'; Invoke-WebRequest -Uri $url -OutFile $out -UseBasicParsing -TimeoutSec 60; Start-Process msiexec.exe -ArgumentList '/i', ('\"' + $out + '\"'), '/qn', '/norestart' -Wait; Remove-Item -Force $out -ErrorAction SilentlyContinue; exit 0 } catch { exit 1 }"
        )

        if exist "%ProgramFiles%\nodejs\node.exe" (
            set "NODE_EXE=%ProgramFiles%\nodejs\node.exe"
            set "PATH=%ProgramFiles%\nodejs;%PATH%"
            echo [OK] Node.js LTS berhasil dipasang.
            echo.
        ) else (
            echo [ERROR] Gagal memasang Node.js secara otomatis.
            echo Pastikan koneksi internet stabil, lalu coba jalankan ulang file ini.
            echo Atau pasang manual dari: https://nodejs.org ^(pilih versi LTS^).
            echo.
            pause
            exit /b 1
        )
    )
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
  echo WshShell.Run """%NODE_EXE%"" ""%AGENT_FILE%""", 0, False
) > "%STARTUP_VBS%"

wscript.exe "%STARTUP_VBS%"

echo [3/3] Informasi IP WiFi/LAN PC untuk Tablet / HP APK:
powershell -NoProfile -Command "Get-NetIPAddress -AddressFamily IPv4 | Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' } | ForEach-Object { Write-Host ('  -> http://' + $_.IPAddress + ':19191') }"
echo.
echo Tips Firewall: Jika muncul pop-up Windows Defender Firewall, klik "Allow access".
echo SELESAI! Print Agent aktif terus di background (termasuk saat Windows restart). Anda boleh menutup jendela ini.
echo.
pause
