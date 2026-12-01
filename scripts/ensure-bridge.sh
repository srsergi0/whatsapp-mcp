#!/usr/bin/env bash
# Watchdog example: starts the bridge if it is not running.
# Run from cron every 10 minutes:  */10 * * * * /path/to/whatsapp-mcp/scripts/ensure-bridge.sh
set -uo pipefail
cd "$(dirname "$0")/../whatsapp-bridge"
if ! pgrep -x whatsapp-bridge >/dev/null; then
  nohup ./whatsapp-bridge >> bridge.log 2>&1 &
  echo "$(date -Is) bridge restarted" >> bridge.log
fi
