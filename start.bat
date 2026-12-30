@echo off
chcp 65001 >nul
cd /d %~dp0
echo 正在启动织数 DataLoom...
.venv\Scripts\python.exe run.py %*
pause
