@echo off
cd /d "%~dp0desktop"
if not exist node_modules\electron\path.txt (
  echo [desktop] Electron 尚未安装，请先在此目录执行：npm install
  pause
  exit /b 1
)
node launch.js %*
if errorlevel 1 (
  echo.
  echo [desktop] 桌面原型启动失败，请查看上方提示。
  pause
)
