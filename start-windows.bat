@echo off
chcp 65001 > nul
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js 20 이상을 설치해주세요: https://nodejs.org/
  pause
  exit /b 1
)
set PORT=3100
start "" "http://localhost:3100"
node server.js
pause
