#!/usr/bin/env bash
set -euo pipefail

# Installer for YT Quick Download Engine (macOS Chrome Native Messaging Host)
# Usage: ./install-macos.sh <CHROME_EXTENSION_ID>

EXT_ID="${1:-}"
if [[ -z "$EXT_ID" ]]; then
  echo "Usage: $0 <CHROME_EXTENSION_ID>"
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TARGET_BIN="/usr/local/bin/ytqd-engine"
MANIFEST_DIR="$HOME/Library/Application Support/Google/Chrome/NativeMessagingHosts"
MANIFEST_PATH="$MANIFEST_DIR/com.ytqd.engine.json"

mkdir -p "$MANIFEST_DIR"
mkdir -p "$(dirname "$TARGET_BIN")"

ln -sf "$SCRIPT_DIR/ytqd-engine.js" "$TARGET_BIN"
chmod +x "$SCRIPT_DIR/ytqd-engine.js"

sed "s|REPLACE_WITH_EXTENSION_ID|$EXT_ID|g" "$SCRIPT_DIR/com.ytqd.engine.json" > "$MANIFEST_PATH"

echo "Installed YT Quick Download Engine:"
echo "  Binary symlink: $TARGET_BIN -> $SCRIPT_DIR/ytqd-engine.js"
echo "  Native manifest: $MANIFEST_PATH"
