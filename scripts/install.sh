#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."

bun_bin="$(command -v bun || true)"
user_bun="${BUN_INSTALL:-$HOME/.bun}/bin/bun"
check_bun() {
  "$1" -e 'const [major, minor, patch] = Bun.version.split(".").map(Number); process.exit(major > 1 || (major === 1 && (minor > 4 || (minor === 4 && patch >= 4))) ? 0 : 1)'
}

if [[ -z "$bun_bin" ]] || ! check_bun "$bun_bin"; then
  bun_bin="$user_bun"
  if [[ ! -x "$bun_bin" ]] || ! check_bun "$bun_bin"; then
    curl -fsSL https://bun.com/install | bash
  fi
fi
check_bun "$bun_bin"

command -v go >/dev/null || { echo "Go 1.26+ is required to build the bridge (https://go.dev/dl/)" >&2; exit 1; }
(cd whatsapp-bridge && CGO_ENABLED=1 go build -mod=readonly -o whatsapp-bridge .)
(cd whatsapp-bridge && CGO_ENABLED=0 go build -mod=readonly -trimpath -ldflags="-s -w" -o whatsapp-mcp-proxy ./cmd/mcp-proxy)
(cd whatsapp-mcp-bun && "$bun_bin" install --frozen-lockfile)

printf 'Bun: %s\n' "$bun_bin"
printf 'Then run ./scripts/start-bridge.sh and register %s/whatsapp-mcp-bun/index.ts with Bun.\n' "$PWD"
