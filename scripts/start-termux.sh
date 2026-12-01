#!/data/data/com.termux/files/usr/bin/bash
# whatsapp-mcp — Termux runtime for ChatGPT access.
# Starts: bridge (localhost:8080) + MCP proxy (localhost:8000/mcp)
#         + Cloudflare quick tunnel (prints a public HTTPS URL).
#
# SECURITY: the tunnel URL is a secret — anyone with it can use your
# WhatsApp through ChatGPT's connector. Keep it private. Restarting this
# script rotates the URL. Stop everything with Ctrl+C / closing Termux.
set -uo pipefail
cd "$(dirname "$0")/.."
ROOT="$(pwd)"

termux-wake-lock 2>/dev/null || true

echo "==> Starting bridge on :8080"
cd "$ROOT/whatsapp-bridge"
./whatsapp-bridge > "$ROOT/bridge-termux.log" 2>&1 &
BRIDGE_PID=$!
sleep 5
if ! kill -0 $BRIDGE_PID 2>/dev/null; then
  echo "ERROR: bridge died — see bridge-termux.log (pair first with scripts/start-bridge.sh)"
  exit 1
fi

echo "==> Starting MCP proxy on :8000"
cd "$ROOT"
mcp-proxy --port 8000 --host 127.0.0.1 -- \
  python3 "$ROOT/whatsapp-mcp-server/main.py" > "$ROOT/proxy-termux.log" 2>&1 &
PROXY_PID=$!
sleep 4

echo "==> Opening Cloudflare tunnel (your ChatGPT connector URL appears below)"
echo "    In ChatGPT: Settings -> Connectors -> Create -> paste the"
echo "    https://....trycloudflare.com URL + /mcp"
cloudflared tunnel --url http://localhost:8000

# cleanup on exit
kill $BRIDGE_PID $PROXY_PID 2>/dev/null || true
termux-wake-unlock 2>/dev/null || true
