#!/usr/bin/env bash
# NavMark Local Installer (`install.sh`)
#
# Safely builds and installs the `navmark` CLI + optional user-level background server
# bound strictly to 127.0.0.1:4790 under NAVMARK_HOME (default: ~/.navmark).
#
# Flags:
#   --dry-run      Print planned actions without writing any files
#   --no-service   Skip macOS LaunchAgent / Linux systemd user service registration
#   --no-init      Skip running initial `navmark init` after linking CLI
#   --bin-dir DIR  Directory for the `navmark` symlink (default: ~/.local/bin)

set -euo pipefail

NAVMARK_HOME="${NAVMARK_HOME:-$HOME/.navmark}"
NAVMARK_HOST="${NAVMARK_HOST:-127.0.0.1}"
NAVMARK_PORT="${NAVMARK_PORT:-4790}"
BIN_DIR="${NAVMARK_BIN_DIR:-$HOME/.local/bin}"

DRY_RUN=0
INSTALL_SERVICE=1
RUN_INIT=1

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --no-service)
      INSTALL_SERVICE=0
      shift
      ;;
    --no-init)
      RUN_INIT=0
      shift
      ;;
    --bin-dir)
      BIN_DIR="$2"
      shift 2
      ;;
    -h|--help)
      sed -n '2,12p' "$0"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
NODE_BIN="$(command -v node || true)"

if [[ -z "$NODE_BIN" ]]; then
  echo "Error: Node.js (>= 22.13.0) is required but 'node' was not found in PATH." >&2
  exit 1
fi

NODE_MAJOR="$("$NODE_BIN" -p 'process.versions.node.split(".")[0]')"
NODE_MINOR="$("$NODE_BIN" -p 'process.versions.node.split(".")[1]')"
if (( NODE_MAJOR < 22 || (NODE_MAJOR == 22 && NODE_MINOR < 13) )); then
  echo "Error: NavMark requires Node.js >= 22.13.0 (detected $("$NODE_BIN" -v))." >&2
  exit 1
fi

run_cmd() {
  if [[ "$DRY_RUN" -eq 1 ]]; then
    echo "[dry-run] $*"
  else
    "$@"
  fi
}

echo "==> NavMark Installer"
echo "    Repo         : $REPO_DIR"
echo "    NAVMARK_HOME : $NAVMARK_HOME"
echo "    Bind Address : http://${NAVMARK_HOST}:${NAVMARK_PORT}"
echo "    CLI Bin Dir  : $BIN_DIR"

if [[ ! -f "$REPO_DIR/dist/cli/main.js" || ! -f "$REPO_DIR/web/dist/index.html" ]]; then
  echo "==> Building NavMark CLI, <50ms hook bundle, and Web Workbench 2.0..."
  if [[ "$DRY_RUN" -eq 1 ]]; then
    echo "[dry-run] (cd \"$REPO_DIR\" && npm run build)"
  else
    (cd "$REPO_DIR" && npm run build)
  fi
fi

run_cmd mkdir -p "$NAVMARK_HOME" "$NAVMARK_HOME/logs" "$BIN_DIR"
run_cmd chmod 700 "$NAVMARK_HOME" || true
run_cmd ln -sfn "$REPO_DIR/dist/cli/main.js" "$BIN_DIR/navmark"
run_cmd chmod +x "$REPO_DIR/dist/cli/main.js" || true

if [[ "$INSTALL_SERVICE" -eq 1 ]]; then
  OS_NAME="$(uname -s)"
  if [[ "$OS_NAME" == "Darwin" ]]; then
    LAUNCHD_DIR="${NAVMARK_LAUNCHD_DIR:-$HOME/Library/LaunchAgents}"
    PLIST_PATH="$LAUNCHD_DIR/io.navmark.server.plist"
    echo "==> Configuring macOS LaunchAgent: $PLIST_PATH"
    if [[ "$DRY_RUN" -eq 1 ]]; then
      echo "[dry-run] write $PLIST_PATH (port ${NAVMARK_PORT})"
    else
      mkdir -p "$LAUNCHD_DIR"
      cat >"$PLIST_PATH" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>io.navmark.server</string>
  <key>ProgramArguments</key>
  <array>
    <string>${NODE_BIN}</string>
    <string>${REPO_DIR}/dist/cli/main.js</string>
    <string>serve</string>
    <string>--host</string>
    <string>${NAVMARK_HOST}</string>
    <string>--port</string>
    <string>${NAVMARK_PORT}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>NAVMARK_HOME</key>
    <string>${NAVMARK_HOME}</string>
    <key>NAVMARK_PORT</key>
    <string>${NAVMARK_PORT}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${NAVMARK_HOME}/logs/server.out.log</string>
  <key>StandardErrorPath</key>
  <string>${NAVMARK_HOME}/logs/server.err.log</string>
</dict>
</plist>
EOF
      launchctl unload "$PLIST_PATH" >/dev/null 2>&1 || true
      launchctl load "$PLIST_PATH" >/dev/null 2>&1 || true
    fi
  elif [[ "$OS_NAME" == "Linux" ]]; then
    SYSTEMD_DIR="${NAVMARK_SYSTEMD_DIR:-$HOME/.config/systemd/user}"
    UNIT_PATH="$SYSTEMD_DIR/navmark.service"
    echo "==> Configuring Linux systemd user service: $UNIT_PATH"
    if [[ "$DRY_RUN" -eq 1 ]]; then
      echo "[dry-run] write $UNIT_PATH (port ${NAVMARK_PORT})"
    else
      mkdir -p "$SYSTEMD_DIR"
      cat >"$UNIT_PATH" <<EOF
[Unit]
Description=NavMark Local Engineering Memory & Verification Workbench
After=network.target

[Service]
Type=simple
Environment=NAVMARK_HOME=${NAVMARK_HOME}
Environment=NAVMARK_PORT=${NAVMARK_PORT}
ExecStart=${NODE_BIN} ${REPO_DIR}/dist/cli/main.js serve --host ${NAVMARK_HOST} --port ${NAVMARK_PORT}
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
EOF
      if command -v systemctl >/dev/null 2>&1; then
        systemctl --user daemon-reload >/dev/null 2>&1 || true
        systemctl --user enable --now navmark.service >/dev/null 2>&1 || true
      fi
    fi
  fi
fi

if [[ "$RUN_INIT" -eq 1 ]]; then
  echo "==> Running initial NavMark setup..."
  if [[ "$DRY_RUN" -eq 1 ]]; then
    echo "[dry-run] NAVMARK_HOME=\"$NAVMARK_HOME\" \"$NODE_BIN\" \"$REPO_DIR/dist/cli/main.js\" init --port \"$NAVMARK_PORT\" --no-open"
  else
    NAVMARK_HOME="$NAVMARK_HOME" "$NODE_BIN" "$REPO_DIR/dist/cli/main.js" init --port "$NAVMARK_PORT" --no-open
  fi
fi

echo "==> NavMark installed!"
echo "    CLI       : $BIN_DIR/navmark"
echo "    Workbench : http://${NAVMARK_HOST}:${NAVMARK_PORT}"
