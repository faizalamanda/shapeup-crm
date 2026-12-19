#!/usr/bin/env bash
set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INSTALL_DIR="$HOME/Library/Application Support/ShapeUpPrintAgent"
AGENT_FILE="$INSTALL_DIR/shapeup-print-agent.mjs"
LOCAL_AGENT_FILE="$SCRIPT_DIR/shapeup-print-agent.mjs"
AGENT_URL="https://app.shapeupcrm.biz.id/downloads/shapeup-print-agent.mjs"
LAUNCH_DIR="$HOME/Library/LaunchAgents"
PLIST_FILE="$LAUNCH_DIR/com.shapeup.print-agent.plist"

echo "=================================================="
echo " ShapeUp POS Print Agent Setup (macOS)            "
echo "=================================================="

NODE_BIN="$(command -v node || true)"
if [ -z "$NODE_BIN" ]; then
  echo ""
  echo "[INFO] Node.js belum terpasang di Mac ini."
  echo "       Memasang Node.js secara otomatis (pastikan koneksi internet aktif)..."
  echo ""
  if command -v brew >/dev/null 2>&1; then
    brew install node
  elif command -v curl >/dev/null 2>&1 && command -v python3 >/dev/null 2>&1; then
    NODE_VER="$(curl -fsSL --connect-timeout 10 https://nodejs.org/dist/index.json | python3 -c "import sys,json; data=json.load(sys.stdin); print(next(x['version'] for x in data if x.get('lts')))" 2>/dev/null || true)"
    if [ -n "$NODE_VER" ]; then
      TMP_PKG="/tmp/nodejs-lts-${NODE_VER}.pkg"
      echo "[INFO] Mengunduh installer resmi Node.js $NODE_VER..."
      if curl -fsSL --connect-timeout 15 "https://nodejs.org/dist/${NODE_VER}/node-${NODE_VER}.pkg" -o "$TMP_PKG"; then
        echo "[INFO] Memasang Node.js (mungkin meminta password Mac Anda)..."
        sudo installer -pkg "$TMP_PKG" -target /
        rm -f "$TMP_PKG"
      else
        rm -f "$TMP_PKG"
      fi
    fi
  fi
  export PATH="/usr/local/bin:/opt/homebrew/bin:$PATH"
  NODE_BIN="$(command -v node || true)"
  if [ -z "$NODE_BIN" ]; then
    echo ""
    echo "[ERROR] Gagal memasang Node.js secara otomatis."
    echo "Pastikan koneksi internet aktif, lalu pasang manual via Homebrew:"
    echo "  brew install node"
    echo "Atau unduh installer resmi dari: https://nodejs.org"
    echo ""
    exit 1
  fi
  echo "[OK] Node.js berhasil dipasang ($NODE_BIN)."
  echo ""
fi

mkdir -p "$INSTALL_DIR" "$LAUNCH_DIR"

echo "[1/3] Menyiapkan file ShapeUp Print Agent terbaru..."
if command -v curl >/dev/null 2>&1 && curl -fsSL --connect-timeout 5 "$AGENT_URL" -o "$AGENT_FILE.tmp"; then
  mv "$AGENT_FILE.tmp" "$AGENT_FILE"
elif [ -f "$LOCAL_AGENT_FILE" ]; then
  cp "$LOCAL_AGENT_FILE" "$AGENT_FILE"
elif [ ! -f "$AGENT_FILE" ]; then
  echo "[ERROR] Gagal mengunduh shapeup-print-agent.mjs dan file lokal tidak ditemukan."
  exit 1
fi

echo "[2/3] Mengatur LaunchAgent auto-start di background..."
cat >"$PLIST_FILE" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.shapeup.print-agent</string>
  <key>ProgramArguments</key>
  <array>
    <string>$NODE_BIN</string>
    <string>$AGENT_FILE</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>$INSTALL_DIR/agent.log</string>
  <key>StandardErrorPath</key>
  <string>$INSTALL_DIR/agent.log</string>
</dict>
</plist>
EOF

launchctl unload "$PLIST_FILE" 2>/dev/null || true
launchctl load -w "$PLIST_FILE"

echo ""
echo "[3/3] Printer macOS (CUPS) & Alamat WiFi/LAN Mac ini:"
lpstat -p 2>/dev/null || echo "  (Belum ada printer terpasang di System Settings)"
echo ""
if command -v ifconfig >/dev/null 2>&1; then
  ifconfig | awk '/inet / && $2 != "127.0.0.1" { print "  -> http://" $2 ":19191" }'
fi
echo ""
echo "SELESAI! LaunchAgent aktif di background & otomatis jalan saat Mac restart. Terminal boleh ditutup."
