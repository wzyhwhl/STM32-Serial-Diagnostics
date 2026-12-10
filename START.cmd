@echo off
setlocal
if not defined SERIAL_ASSISTANT_PORT set "SERIAL_ASSISTANT_PORT=17386"
where node.exe >nul 2>nul
if errorlevel 1 (
  echo Node.js is required to start the local serial assistant.
  pause
  exit /b 1
)
if not exist "%~dp0dist\index.html" (
  echo Missing dist\index.html. Extract the complete package first.
  pause
  exit /b 1
)
node.exe "%~dp0serve.cjs" --open
if errorlevel 1 pause
