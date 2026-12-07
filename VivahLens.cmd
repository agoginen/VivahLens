@echo off
setlocal
cd /d "%~dp0"
title VivahLens

where node >nul 2>nul
if errorlevel 1 (
  echo VivahLens needs Node.js 22 or newer. Install it from https://nodejs.org and run this file again.
  pause
  exit /b 1
)

if not exist node_modules (
  echo First run: installing...
  call npm ci --no-audit --no-fund || call npm install --no-audit --no-fund
  if errorlevel 1 ( echo Installing failed. & pause & exit /b 1 )
)

if not exist packages\cli\dist\main.js (
  echo Building...
  call npm run build
  if errorlevel 1 ( echo Building failed. & pause & exit /b 1 )
)

echo Starting VivahLens. Keep this window open while you work; close it to stop.
node packages\cli\dist\main.js %*
pause
