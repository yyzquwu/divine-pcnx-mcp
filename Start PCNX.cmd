@echo off
if exist "%~dp0work\python\Scripts\python.exe" set "PCNX_PYTHON=%~dp0work\python\Scripts\python.exe"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0outputs\pcnx-report-runner\Start.ps1"
if errorlevel 1 pause
