#!/usr/bin/env bash
set -e

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
AGENT_FILE="$SCRIPT_DIR/shapeup-print-agent.mjs"
AGENT_URL="https://app.shapeupcrm.biz.id/downloads/shapeup-print-agent.mjs"

echo "=========================================="
echo " ShapeUp POS Print Agent (macOS)          "
echo "=========================================="

if ! command -v node >/dev/null 2>&1; then
  echo ""
  echo "[ERROR] Node.js belum terpasang di Mac ini."
  echo "Silakan pasang via Homebrew: brew install node"
  echo "Atau unduh installer resmi dari: https://nodejs.org"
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
  else
    echo "[ERROR] File shapeup-print-agent.mjs tidak ditemukan. Unduh manual dari $AGENT_URL ke $SCRIPT_DIR"
    exit 1
  fi
fi

echo ""
echo "Printer macOS (CUPS) yang terdeteksi:"
lpstat -p 2>/dev/null || echo "  (Belum ada printer terpasang di System Settings)"
echo ""

node "$AGENT_FILE"

