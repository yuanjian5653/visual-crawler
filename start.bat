@echo off
chcp 65001 >nul
cd /d %~dp0
echo 正在启动网店数据采集器...
.venv\Scripts\python.exe run.py %*
pause
