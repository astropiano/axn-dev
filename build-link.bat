@echo off
REM Builds all workspace packages and links the axn-dev bin globally.
REM Windows counterpart to build-link.sh: native symlinks need Developer
REM Mode/admin, so we write shims that exec the real entrypoint directly.
REM Default bin dir: %APPDATA%\npm (on PATH); override with AXN_DEV_BIN_DIR.
setlocal
cd /d "%~dp0"

call pnpm build || exit /b 1

set "MAIN_JS=%CD%\packages\cli\dist\main.js"
set "BIN_DIR=%AXN_DEV_BIN_DIR%"
if not defined BIN_DIR set "BIN_DIR=%APPDATA%\npm"
if not exist "%BIN_DIR%" mkdir "%BIN_DIR%"

> "%BIN_DIR%\axn-dev.cmd" (
    echo @echo off
    echo node "%MAIN_JS%" %%*
)
> "%BIN_DIR%\axn-dev" (
    echo #!/bin/sh
    echo exec node "%MAIN_JS:\=/%" "$@"
)
echo Linked %BIN_DIR%\axn-dev -^> %MAIN_JS%

where axn-dev >nul 2>nul || echo Warning: 'axn-dev' is not on PATH. Add %BIN_DIR% to your PATH.
