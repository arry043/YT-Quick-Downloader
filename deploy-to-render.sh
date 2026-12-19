#!/usr/bin/env bash
set -euo pipefail

if [ "$#" -lt 1 ]; then
  echo "Usage: $0 <BACKEND_BASE_URL>"
  echo "Example: $0 https://yt-quick-download-api.onrender.com"
  exit 1
fi

RAW_URL="${1%/}"
API_URL="${RAW_URL}/api"
HOST_PERM="${RAW_URL}/*"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
EXT_DIR="${SCRIPT_DIR}/extension"

node -e '
const fs = require("fs");
const path = require("path");

const extDir = process.argv[1];
const apiUrl = process.argv[2];
const hostPerm = process.argv[3];

const jsFiles = [
  "utils/constants.js",
  "utils/storage.js",
];

for (const rel of jsFiles) {
  const filePath = path.join(extDir, rel);
  let content = fs.readFileSync(filePath, "utf8");
  content = content.replace(/https?:\/\/[^'\''"\s]+\/api/g, apiUrl);
  fs.writeFileSync(filePath, content, "utf8");
  console.log("Updated", rel);
}

const popupHtmlPath = path.join(extDir, "popup/popup.html");
let popupHtml = fs.readFileSync(popupHtmlPath, "utf8");
popupHtml = popupHtml.replace(/https?:\/\/[^"\s]+\/api/g, apiUrl);
fs.writeFileSync(popupHtmlPath, popupHtml, "utf8");
console.log("Updated popup/popup.html");

const manifestPath = path.join(extDir, "manifest.json");
const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
manifest.host_permissions = ["*://*.youtube.com/*", hostPerm];
fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 4) + "\n", "utf8");
console.log("Updated manifest.json");
' "$EXT_DIR" "$API_URL" "$HOST_PERM"

echo "Done. Reload the extension in chrome://extensions/."
