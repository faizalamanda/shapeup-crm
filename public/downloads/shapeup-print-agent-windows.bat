@echo off
chcp 65001 >nul
cd /d "%~dp0"

echo ==========================================
echo  ShapeUp POS Print Agent (Windows)
echo ==========================================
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

if not exist "%~dp0shapeup-print-agent.mjs" (
    echo [Info] Mengunduh shapeup-print-agent.mjs...
    powershell -NoProfile -Command "try { Invoke-WebRequest -Uri 'https://app.shapeupcrm.biz.id/downloads/shapeup-print-agent.mjs' -OutFile '%~dp0shapeup-print-agent.mjs' -UseBasicParsing } catch { exit 1 }"
    if errorlevel 1 (
        echo [ERROR] Gagal mengunduh shapeup-print-agent.mjs.
        echo Pastikan internet aktif atau letakkan file shapeup-print-agent.mjs di folder ini.
        pause
        exit /b 1
    )
)

echo Tips Firewall: Jika muncul pop-up Windows Defender Firewall, klik "Allow access" agar Tablet/HP APK bisa mencetak via WiFi.
echo.
node "%~dp0shapeup-print-agent.mjs"
echo.
pause

