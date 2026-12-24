@echo off
cd /d "%~dp0"
where node >nul 2>nul || (echo Node.js was not found. Install it from https://nodejs.org and try again. & pause & exit /b 1)
start "" /b cmd /c "ping -n 3 127.0.0.1 >nul & start http://127.0.0.1:8460"
node server\index.cjs
pause
