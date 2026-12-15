#!/usr/bin/env bash
set -euo pipefail

SERVICE_FILE="$HOME/.config/systemd/user/shapeup-print-agent.service"

systemctl --user disable --now shapeup-print-agent.service 2>/dev/null || true
rm -f "$SERVICE_FILE"
systemctl --user daemon-reload

echo "✓ ShapeUp Print Agent berhasil dihentikan dan dihapus dari autostart."

