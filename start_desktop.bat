@echo off
setlocal
cd /d "%~dp0desktop"
if errorlevel 1 (
  echo [desktop] Cannot enter the desktop folder.
  pause
  exit /b 1
)
if not exist "node_modules\electron\path.txt" (
  echo [desktop] Electron is not installed. Run "npm install" in the desktop folder first.
  pause
  exit /b 1
)
set "NODE_EXE=node"
where node >nul 2>nul || set "NODE_EXE=%ProgramFiles%\nodejs\node.exe"
if /i not "%NODE_EXE%"=="node" if not exist "%NODE_EXE%" (
  echo [desktop] Node.js was not found. Install Node.js 18+ and try again.
  pause
  exit /b 1
)
"%NODE_EXE%" launch.js %*
if errorlevel 1 (
  echo.
  echo [desktop] Failed to start, see the messages above.
  pause
)
endlocal
