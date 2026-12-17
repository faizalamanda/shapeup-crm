#!/usr/bin/env bash
set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
AGENT_FILE="$SCRIPT_DIR/shapeup-print-agent.mjs"
AGENT_URL="https://app.shapeupcrm.biz.id/downloads/shapeup-print-agent.mjs"

echo "=========================================="
echo " ShapeUp POS Print Agent (Ubuntu / Linux) "
echo "=========================================="

if ! command -v node >/dev/null 2>&1; then
  echo ""
  echo "[ERROR] Node.js belum terpasang di komputer ini."
  echo "Silakan pasang terlebih dahulu dengan perintah:"
  echo "  sudo apt update && sudo apt install -y nodejs"
  echo ""
  exit 1
fi

if [ ! -f "$AGENT_FILE" ]; then
  echo "[Info] Mengunduh shapeup-print-agent.mjs..."
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL "$AGENT_URL" -o "$AGENT_FILE" || {
      echo "[ERROR] Gagal mengunduh dari $AGENT_URL. Pastikan internet aktif atau letakkan file shapeup-print-agent.mjs di folder yang sama."
      exit 1
    }
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$AGENT_FILE" "$AGENT_URL" || {
      echo "[ERROR] Gagal mengunduh dari $AGENT_URL. Pastikan internet aktif atau letakkan file shapeup-print-agent.mjs di folder yang sama."
      exit 1
    }
  else
    echo "[ERROR] File shapeup-print-agent.mjs tidak ditemukan dan curl/wget tidak tersedia."
    echo "Silakan unduh manual dari $AGENT_URL ke folder: $SCRIPT_DIR"
    exit 1
  fi
fi

echo ""
echo "Printer CUPS yang terdeteksi di sistem:"
lpstat -p 2>/dev/null || echo "  (Tidak ada printer CUPS atau cups-client belum aktif)"
echo ""
echo "Tips Firewall (jika Tablet/HP APK gagal terhubung lewat WiFi):"
echo "  sudo ufw allow 19191/tcp"
echo ""

exec node "$AGENT_FILE"

