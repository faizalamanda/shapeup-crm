@echo off
set "VBS_LAUNCHER=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup\ShapeUpPrintAgent.vbs"
if exist "%VBS_LAUNCHER%" del /f /q "%VBS_LAUNCHER%"
wmic process where "commandline like '%%agent.mjs%%'" call terminate >nul 2>nul
echo [OK] ShapeUp Print Agent dihentikan dan dihapus dari Startup Windows.
pause

