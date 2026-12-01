#!/data/data/com.termux/files/usr/bin/bash
# whatsapp-mcp — Termux installer (Android)
# Installs Go + Python, builds the bridge, installs the MCP server.
# Run inside Termux:  bash scripts/install-termux.sh
set -euo pipefail
cd "$(dirname "$0")/.."
ROOT="$(pwd)"

echo "==> Termux packages"
pkg update -y
pkg install -y golang clang python git

echo "==> Building the WhatsApp bridge (Go, native arm64 — this can take a few minutes)"
cd "$ROOT/whatsapp-bridge"
export CGO_ENABLED=1
GOFLAGS=-mod=mod go build -o whatsapp-bridge .
echo "    OK: whatsapp-bridge/whatsapp-bridge"

echo "==> Installing the MCP server (Python)"
cd "$ROOT/whatsapp-mcp-server"
pip install --upgrade pip
pip install httpx "mcp[cli]>=1.6.0" requests
python3 -m py_compile main.py extra.py whatsapp.py audio.py
echo "    OK: MCP server ready"

echo "==> Installing the MCP proxy (for ChatGPT remote access)"
pip install mcp-proxy
pkg install -y cloudflared || echo "    NOTE: cloudflared package not found — see docs/TERMUX.md for tunnel alternatives"

cat <<'NEXT'

==> Done. Next steps:
  1) Keep Android from killing Termux:
       termux-wake-lock
     and set Termux battery usage to "Unrestricted" in Android settings.
  2) Pair your number:        ./scripts/start-bridge.sh
     (first run prints a pairing code — WhatsApp -> Linked devices ->
      Link with phone number instead)
  3) For ChatGPT access:      ./scripts/start-termux.sh
     It starts bridge + MCP proxy + Cloudflare tunnel and prints the
     HTTPS URL to paste into ChatGPT (Settings -> Connectors).
  Full guide: docs/TERMUX.md
NEXT
