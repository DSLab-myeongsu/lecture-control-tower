@echo off
setlocal
cd /d "%~dp0"
where node >nul 2>&1 || set "PATH=%USERPROFILE%\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin;%PATH%"
node start-local.mjs --unified-local
if errorlevel 1 pause
