@echo off
rem Double-click to start the Kalshi bot server and open it in your browser.
rem It opens the bot in its own window: press Ctrl+C there (or close it) to stop the bot; its browser tab closes too.
title Kalshi Trading Bot
cd /d "%~dp0"
if "%PORT%"=="" set PORT=5173

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js was not found. Install Node 22 or newer from https://nodejs.org and try again.
  pause
  exit /b 1
)

rem already running? just open the page
netstat -ano | findstr /r /c:":%PORT% .*LISTENING" >nul
if not errorlevel 1 (
  echo The bot is already running. Opening http://localhost:%PORT% ...
  start "" http://localhost:%PORT%
  timeout /t 3 >nul
  exit /b 0
)

if not exist node_modules (
  echo First run: installing packages...
  call npm install
)

rem The bot runs in a window of its own, with no batch file around it: Ctrl+C there stops it and the window closes at once
rem (no "Terminate batch job (Y/N)?" question), and its browser tab closes too. If it stops with an error, the window stays open to read it.
start "Kalshi Trading Bot" "%ComSpec%" /c "echo Starting the Kalshi bot on http://localhost:%PORT% & echo The browser opens once every coin has loaded. Press Ctrl+C or close this window to stop it, and its tab closes too. Closing the tab also stops it. & echo. & node src/server/supervise.ts || (echo. & echo The server stopped with an error. & pause)"
exit /b 0
