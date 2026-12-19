#!/usr/bin/env bash
set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INSTALL_DIR="$HOME/.local/share/shapeup-print-agent"
AGENT_FILE="$INSTALL_DIR/shapeup-print-agent.mjs"
LOCAL_AGENT_FILE="$SCRIPT_DIR/shapeup-print-agent.mjs"
AGENT_URL="https://app.shapeupcrm.biz.id/downloads/shapeup-print-agent.mjs"
SERVICE_DIR="$HOME/.config/systemd/user"
SERVICE_FILE="$SERVICE_DIR/shapeup-print-agent.service"

echo "=================================================="
echo " ShapeUp POS Print Agent Setup (Ubuntu / Linux)   "
echo "=================================================="

NODE_BIN="$(command -v node || true)"
if [ -z "$NODE_BIN" ]; then
  echo ""
  echo "[INFO] Node.js belum terpasang di komputer ini."
  echo "       Memasang Node.js secara otomatis (pastikan koneksi internet aktif)..."
  echo ""
  if command -v apt-get >/dev/null 2>&1; then
    if [ "$(id -u)" -eq 0 ]; then
      apt-get update && apt-get install -y nodejs
    else
      sudo apt-get update && sudo apt-get install -y nodejs
    fi
  fi
  NODE_BIN="$(command -v node || true)"
  if [ -z "$NODE_BIN" ]; then
    echo ""
    echo "[ERROR] Gagal memasang Node.js secara otomatis."
    echo "Pastikan koneksi internet aktif, lalu pasang manual dengan:"
    echo "  sudo apt update && sudo apt install -y nodejs"
    echo ""
    exit 1
  fi
  echo "[OK] Node.js berhasil dipasang ($NODE_BIN)."
  echo ""
fi

mkdir -p "$INSTALL_DIR"

echo "[1/3] Menyiapkan file ShapeUp Print Agent terbaru..."
DOWNLOADED=0
if command -v curl >/dev/null 2>&1; then
  if curl -fsSL --connect-timeout 5 "$AGENT_URL" -o "$AGENT_FILE.tmp"; then
    mv "$AGENT_FILE.tmp" "$AGENT_FILE"
    DOWNLOADED=1
  else
    rm -f "$AGENT_FILE.tmp"
  fi
elif command -v wget >/dev/null 2>&1; then
  if wget -q --timeout=5 -O "$AGENT_FILE.tmp" "$AGENT_URL"; then
    mv "$AGENT_FILE.tmp" "$AGENT_FILE"
    DOWNLOADED=1
  else
    rm -f "$AGENT_FILE.tmp"
  fi
fi

if [ "$DOWNLOADED" -eq 0 ]; then
  if [ -f "$LOCAL_AGENT_FILE" ]; then
    cp "$LOCAL_AGENT_FILE" "$AGENT_FILE"
  elif [ ! -f "$AGENT_FILE" ]; then
    echo "[ERROR] Tidak dapat mengunduh dari $AGENT_URL dan shapeup-print-agent.mjs tidak ditemukan di $SCRIPT_DIR."
    exit 1
  fi
fi

echo "[2/3] Mengatur auto-start di background..."
if command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
  mkdir -p "$SERVICE_DIR"
  cat >"$SERVICE_FILE" <<EOF
[Unit]
Description=ShapeUp POS Local & LAN Print Agent
After=network.target

[Service]
Type=simple
ExecStart=$NODE_BIN $AGENT_FILE
Restart=always
RestartSec=3
StandardOutput=append:$INSTALL_DIR/agent.log
StandardError=append:$INSTALL_DIR/agent.log

[Install]
WantedBy=default.target
EOF

  systemctl --user daemon-reload
  systemctl --user enable shapeup-print-agent.service >/dev/null 2>&1 || true
  systemctl --user restart shapeup-print-agent.service
  loginctl enable-linger "$USER" 2>/dev/null || true
  echo "  -> Service systemd 'shapeup-print-agent' AKTIF & otomatis menyala saat PC restart."
else
  pkill -f "shapeup-print-agent.mjs" 2>/dev/null || true
  nohup "$NODE_BIN" "$AGENT_FILE" >"$INSTALL_DIR/agent.log" 2>&1 &
  echo "  -> Agent dijalankan di background (PID: $!, log: $INSTALL_DIR/agent.log)."
fi

echo ""
echo "[3/3] Informasi Printer & Alamat WiFi/LAN PC ini:"
echo "Printer CUPS yang terdeteksi:"
lpstat -p 2>/dev/null || echo "  (Tidak ada printer CUPS atau cups-client belum aktif)"
echo ""
echo "Alamat akses untuk Tablet / HP APK (jaringan WiFi yang sama):"
if command -v hostname >/dev/null 2>&1; then
  for ip in $(hostname -I 2>/dev/null); do
    case "$ip" in
      *:*) ;;
      127.*) ;;
      *) echo "  -> http://$ip:19191" ;;
    esac
  done
fi
echo ""
echo "Jika memakai Firewall Ubuntu (UFW), pastikan port 19191 diizinkan:"
echo "  sudo ufw allow 19191/tcp"
echo ""
echo "SELESAI! Terminal ini sudah aman untuk ditutup — Print Agent tetap aktif di background."
