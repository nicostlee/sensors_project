@echo off
chcp 65001 >nul
cd /d "%~dp0server"

where py >nul 2>nul
if %errorlevel%==0 (set PY=py -3) else (set PY=python)

if not exist ".venv\Scripts\python.exe" (
  echo [1/2] Creating Python virtual environment...
  %PY% -m venv .venv
  if errorlevel 1 (
    echo Python not found. Install Python 3.10+ from python.org and tick "Add to PATH".
    pause
    exit /b 1
  )
)

if not exist ".venv\installed.ok" (
  echo [2/2] Installing Flask and PySerial ^(first time only, needs internet^)...
  ".venv\Scripts\python.exe" -m pip install -r requirements.txt
  if errorlevel 1 (
    echo Package install failed. Check the internet connection and run start.bat again.
    pause
    exit /b 1
  )
  echo ok> ".venv\installed.ok"
)

start "" http://127.0.0.1:5000
".venv\Scripts\python.exe" app.py
pause
