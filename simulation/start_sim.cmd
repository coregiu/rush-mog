@echo off
rem Rush-MOG simulator: starts the hub (physics + STM32/ESP32 firmware + camera renderer)
rem and opens http://127.0.0.1:8000/ in the browser.  Close this window to stop everything.
rem Options are passed through, e.g.  start_sim.cmd --lan   (allow phones/PCs on the LAN)
setlocal
cd /d "%~dp0"
title Rush-MOG simulator
if not exist "dist\bin\stm32_sim.exe" (
  echo dist\bin is missing - run install.cmd first.
  pause
  exit /b 1
)
if not exist "hub\node_modules\three" (
  echo hub\node_modules is missing - run install.cmd first.
  pause
  exit /b 1
)
echo Rush-MOG simulator - UI http://127.0.0.1:8000/   API http://127.0.0.1:8000/api
echo Close this window or press Ctrl+C to stop.
rem The heap cap keeps memory flat: the 1 kHz physics loop churns short-lived objects
rem and V8 otherwise keeps growing its heap reservation (live data stays ~10 MB).
node --max-old-space-size=128 --max-semi-space-size=4 hub\hub.js --open %*
