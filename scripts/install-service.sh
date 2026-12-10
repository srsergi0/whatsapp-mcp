#!/usr/bin/env bash
# Instala (o actualiza) el MCP de WhatsApp como servicio systemd fijo. Idempotente: puedes
# ejecutarlo tantas veces como quieras. Por defecto crea un servicio de usuario (sin sudo).
#
#   scripts/install-service.sh            # servicio de usuario (~/.config/systemd/user)
#   scripts/install-service.sh --system   # servicio de sistema (/etc/systemd/system, requiere sudo)
#   scripts/install-service.sh --http     # además sirve MCP por HTTP en 127.0.0.1:3939
#   scripts/install-service.sh --no-env   # no añade NOTIFY_ONLY_SERVICE=1 a .env.local
#   scripts/install-service.sh --uninstall
set -euo pipefail

NAME="${WHATSAPP_SERVICE_NAME:-whatsapp-mcp}"
MODE=user
EXTRA_ARGS=""
TOUCH_ENV=1
UNINSTALL=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --system) MODE=system ;;
    --user) MODE=user ;;
    --http) EXTRA_ARGS=" --http" ;;
    --no-env) TOUCH_ENV=0 ;;
    --uninstall) UNINSTALL=1 ;;
    --name) NAME="${2:?--name necesita un valor}"; shift ;;
    -h|--help) sed -n '2,10p' "$0"; exit 0 ;;
    *) echo "Opción desconocida: $1" >&2; exit 1 ;;
  esac
  shift
done

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TEMPLATE="$REPO/scripts/whatsapp-mcp.service.in"
ENV_FILE="$REPO/whatsapp-mcp-bun/.env.local"

if [[ $MODE == system ]]; then
  UNIT_DIR=/etc/systemd/system
  SUDO=""; [[ $EUID -ne 0 ]] && SUDO=sudo
  CTL=($SUDO systemctl)
  RUN_USER="${SUDO_USER:-$(id -un)}"
  USER_LINE="User=$RUN_USER"$'\n'
  WANTED_BY=multi-user.target
else
  UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
  SUDO=""
  CTL=(systemctl --user)
  USER_LINE=""
  WANTED_BY=default.target
fi
UNIT="$UNIT_DIR/$NAME.service"

if [[ $UNINSTALL == 1 ]]; then
  "${CTL[@]}" disable --now "$NAME.service" 2>/dev/null || true
  $SUDO rm -f "$UNIT"
  "${CTL[@]}" daemon-reload
  echo "Servicio $NAME eliminado (el store y .env.local no se tocan)."
  exit 0
fi

BUN="$(command -v bun || true)"
[[ -z $BUN && -x "$HOME/.bun/bin/bun" ]] && BUN="$HOME/.bun/bin/bun"
[[ -n $BUN ]] || { echo "No encuentro bun. Instálalo o añádelo al PATH." >&2; exit 1; }

# PATH del servicio: bun y, si existe, el CLI de Orca (necesario para ORCA_NOTIFY_BOT).
SVC_PATH="$(dirname "$BUN")"
ORCA="$(command -v orca || true)"
[[ -z $ORCA && -x "$HOME/.config/orca/cli/bin/orca" ]] && ORCA="$HOME/.config/orca/cli/bin/orca"
[[ -n $ORCA ]] && SVC_PATH="$SVC_PATH:$(dirname "$ORCA")"
SVC_PATH="$SVC_PATH:/usr/local/bin:/usr/bin:/bin"

( cd "$REPO/whatsapp-mcp-bun" && "$BUN" install --frozen-lockfile >/dev/null )

# Los MCP de cada chat leen el mismo .env.local: con NOTIFY_ONLY_SERVICE=1 solo avisa el servicio.
# Solo se añade la línea si falta; nunca se muestran ni modifican las demás variables.
if [[ $TOUCH_ENV == 1 ]] && ! grep -qE '^\s*NOTIFY_ONLY_SERVICE\s*=' "$ENV_FILE" 2>/dev/null; then
  [[ -s $ENV_FILE && -n "$(tail -c1 "$ENV_FILE")" ]] && echo >> "$ENV_FILE"
  echo 'NOTIFY_ONLY_SERVICE=1' >> "$ENV_FILE"
  chmod 600 "$ENV_FILE"
  echo "Añadido NOTIFY_ONLY_SERVICE=1 a whatsapp-mcp-bun/.env.local"
fi

esc() { printf '%s' "$1" | sed 's/[\/&|]/\\&/g'; }
TMP="$(mktemp)"
trap 'rm -f "$TMP"' EXIT
sed -e "s|@REPO@|$(esc "$REPO")|g" -e "s|@BUN@|$(esc "$BUN")|g" -e "s|@PATH@|$(esc "$SVC_PATH")|g" \
    -e "s|@EXTRA_ARGS@|$(esc "$EXTRA_ARGS")|g" -e "s|@WANTED_BY@|$WANTED_BY|g" "$TEMPLATE" \
  | awk -v line="$USER_LINE" '{ sub(/@USER_LINE@/, line); print }' > "$TMP"

$SUDO mkdir -p "$UNIT_DIR"
CHANGED=0
if ! cmp -s "$TMP" "$UNIT" 2>/dev/null; then
  $SUDO install -m 644 "$TMP" "$UNIT"
  CHANGED=1
fi
"${CTL[@]}" daemon-reload
"${CTL[@]}" enable "$NAME.service" >/dev/null
if [[ $CHANGED == 1 ]] || ! "${CTL[@]}" is-active --quiet "$NAME.service"; then
  "${CTL[@]}" restart "$NAME.service"
fi

if [[ $MODE == user ]] && command -v loginctl >/dev/null && [[ "$(loginctl show-user "$(id -un)" -p Linger --value 2>/dev/null)" != yes ]]; then
  echo "AVISO: sin 'linger' el servicio de usuario se para al cerrar sesión. Ejecuta una vez:"
  echo "  sudo loginctl enable-linger $(id -un)"
fi
echo "Servicio $NAME instalado en $UNIT"
"${CTL[@]}" --no-pager --lines=0 status "$NAME.service" || true
