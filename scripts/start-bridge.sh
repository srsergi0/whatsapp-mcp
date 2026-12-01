#!/usr/bin/env bash
# Starts the WhatsApp bridge in the foreground.
# First run prints a pairing code: WhatsApp -> Linked devices -> Link with phone number.
# Port: WHATSAPP_BRIDGE_PORT (default 8080). Session lives in whatsapp-bridge/store/.
set -euo pipefail
cd "$(dirname "$0")/../whatsapp-bridge"
if [ ! -x ./whatsapp-bridge ]; then
  echo "Bridge not built yet — running scripts/install.sh first"
  "$(dirname "$0")/install.sh"
fi
exec ./whatsapp-bridge
