# WhatsApp MCP

Lee y gestiona mensajes, grupos, comunidades y canales de WhatsApp desde **Codex, Claude Code, Antigravity, Cursor, Claude Desktop u OpenCode** usando Bun y hypermeow (fork de whatsmeow).
Consulta las [herramientas disponibles](docs/FUNCTIONS.md).

- **Sin Go ni compilador C:** binarios precompilados con verificación SHA-256 en [GitHub Releases](https://github.com/srsergi0/whatsapp-mcp/releases) (Windows x64, macOS arm64/amd64, Linux amd64/arm64).
- **Sin terminales abiertas ni conflictos de puerto:** el MCP arranca el puente local automáticamente en segundo plano y elige un puerto libre si `8080` está ocupado.
- **Auto-actualización integrada:** comprueba nuevos Releases en segundo plano (cada 6h) y actualiza código + binarios precompilados verificados con SHA-256 sin perder tu sesión (`whatsapp-bridge/store/`). También puedes actualizar al instante con la herramienta `session_update`.
- **Vinculación por código de 8 dígitos desde el chat:** usa `session_pair(phone="...")` para vincular con tu número (preferido sobre QR para evitar problemas de visualización en terminal/chat; `method="qr"` queda como alternativa opcional).

## Servidor propio con Docker

Enlaza WhatsApp una vez en tu servidor y conéctate desde cualquier computadora o desde Claude web. Incluye un panel para enlazar sesiones y elegir a cuáles accede cada aplicación: [docs/DOCKER.md](docs/DOCKER.md).

## Instala con un agente de IA

Solo dile a tu agente:

> Instala este MCP: https://github.com/srsergi0/whatsapp-mcp

Instrucciones para el agente (2 pasos):

1. **Ejecuta el instalador** (descarga el repo si falta preservando `whatsapp-bridge/store/`, baja el binario precompilado, instala/actualiza Bun a `>=1.4.4`, instala dependencias y registra automáticamente el MCP en los agentes detectados):
   - **Windows (PowerShell):**
     ```powershell
     irm https://raw.githubusercontent.com/srsergi0/whatsapp-mcp/main/scripts/install.ps1 | iex
     ```
   - **macOS / Linux:**
     ```sh
     curl -fsSL https://raw.githubusercontent.com/srsergi0/whatsapp-mcp/main/scripts/install.sh | bash
     ```
   *(Si el usuario pidió reemplazar una instalación anterior llamada `whatsapp`, define `WHATSAPP_MCP_NAME=whatsapp` antes de ejecutar el comando.)*
2. **Vincula por pairing code y verifica:** abre un chat nuevo (si el cliente no recarga MCPs en caliente), pide al usuario su número de WhatsApp en formato internacional (ej. `519XXXXXXXX`) y llama a `session_pair(phone="519XXXXXXXX")` para generar un **código numérico de 8 dígitos** que el usuario ingresa en **WhatsApp → Dispositivos vinculados → Vincular un dispositivo → Vincular con el número de teléfono**. *(Prioriza siempre el código numérico; usa `session_pair(method="qr")` solo si el usuario pide QR explícitamente.)* Después confirma que `session_status` devuelva `connected: true` y `logged_in: true`.

## Modo HTTP (Orca u otra app por URL)

Arranca el servidor MCP Streamable HTTP (solo escucha en `127.0.0.1`) desde la carpeta del repositorio:

```sh
cd whatsapp-mcp-bun && bun run start:http   # equivale a: bun index.ts --http
```

- **URL para pegar en Orca ("Agregar una app por URL"):** `http://127.0.0.1:3939/mcp` (también vale `http://localhost:3939/mcp`). Cambia el puerto con `WHATSAPP_MCP_PORT` (no uses `8080`: es el puerto por defecto del puente).
- **Autenticación:** cada petición necesita la cabecera `Authorization: Bearer <token>`, con el token de `whatsapp-bridge/store/mcp-token`. La clave cambia en cada arranque: quien la lea del archivo (p. ej. `whatsapp-mcp-proxy`) no nota nada, pero una clave pegada a mano deja de valer al reiniciar. Para una conexión permanente por URL usa el [modo remoto](docs/REMOTE.md).
- **Desde otra computadora o desde Claude web:** [modo remoto](docs/REMOTE.md) (`--remote`), con OAuth, usuario y contraseña, y acceso por sesión.
- Sin `--http` el MCP sigue funcionando por stdio como siempre.

**Webhook opcional de mensajes entrantes:** cada mensaje nuevo recibido (por defecto no los tuyos, ni el historial antiguo) se envía por `POST` como JSON:

```json
{"chat_jid":"…@s.whatsapp.net","chat_name":"Ana","sender":"…@s.whatsapp.net","sender_name":"Ana","timestamp":"2026-12-04T14:08:22.125Z","text":"hola","is_group":false,"message_id":"3EB0…","session":"default","is_from_me":false}
```

**Un webhook por sesión, configurado desde el MCP:** la URL es parte de la configuración de cada sesión y se guarda junto a ella (`webhook.json`, permisos `600`, en el directorio de la sesión del store). Sirve para cualquier número de sesiones sin tocar `.env.local`:

```text
sessions(action="set_webhook", name="empresa", webhook_url="https://…")   # fijar o cambiar
sessions(action="webhook", name="empresa")                                # ver (enmascarada)
sessions(action="clear_webhook", name="empresa")                          # quitar
sessions(action="list")                                                   # cada sesión con su webhook
sessions(action="create", name="tienda", webhook_url="https://…")         # al crear
session_pair(session="tienda", phone="519…", webhook_url="https://…")     # al emparejar
sessions(action="set_webhook_options", name="empresa", include_from_me=true,
         ignore_groups=true, allow_groups=["120363…@g.us"])               # opciones de entrega
```

Opciones por sesión (en el mismo `webhook.json`; por defecto todas apagadas, que es el comportamiento de siempre; también se pueden pasar en `set_webhook`, y cambiar la URL o quitarla no las toca):

- `include_from_me`: entrega también los mensajes que el dueño escribe desde su propio teléfono, con `"is_from_me": true` en el payload (los recibidos llevan `false`). Los que envía el propio MCP/bot nunca se entregan: el puente los marca al enviarlos (tabla `api_sent` de `messages.db`). Con un puente anterior a esa marca no se pueden distinguir y llegarían también los del bot.
- `ignore_groups`: no entrega mensajes de grupos…
- `allow_groups`: …salvo los de estos JIDs de grupo (`…@g.us`). La lista se reemplaza entera; `[]` la vacía.

Los canales, los estados y las listas de difusión nunca se entregan al webhook.

Las respuestas y los logs solo muestran la URL enmascarada (esquema, host y el id `wh_…` si lo hay; p. ej. `https://hooks.example.com/…/wh_ab12/…`), nunca la ruta completa ni la clave. El servicio aplica los cambios en el siguiente ciclo (≈2 s), sin reiniciar. Orden de prioridad por sesión: su `webhook.json` → `WEBHOOK_URL_<SESION>` en `.env.local` (**obsoleto**, solo compatibilidad; muévelo con `set_webhook`) → `WEBHOOK_URL` como respaldo global; si no hay ninguno, esa sesión no envía.

Solo un proceso envía a la vez (lock `webhook.lock` en el store) y el progreso de cada sesión se guarda en `webhook-state.json`, así que un reinicio o un cambio de URL no pierde ni duplica mensajes (los de más de 10 minutos se descartan). Un solo temporizador atiende todas las sesiones y las que no tienen mensajes nuevos no se abren. Si un endpoint falla (error de red, 5xx o 429) se reintenta solo ese endpoint; los demás siguen entregando sin esperar. Un 4xx descarta ese mensaje.

**Despertar un bot de Orca (local, sin webhook):** define `ORCA_NOTIFY_BOT=Tito` y cada `ORCA_NOTIFY_INTERVAL_SEC` segundos (60 por defecto) los mensajes entrantes nuevos se envían con `orca orchestration send --to bot:Tito --type handoff`, **un chat de Orca por cada chat de WhatsApp** (cada cliente o grupo tiene el suyo: se abre al primer mensaje, se guarda en `orca-notify-chats.json` y se reutiliza), así no se mezclan conversaciones distintas. Sin `ORCA_NOTIFY_CHAT_ID`, cada chat de WhatsApp tiene su propio chat en el bot (se abre con el primer mensaje y se reutiliza). Con `ORCA_NOTIFY_CHAT_ID` (de `orca bot chats`) todos los avisos van a ese único chat, como antes; Orca rechaza enviar desde el mismo chat destino, así que el MCP que corre dentro de ese chat no avisa: hace falta otro chat del bot (p. ej. su Home Chat) con el MCP abierto. Si un envío falla, el proceso suelta el lock y el siguiente MCP reenvía desde donde quedó el último aviso entregado (`orca-notify-state.json` en el store), sin perder mensajes de hasta 10 minutos. `ORCA_NOTIFY_CHATS` (JIDs o nombres separados por comas) limita los chats y `ORCA_NOTIFY_SESSIONS` (nombres de sesión separados por comas, p. ej. `empresa`) limita las cuentas; sin ella avisan todas. Cada mensaje del aviso indica su `session=<nombre>` para pasarla a las herramientas. Como Orca arranca el MCP sin variables de entorno, también se leen de `whatsapp-mcp-bun/.env.local` (ignorado por git). Solo un proceso MCP notifica (lock `orca-notify.lock` en el store); sin el servicio fijo (ver abajo) solo avisa mientras alguna sesión de Orca mantenga vivo el MCP.

### Servicio fijo de avisos (recomendado en servidores)

Los MCP que Orca arranca en cada chat (stdio) solo viven mientras el chat está abierto. Para que los avisos lleguen siempre y desde un solo emisor, corre el MCP como servicio:

```sh
scripts/install-service.sh          # servicio systemd de usuario "whatsapp-mcp" (sin sudo, idempotente)
```

El servicio ejecuta `bun whatsapp-mcp-bun/index.ts --service`: no abre stdio ni puertos (no choca con el puente en `8080` ni con el modo HTTP `3939`; añade `--http` al instalador si también lo quieres), mantiene el puente arrancado, se reinicia solo si cae (`Restart=always`) y es el único que avisa. El instalador añade `NOTIFY_ONLY_SERVICE=1` a `whatsapp-mcp-bun/.env.local` (sin tocar el resto): con esa variable los MCP de los chats, aunque lean el mismo `.env.local`, no envían nada. Sin ella se mantiene el comportamiento anterior (cualquier proceso MCP puede avisar, uno cada vez gracias a los locks).

Elige el modo de aviso según la instalación; el servicio puede usar uno o los dos a la vez, según las variables de `.env.local`:

| Modo | Cuándo | Variables |
| --- | --- | --- |
| Webhook | Hay un endpoint HTTP que recibe los mensajes (p. ej. instalaciones con Orca que exponen webhooks) | Por sesión con `sessions(action="set_webhook")`; `WEBHOOK_URL` como respaldo global |
| Aviso local a Orca | No hay webhook disponible; el bot de Orca corre en la misma máquina con el CLI `orca` | `ORCA_NOTIFY_BOT`, opcionales `ORCA_NOTIFY_CHAT_ID`, `ORCA_NOTIFY_SESSIONS`, `ORCA_NOTIFY_CHATS`, `ORCA_NOTIFY_INTERVAL_SEC` |

Ambos modos guardan su progreso en el store (`webhook-state.json`, `orca-notify-state.json`) y usan un lock (`webhook.lock`, `orca-notify.lock`), así que tras un reinicio continúan donde quedaron. Los webhooks por sesión se aplican sin reiniciar; tras cambiar `.env.local`, reinicia el servicio (`systemctl --user restart whatsapp-mcp`) y los chats que ya tenían el MCP abierto. Detalles, servicio de sistema y desinstalación: [docs/INSTALL.md](docs/INSTALL.md#servicio-fijo-systemd).

**Hooks nativos en tiempo real desde `whatsapp-bridge` (comando local + webhook HTTP + herramienta MCP `hook_action`):** el puente Go dispara eventos en tiempo real únicamente en mensajes entrantes en vivo (nunca durante `HistorySync`) en todas las sesiones activas, con debounce/agrupación por chat (`debounce_ms`), filtros anti-ruido por defecto (`ignore_from_me`, `ignore_status_broadcast`, `ignore_newsletters`, `ignore_groups` con lista VIP `allow_groups`, `allow_chats`, `deny_chats`, `only_mentions` y `keywords`), reintentos con firma HMAC-SHA256 para webhooks y comando local sin Orca Cloud usando [`examples/orca-notify-hook.ts`](examples/orca-notify-hook.ts) (requiere `WHATSAPP_BRIDGE_ALLOW_COMMAND_HOOKS=1`). Ver guía completa y ejemplos en [docs/HOOKS.md](docs/HOOKS.md).

**Integrarlo en un bot de Orca paso a paso:** [skills/orca-integration/SKILL.md](skills/orca-integration/SKILL.md) (un agente puede seguirlo solo si le dices "integra WhatsApp en este bot").

[Guía completa, opciones avanzadas y compilación manual](docs/INSTALL.md) · [Herramientas](docs/FUNCTIONS.md) · [Event Hooks en tiempo real](docs/HOOKS.md) · [Licencia](LICENSE)
