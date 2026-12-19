#!/bin/sh
# One container runs one bridge, which the MCP service starts and keeps alive. The bridge is detached
# from the service, so it is closed here: WhatsApp sees a clean disconnection before the container ends.
set -u
umask 077

bun index.js --service --remote &
mcp=$!

stop() {
  kill -TERM "$mcp" 2>/dev/null
  wait "$mcp" 2>/dev/null
  pkill -TERM -x whatsapp-bridge 2>/dev/null
  i=0
  while pgrep -x whatsapp-bridge >/dev/null && [ "$i" -lt 100 ]; do sleep 0.1; i=$((i + 1)); done
}
trap 'stop; exit 0' TERM INT

wait "$mcp"
code=$?
stop
exit "$code"
