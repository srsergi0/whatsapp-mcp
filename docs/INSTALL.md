# Guía de instalación

La instalación usa **Bun** (`>= 1.4.4`) y el **puente Go precompilado** publicado en [GitHub Releases](https://github.com/srsergi0/whatsapp-mcp/releases) para:
- Windows `amd64`
- macOS `arm64` (Apple Silicon) y `amd64` (Intel)
- Linux `amd64` y `arm64`

No necesitas instalar Go ni un compilador C, ni dejar terminales abiertas: cuando tu agente llama a cualquier herramienta, el servidor MCP arranca el puente local en segundo plano, elige un puerto libre automáticamente (guardado en `whatsapp-bridge/store/api-port`) y permite vincular WhatsApp directamente desde el chat con `session_pair`.

## Instalación rápida (1 comando)

### Windows x64 (PowerShell)

```powershell
irm https://raw.githubusercontent.com/srsergi0/whatsapp-mcp/main/scripts/install.ps1 | iex
```

Si ya clonaste el repositorio:

```powershell
.\scripts\install.ps1
```

### macOS y Linux

```sh
curl -fsSL https://raw.githubusercontent.com/srsergi0/whatsapp-mcp/main/scripts/install.sh | bash
```

Si ya clonaste el repositorio:

```sh
./scripts/install.sh
```

El instalador:
1. Clona o reutiliza el repositorio (preservando `whatsapp-bridge/store/`).
2. Instala o actualiza Bun (`>= 1.4.4`).
3. Descarga `whatsapp-bridge` y `whatsapp-mcp-proxy` precompilados y verifica su SHA-256.
4. Instala las dependencias de Bun (`bun install --frozen-lockfile`).
5. Registra automáticamente el MCP (`whatsapp-whatsmeow`) en los agentes detectados: **Codex**, **Claude Code**, **Antigravity**, **Cursor**, **Claude Desktop** y **OpenCode**.

### Opciones del instalador

- Cambiar el nombre del servidor MCP (por ejemplo para reemplazar una instalación llamada `whatsapp`):
  - Windows: `$env:WHATSAPP_MCP_NAME = "whatsapp"; .\scripts\install.ps1` (o `.\scripts\install.ps1 -Name whatsapp`)
  - macOS / Linux: `WHATSAPP_MCP_NAME=whatsapp ./scripts/install.sh` (o `./scripts/install.sh --name whatsapp`)
- Instalar en otra carpeta: `WHATSAPP_MCP_DIR=/ruta/destino`
- Omitir el registro automático en agentes: `-NoRegister` (Windows) / `--no-register` (macOS/Linux)
- Filtrar en qué agentes registrar: `WHATSAPP_MCP_AGENTS=codex,claude,antigravity`
- Desactivar el autoarranque del puente (si prefieres gestionarlo manualmente): `WHATSAPP_AUTO_START_BRIDGE=0`
- Desactivar la auto-actualización en segundo plano: `WHATSAPP_AUTO_UPDATE=0` (intervalo por defecto: `WHATSAPP_UPDATE_INTERVAL_HOURS=6`)

## Auto-actualización

El servidor MCP revisa automáticamente si hay un nuevo Release en GitHub (cada 6 horas en segundo plano, sin bloquear el arranque). Cuando detecta una versión más nueva:
1. Actualiza el repositorio local (solo si no tienes cambios sin commit) y las dependencias de Bun.
2. Descarga los nuevos binarios precompilados, verifica su SHA-256, detiene limpiamente el puente en ejecución, reemplaza los binarios conservando `whatsapp-bridge/store/` y vuelve a arrancar el puente.

También puedes comprobar o forzar una actualización en cualquier momento:
- Desde el chat del agente: llama a `session_update` (o `session_update(check_only=true)` / `session_update(force=true)`).
- Desde terminal: `cd whatsapp-mcp-bun && bun run update`.

## Vincular WhatsApp (código numérico recomendado)

Abre un chat nuevo en tu agente y llama a:
- `session_pair` con `phone: "519XXXXXXXX"` (**recomendado**) → genera un **código numérico de 8 dígitos** para ingresar en **WhatsApp → Dispositivos vinculados → Vincular un dispositivo → Vincular con el número de teléfono**. Evita problemas de renderizado de QR en terminales o chats.
- `session_pair` con `method: "qr"` *(opcional)* → muestra un código QR si lo prefieres.
- `session_status` → confirma `connected: true` y `logged_in: true`.

Si prefieres arrancar el puente manualmente en una terminal:
- Windows: `.\scripts\start-bridge.ps1 -PairPhone 519XXXXXXXX` (opcional: `-Port 8081`, o `-QR` para QR)
- macOS / Linux: `PAIR_PHONE=519XXXXXXXX ./scripts/start-bridge.sh` (opcional: `WHATSAPP_BRIDGE_PORT=8081`, o `PAIR_QR=1` para QR)

## Compilar desde el código fuente (opcional)

Si prefieres compilar tú mismo o usas una arquitectura sin binario publicado, necesitas **Go 1.26+** y un compilador C (para SQLite/CGO):

- **macOS / Linux:**
  ```sh
  ./scripts/install.sh --from-source
  ```
- **Windows (PowerShell):** instala [Go 1.26+](https://go.dev/dl/) y GCC (por ejemplo `scoop install gcc` o MSYS2 UCRT64 `pacman -S --needed mingw-w64-ucrt-x86_64-gcc`) y ejecuta:
  ```powershell
  .\scripts\install.ps1 -FromSource
  ```

## Servicio fijo (systemd)

Para recibir avisos de mensajes entrantes aunque no haya ningún chat abierto, y desde un único emisor, instala el MCP como servicio en Linux:

```sh
scripts/install-service.sh               # servicio de usuario (recomendado, sin sudo)
scripts/install-service.sh --http        # además sirve MCP por HTTP en 127.0.0.1:3939
scripts/install-service.sh --system      # servicio de sistema en /etc/systemd/system (usa sudo; ejecútalo como el usuario dueño del repo)
scripts/install-service.sh --uninstall   # quita la unidad (no toca el store ni .env.local)
```

El script es idempotente: genera la unidad a partir de [`scripts/whatsapp-mcp.service.in`](../scripts/whatsapp-mcp.service.in), hace `daemon-reload`, la habilita y la reinicia solo si cambió o no estaba activa. La unidad ejecuta `bun whatsapp-mcp-bun/index.ts --service` con `Restart=always` y `KillMode=process` (reiniciar el servicio no mata el puente Go ni corta las sesiones de WhatsApp).

Qué hace `--service`:

- No abre stdio ni ningún puerto propio (el puente sigue en `8080`; `3939` solo si añades `--http`).
- Comprueba cada minuto que el puente está vivo y lo arranca si no lo está.
- Envía los avisos configurados: el webhook de cada sesión (o `WEBHOOK_URL` de `whatsapp-mcp-bun/.env.local` como respaldo global), `ORCA_NOTIFY_BOT` (aviso local a Orca) o ambos.
- Webhook por sesión: se configura desde el MCP (`sessions(action="set_webhook", name="empresa", webhook_url="https://…")`; `webhook` para verlo enmascarado, `clear_webhook` para quitarlo) y se guarda en `webhook.json` (permisos `600`) dentro del directorio de la sesión. El servicio relee esa configuración en cada ciclo (≈2 s, con caché por fecha de modificación), así que no hace falta reiniciar. Las sesiones sin webhook propio usan `WEBHOOK_URL`; `WEBHOOK_URL_<SESION>` sigue funcionando pero está obsoleto. Opciones por sesión con `sessions(action="set_webhook_options", …)`: `include_from_me` (también los mensajes que el dueño envía desde su teléfono, con `is_from_me: true`; nunca los que envía el MCP), `ignore_groups` y `allow_groups` (ver README). Cada URL reintenta por su cuenta: si una cae, las otras siguen entregando. El log muestra las rutas enmascaradas cuando cambian (`Webhook routes: default->https://host/…/wh_…/…, …`), nunca la URL completa.

Para que solo avise el servicio, `.env.local` debe tener `NOTIFY_ONLY_SERVICE=1` (el instalador la añade si falta; `--no-env` lo evita). Los MCP de cada chat leen ese mismo archivo y, con esa variable, no envían ni al webhook ni a Orca. Sin ella se conserva el comportamiento anterior: cualquier proceso MCP puede avisar, uno cada vez gracias a los locks del store.

Garantías al reiniciar: el emisor del webhook guarda el último `rowid` entregado por sesión y los IDs recientes en `whatsapp-bridge/store/webhook-state.json` (lock `webhook.lock`); el aviso a Orca hace lo mismo en `orca-notify-state.json` (lock `orca-notify.lock`). Un reinicio continúa donde quedó, sin duplicar (también al fijar, cambiar o quitar el webhook de una sesión: los mensajes pendientes de esa sesión van a su URL vigente); los mensajes con más de 10 minutos de antigüedad no se reenvían.

Comandos útiles (servicio de usuario):

```sh
systemctl --user status whatsapp-mcp
journalctl --user -u whatsapp-mcp -f
systemctl --user restart whatsapp-mcp     # tras cambiar .env.local
```

Si el servicio de usuario se para al cerrar sesión, activa `linger` una vez: `sudo loginctl enable-linger $USER`. Tras activar `NOTIFY_ONLY_SERVICE=1`, reinicia (o reconecta con `/mcp`) los chats que ya tenían el MCP abierto: un proceso antiguo sigue con la configuración con la que arrancó.

## Compartir un proceso Bun entre chats

Deja el puente Go en ejecución y arranca una instancia del servidor MCP en modo HTTP desde la carpeta del repositorio:

```sh
bun whatsapp-mcp-bun/index.ts --http
```

El servidor escucha en `127.0.0.1:3939` y guarda su clave en `whatsapp-bridge/store/mcp-token`. La clave es nueva en cada arranque. Si cambias `WHATSAPP_MCP_PORT`, usa ese mismo puerto en la URL de Codex.

En el archivo `config.toml` de Codex, registra el endpoint local sustituyendo el marcador por el contenido del archivo del token (hay que actualizarlo si reinicias el servidor; `whatsapp-mcp-proxy`, más abajo, lo lee solo, y el [modo remoto](REMOTE.md) no usa claves copiadas):

```toml
[mcp_servers.whatsapp]
url = "http://127.0.0.1:3939/mcp"
http_headers = { Authorization = "Bearer <token-local>" }
```

### Usar Claude Desktop y Codex a la vez

Con el servidor HTTP compartido en marcha, agrega esta entrada a `mcpServers` en `claude_desktop_config.json` (el instalador ya incluye `whatsapp-mcp-proxy` / `whatsapp-mcp-proxy.exe` precompilado):

```json
{
  "mcpServers": {
    "whatsapp": {
      "command": "/ruta/al/repo/whatsapp-bridge/whatsapp-mcp-proxy",
      "args": [
        "--token-file",
        "/ruta/al/repo/whatsapp-bridge/store/mcp-token"
      ]
    }
  }
}
```

Usa `--port` si cambiaste el puerto HTTP compartido. Reinicia Claude Desktop y verifica `session_status`.
