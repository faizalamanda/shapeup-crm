#!/usr/bin/env bash
set -euo pipefail

PLIST_FILE="$HOME/Library/LaunchAgents/com.shapeup.printagent.plist"
launchctl unload "$PLIST_FILE" 2>/dev/null || true
rm -f "$PLIST_FILE"

echo "✓ ShapeUp Print Agent berhasil dihentikan dan dihapus dari LaunchAgents macOS."

