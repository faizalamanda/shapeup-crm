#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
AGENT_PATH="$SCRIPT_DIR/agent.mjs"
NODE_BIN="$(command -v node || true)"

if [ -z "$NODE_BIN" ]; then
  echo "ERROR: Node.js tidak ditemukan. Silakan install Node.js terlebih dahulu."
  exit 1
fi

if [ ! -f "$AGENT_PATH" ]; then
  echo "ERROR: File $AGENT_PATH tidak ditemukan."
  exit 1
fi

SERVICE_DIR="$HOME/.config/systemd/user"
SERVICE_FILE="$SERVICE_DIR/shapeup-print-agent.service"

mkdir -p "$SERVICE_DIR"

cat > "$SERVICE_FILE" <<EOF
[Unit]
Description=ShapeUp POS Local Print Agent
After=network.target cups.service

[Service]
Type=simple
ExecStart=$NODE_BIN $AGENT_PATH
Restart=always
RestartSec=3

[Install]
WantedBy=default.target
EOF

systemctl --user daemon-reload
systemctl --user enable --now shapeup-print-agent.service

echo "✓ ShapeUp Print Agent berhasil dipasang dan berjalan otomatis di background (127.0.0.1:19191)."
echo "  Agent akan otomatis menyala setiap kali Ubuntu dinyalakan/login."

