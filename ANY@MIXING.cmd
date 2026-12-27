@echo off
setlocal EnableExtensions DisableDelayedExpansion
pushd "%~dp0" || goto :missing
if not exist "runtime\node.exe" goto :missing
if not exist "scripts\serve.mjs" goto :missing
if not exist "dist\index.html" goto :missing
set "NODE_OPTIONS="
set "NODE_PATH="
set "PORT="
chcp 65001 >nul
".\runtime\node.exe" ".\scripts\serve.mjs" --open
if errorlevel 1 goto :failed
popd
exit /b 0

:missing
echo Extract the entire ANY-MIXING Windows ZIP before running this file.
:failed
echo ANY@MIXING could not start.
pause
exit /b 1
