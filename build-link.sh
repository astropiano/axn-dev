#!/bin/bash
# Builds all workspace packages (tsc -b) and links the axn-dev bin globally.
#
# Neither `npm link` nor `pnpm link -g` is usable here: npm cannot resolve
# the pnpm `workspace:*` protocol, and pnpm 10 dropped `link --global`.
# Instead we link the compiled entrypoint into a bin dir on PATH
# (default: ~/.local/bin on Unix, %APPDATA%\npm on Windows; override with
# AXN_DEV_BIN_DIR). Node resolves the link to the real file, so @axn-dev/*
# imports resolve via the package's own node_modules and sibling packages/*
# are discovered as plugins.
set -e
cd "$(dirname "$0")"

pnpm build
MAIN_JS="$PWD/packages/cli/dist/main.js"

case "${OSTYPE:-}${MSYSTEM:-}" in
  *msys*|*cygwin*|*win32*|*MINGW*|*MSYS*|*CYGWIN*)
    # Native symlinks require Developer Mode/admin on Windows, so we write
    # shims that exec the real entrypoint directly — same resolution
    # semantics (cmd/PowerShell use .cmd, Git Bash uses the extensionless one).
    BIN_DIR=$(cygpath "${AXN_DEV_BIN_DIR:-${APPDATA:-$HOME/AppData/Roaming}/npm}")
    mkdir -p "$BIN_DIR"
    printf '@echo off\r\nnode "%s" %%*\r\n' "$(cygpath -w "$MAIN_JS")" > "$BIN_DIR/axn-dev.cmd"
    printf '#!/bin/sh\nexec node "%s" "$@"\n' "$(cygpath -m "$MAIN_JS")" > "$BIN_DIR/axn-dev"
    echo "Linked $BIN_DIR/axn-dev -> $MAIN_JS"
    if ! command -v axn-dev >/dev/null 2>&1; then
      echo "Warning: 'axn-dev' is not on PATH. Add $BIN_DIR to your PATH."
    elif [ "$(command -v axn-dev)" != "$BIN_DIR/axn-dev" ]; then
      echo "Warning: 'axn-dev' resolves to $(command -v axn-dev), which shadows this link."
    fi
    ;;
  *)
    chmod +x "$MAIN_JS"
    BIN_DIR="${AXN_DEV_BIN_DIR:-$HOME/.local/bin}"
    mkdir -p "$BIN_DIR"
    ln -sfn "$MAIN_JS" "$BIN_DIR/axn-dev"
    echo "Linked $BIN_DIR/axn-dev -> $MAIN_JS"

    resolved=$(realpath "$(command -v axn-dev)" 2>/dev/null || readlink -f "$(command -v axn-dev)" 2>/dev/null || command -v axn-dev)
    if ! command -v axn-dev >/dev/null 2>&1; then
      echo "Warning: 'axn-dev' is not on PATH. Add $BIN_DIR to your PATH."
    elif [ "$resolved" != "$MAIN_JS" ]; then
      echo "Warning: 'axn-dev' resolves to $(command -v axn-dev), which shadows this link."
    fi
    ;;
esac
