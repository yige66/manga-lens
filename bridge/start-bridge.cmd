@echo off
setlocal
rem Resolve from the launcher so double-click and other working directories work.
pushd "%~dp0.." || exit /b 1
if not defined MLBRIDGE_PORT set "MLBRIDGE_PORT=8787"
echo Starting Manga Lens local bridge...
node "bridge\server.mjs"
set "MLBRIDGE_EXIT=%ERRORLEVEL%"
popd
exit /b %MLBRIDGE_EXIT%
