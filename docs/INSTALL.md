# Guía de instalación

La instalación usa **Bun** (`>= 1.4.4`) y el **puente Go precompilado** publicado en [GitHub Releases](https://github.com/srsergi0/whatsapp-mcp-whatsmeow/releases) para:
- Windows `amd64`
- macOS `arm64` (Apple Silicon) y `amd64` (Intel)
- Linux `amd64` y `arm64`

No necesitas instalar Go ni un compilador C salvo que quieras compilar desde el código fuente.

## Instalación rápida (precompilado)

### Windows x64 (PowerShell)

Instalación en un solo comando (descarga el repositorio en `%USERPROFILE%\whatsapp-mcp-whatsmeow`, instala/actualiza Bun, baja `whatsapp-bridge.exe` y `whatsapp-mcp-proxy.exe` verificados con SHA-256 e instala dependencias):

```powershell
irm https://raw.githubusercontent.com/srsergi0/whatsapp-mcp-whatsmeow/main/scripts/install.ps1 | iex
```

Si ya clonaste el repositorio, ejecuta dentro de la carpeta:

```powershell
.\scripts\install.ps1
```

Luego arranca el puente (escanea el QR en **WhatsApp → Dispositivos vinculados → Vincular un dispositivo**):

```powershell
.\scripts\start-bridge.ps1
```

Opciones útiles en Windows:
- Vincular por código numérico: `.\scripts\start-bridge.ps1 -PairPhone 519XXXXXXXX`
- Usar otro puerto (si `8080` está ocupado): `.\scripts\start-bridge.ps1 -Port 8081`
- Instalar en otra carpeta: `$env:WHATSAPP_MCP_DIR = "D:\Project\whatsapp-mcp-whatsmeow"; irm https://raw.githubusercontent.com/srsergi0/whatsapp-mcp-whatsmeow/main/scripts/install.ps1 | iex`

### macOS y Linux

Instalación en un solo comando:

```sh
curl -fsSL https://raw.githubusercontent.com/srsergi0/whatsapp-mcp-whatsmeow/main/scripts/install.sh | bash
```

Si ya clonaste el repositorio:

```sh
./scripts/install.sh
```

Luego arranca el puente:

```sh
./scripts/start-bridge.sh
```

Para generar un código por teléfono en lugar de QR:

```sh
PAIR_PHONE=519XXXXXXXX ./scripts/start-bridge.sh
```

Deja el puente en ejecución. Su API local escucha en `127.0.0.1:8080` y genera un token en `whatsapp-bridge/store/api-token`. Si cambias el puerto con `WHATSAPP_BRIDGE_PORT`, usa ese mismo puerto tanto en el puente como en el agente MCP. El directorio `whatsapp-bridge/store/` guarda credenciales y mensajes.

## Registrar el MCP

### Codex

```sh
codex mcp add whatsapp-whatsmeow -- /ruta/absoluta/a/bun /ruta/al/repo/whatsapp-mcp-bun/index.ts
```

Si cambiaste el puerto del puente (por ejemplo `8081`):

```sh
codex mcp add whatsapp-whatsmeow --env WHATSAPP_BRIDGE_PORT=8081 -- /ruta/absoluta/a/bun /ruta/al/repo/whatsapp-mcp-bun/index.ts
```

Abre un chat nuevo si el agente todavía muestra el registro anterior. Ejecuta `session_status` y confirma que `connected` y `logged_in` estén en `true` después de vincular el teléfono.

Para otros agentes (Claude Code, Claude Desktop, Cursor, VS Code), revisa las plantillas en `examples/`.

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

## Compartir un proceso Bun entre chats

Deja el puente Go en ejecución y arranca una instancia del servidor MCP en modo HTTP desde la carpeta del repositorio:

```sh
bun whatsapp-mcp-bun/index.ts --http
```

El servidor escucha en `127.0.0.1:3939` y guarda su token en `whatsapp-bridge/store/mcp-token`. Si cambias `WHATSAPP_MCP_PORT`, usa ese mismo puerto en la URL de Codex.

En el archivo `config.toml` de Codex, registra el endpoint local sustituyendo el marcador por el contenido del archivo del token:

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
