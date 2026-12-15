@echo off
setlocal
set "SCRIPT_DIR=%~dp0"
set "AGENT_PATH=%SCRIPT_DIR%agent.mjs"
set "STARTUP_DIR=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup"
set "VBS_LAUNCHER=%STARTUP_DIR%\ShapeUpPrintAgent.vbs"

where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js tidak ditemukan. Silakan install Node.js LTS terlebih dahulu dari https://nodejs.org
  pause
  exit /b 1
)

if not exist "%AGENT_PATH%" (
  echo [ERROR] File agent.mjs tidak ditemukan di %SCRIPT_DIR%
  pause
  exit /b 1
)

(
  echo Set WshShell = CreateObject("WScript.Shell"^)
  echo WshShell.Run "node """ ^& "%AGENT_PATH%" ^& """", 0, False
) > "%VBS_LAUNCHER%"

wscript.exe "%VBS_LAUNCHER%"

echo.
echo [OK] ShapeUp Print Agent berhasil dipasang dan berjalan di background (127.0.0.1:19191).
echo      Agent akan otomatis menyala setiap kali Windows dinyalakan/login tanpa jendela CMD.
pause

