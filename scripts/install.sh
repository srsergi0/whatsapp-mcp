#!/usr/bin/env bash
set -euo pipefail

REPO_SLUG="${WHATSAPP_MCP_REPO:-srsergi0/whatsapp-mcp}"
VERSION="${WHATSAPP_MCP_VERSION:-latest}"
FROM_SOURCE="${WHATSAPP_BUILD_FROM_SOURCE:-0}"
NO_REGISTER="${WHATSAPP_NO_REGISTER:-0}"
MCP_NAME="${WHATSAPP_MCP_NAME:-whatsapp}"
INSTALL_DIR="${WHATSAPP_MCP_DIR:-$HOME/whatsapp-mcp}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --from-source)
      FROM_SOURCE=1
      shift
      ;;
    --no-register)
      NO_REGISTER=1
      shift
      ;;
    --name)
      MCP_NAME="${2:?--name requires a value}"
      shift 2
      ;;
    --version)
      VERSION="${2:?--version requires a value}"
      shift 2
      ;;
    --dir)
      INSTALL_DIR="${2:?--dir requires a value}"
      shift 2
      ;;
    -h|--help)
      cat <<'EOF'
Usage: install.sh [--name NAME] [--no-register] [--from-source] [--version vX.Y.Z] [--dir PATH]

Installs WhatsApp MCP (Bun + precompiled Go bridge & proxy) and automatically
registers it in detected AI agents (Codex, Claude Code, Antigravity, Cursor,
Claude Desktop, OpenCode). Go and a C compiler are not required.
EOF
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

# Resolve repo root whether invoked from inside the repo or via curl | bash
SCRIPT_SOURCE="${BASH_SOURCE[0]:-}"
REPO_ROOT=""
if [[ -n "$SCRIPT_SOURCE" && -f "$SCRIPT_SOURCE" ]]; then
  CANDIDATE="$(cd "$(dirname "$SCRIPT_SOURCE")/.." && pwd)"
  if [[ -f "$CANDIDATE/whatsapp-mcp-bun/package.json" ]]; then
    REPO_ROOT="$CANDIDATE"
  fi
elif [[ -f "$PWD/whatsapp-mcp-bun/package.json" && -f "$PWD/whatsapp-bridge/go.mod" ]]; then
  REPO_ROOT="$PWD"
fi

if [[ -z "$REPO_ROOT" ]]; then
  REPO_ROOT="$INSTALL_DIR"
  if [[ -d "$REPO_ROOT/.git" ]]; then
    echo "Reusing existing repository at $REPO_ROOT (preserving whatsapp-bridge/store/)..."
  elif [[ -f "$REPO_ROOT/whatsapp-mcp-bun/package.json" ]]; then
    echo "Reusing existing directory at $REPO_ROOT (preserving whatsapp-bridge/store/)..."
  else
    mkdir -p "$(dirname "$REPO_ROOT")"
    if command -v git >/dev/null 2>&1; then
      echo "Cloning $REPO_SLUG into $REPO_ROOT..."
      git clone --branch main --depth 1 "https://github.com/${REPO_SLUG}.git" "$REPO_ROOT"
    else
      echo "Downloading $REPO_SLUG (main) into $REPO_ROOT..."
      tmp_src="$(mktemp -d)"
      trap 'rm -rf "$tmp_src"' EXIT
      curl -fsSL "https://github.com/${REPO_SLUG}/archive/refs/heads/main.tar.gz" | tar -xz -C "$tmp_src"
      extracted_dir="$(find "$tmp_src" -mindepth 1 -maxdepth 1 -type d | head -n1)"
      mv "$extracted_dir" "$REPO_ROOT"
    fi
  fi
fi

cd "$REPO_ROOT"

# 1. Ensure Bun >= 1.4.4
bun_bin="$(command -v bun || true)"
user_bun="${BUN_INSTALL:-$HOME/.bun}/bin/bun"
check_bun() {
  "$1" -e 'const [major, minor, patch] = Bun.version.split(".").map(Number); process.exit(major > 1 || (major === 1 && (minor > 4 || (minor === 4 && patch >= 4))) ? 0 : 1)'
}

if [[ -z "$bun_bin" ]] || ! check_bun "$bun_bin"; then
  bun_bin="$user_bun"
  if [[ -x "$bun_bin" ]] && ! check_bun "$bun_bin"; then
    echo "Upgrading Bun to >= 1.4.4..."
    "$bun_bin" upgrade || curl -fsSL https://bun.com/install | bash
  elif [[ ! -x "$bun_bin" ]]; then
    echo "Installing Bun..."
    curl -fsSL https://bun.com/install | bash
  fi
fi
check_bun "$bun_bin"
echo "Bun $( "$bun_bin" --version ): $bun_bin"

# 2. Install precompiled bridge & proxy (or compile from source)
detect_platform() {
  local raw_os raw_arch os arch
  raw_os="$(uname -s)"
  raw_arch="$(uname -m)"
  case "$raw_os" in
    Linux)  os="linux" ;;
    Darwin) os="darwin" ;;
    *) return 1 ;;
  esac
  case "$raw_arch" in
    x86_64|amd64)  arch="amd64" ;;
    arm64|aarch64) arch="arm64" ;;
    *) return 1 ;;
  esac
  printf '%s-%s\n' "$os" "$arch"
}

verify_sha256() {
  local file="$1" expected="$2" actual
  if command -v sha256sum >/dev/null 2>&1; then
    actual="$(sha256sum "$file" | awk '{print $1}')"
  elif command -v shasum >/dev/null 2>&1; then
    actual="$(shasum -a 256 "$file" | awk '{print $1}')"
  else
    echo "Warning: neither sha256sum nor shasum found; skipping checksum verification." >&2
    return 0
  fi
  if [[ "$actual" != "$expected" ]]; then
    echo "Checksum mismatch for $file (expected $expected, got $actual)" >&2
    return 1
  fi
}

download_prebuilt() {
  local platform archive base_url tmp_dl expected resolved_tag
  platform="$(detect_platform)" || return 1
  archive="whatsapp-mcp-bridge-${platform}.tar.gz"
  resolved_tag="$VERSION"
  if [[ "$VERSION" == "latest" ]]; then
    resolved_tag="$(curl -fsSL -H 'User-Agent: whatsapp-mcp-installer' "https://api.github.com/repos/${REPO_SLUG}/releases/latest" 2>/dev/null | sed -n 's/.*"tag_name"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n1 || true)"
    base_url="https://github.com/${REPO_SLUG}/releases/latest/download"
  else
    base_url="https://github.com/${REPO_SLUG}/releases/download/${VERSION}"
  fi

  tmp_dl="$(mktemp -d)"
  trap 'rm -rf "${tmp_dl:-}"' RETURN

  echo "Downloading precompiled bridge (${platform}, ${VERSION})..."
  curl -fsSL "${base_url}/${archive}" -o "${tmp_dl}/${archive}" || return 1
  if curl -fsSL "${base_url}/checksums.txt" -o "${tmp_dl}/checksums.txt" 2>/dev/null; then
    expected="$(grep " ${archive}\$" "${tmp_dl}/checksums.txt" | awk '{print $1}' | head -n1)"
    if [[ -n "$expected" ]]; then
      verify_sha256 "${tmp_dl}/${archive}" "$expected" || return 1
      echo "SHA-256 verified."
    fi
  fi

  tar -xzf "${tmp_dl}/${archive}" -C "$REPO_ROOT/whatsapp-bridge"
  chmod +x "$REPO_ROOT/whatsapp-bridge/whatsapp-bridge" "$REPO_ROOT/whatsapp-bridge/whatsapp-mcp-proxy"
  if [[ "$(uname -s)" == "Darwin" ]] && command -v xattr >/dev/null 2>&1; then
    xattr -d com.apple.quarantine "$REPO_ROOT/whatsapp-bridge/whatsapp-bridge" "$REPO_ROOT/whatsapp-bridge/whatsapp-mcp-proxy" 2>/dev/null || true
  fi
  if [[ -n "$resolved_tag" && "$resolved_tag" != "latest" ]]; then
    mkdir -p "$REPO_ROOT/whatsapp-bridge/store"
    printf '%s\n' "$resolved_tag" > "$REPO_ROOT/whatsapp-bridge/store/installed-version"
  fi
  return 0
}

build_from_source() {
  echo "Building bridge from source (requires Go 1.26+ and a C compiler)..."
  command -v go >/dev/null 2>&1 || {
    echo "Go 1.26+ is required to build from source (https://go.dev/dl/)." >&2
    exit 1
  }
  (cd "$REPO_ROOT/whatsapp-bridge" && CGO_ENABLED=1 go build -mod=readonly -trimpath -ldflags="-s -w" -o whatsapp-bridge .)
  (cd "$REPO_ROOT/whatsapp-bridge" && CGO_ENABLED=0 go build -mod=readonly -trimpath -ldflags="-s -w" -o whatsapp-mcp-proxy ./cmd/mcp-proxy)
}

if [[ "$FROM_SOURCE" == "1" ]]; then
  build_from_source
elif ! download_prebuilt; then
  echo "Precompiled release unavailable for this platform; falling back to source build..." >&2
  build_from_source
fi

# 3. Install Bun dependencies
echo "Installing Bun MCP server dependencies..."
(cd "$REPO_ROOT/whatsapp-mcp-bun" && "$bun_bin" install --frozen-lockfile)

# 4. Auto-register MCP in detected AI agents
if [[ "$NO_REGISTER" != "1" && -f "$REPO_ROOT/scripts/register-mcp.ts" ]]; then
  echo ""
  "$bun_bin" "$REPO_ROOT/scripts/register-mcp.ts" --name "$MCP_NAME" --bun "$bun_bin" --entry "$REPO_ROOT/whatsapp-mcp-bun/index.ts"
fi

cat <<EOF

Installation complete!
- Repo:   $REPO_ROOT
- Bun:    $bun_bin
- Bridge: $REPO_ROOT/whatsapp-bridge/whatsapp-bridge

Next step:
  Open a new chat in your AI agent and call session_pair with your international phone number
  (e.g. 519XXXXXXXX) to get an 8-digit pairing code.
  The MCP starts the local WhatsApp bridge automatically and chooses a free port.
EOF
