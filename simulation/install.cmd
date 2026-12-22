@echo off
rem One-time setup: Node dependencies + build the PC versions of both firmwares.
rem Needs Node.js 20+ and MinGW-w64 gcc/g++ on PATH (e.g. winget install BrechtSanders.WinLibs.POSIX.UCRT).
setlocal
cd /d "%~dp0"
where node >/dev/null 2>/dev/null || (echo Node.js not found & pause & exit /b 1)
where gcc >/dev/null 2>/dev/null || (echo gcc not found - install MinGW-w64 / WinLibs & pause & exit /b 1)
pushd hub
call npm install --no-audit --no-fund || (popd & pause & exit /b 1)
popd
rem agent: Anthropic SDK (Claude profile), onnxruntime-node + jpeg-js (onboard detector)
pushd agent
call npm install --no-audit --no-fund || (popd & pause & exit /b 1)
popd
rem onboard object detector (YOLOX-tiny ONNX, Apache-2.0, 20 MB)
node agent\vision\get_model.js tiny || echo detector model download failed - the simulator still works with the simcam detector
node build.js || (pause & exit /b 1)
echo.
echo Done. Start the simulator with start_sim.cmd
pause
