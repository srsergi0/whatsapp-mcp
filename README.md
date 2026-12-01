# WhatsApp MCP

Lee y gestiona WhatsApp desde Codex, Claude Code, Antigravity u otro agente MCP con Bun y whatsmeow.
Consulta las [herramientas disponibles](docs/FUNCTIONS.md).

## Instalación rápida (sin Go ni compilador C)

El puente Go viene **precompilado** en [GitHub Releases](https://github.com/srsergi0/whatsapp-mcp-whatsmeow/releases) para Windows x64, macOS (Apple Silicon e Intel) y Linux (x64 y ARM64). El instalador descarga el binario verificado con SHA-256 e instala Bun automáticamente si falta.

**Windows (PowerShell):**
```powershell
irm https://raw.githubusercontent.com/srsergi0/whatsapp-mcp-whatsmeow/main/scripts/install.ps1 | iex
```

**macOS / Linux:**
```sh
curl -fsSL https://raw.githubusercontent.com/srsergi0/whatsapp-mcp-whatsmeow/main/scripts/install.sh | bash
```

Luego arranca el puente y vincula tu teléfono con el QR:
- **Windows:** `~\whatsapp-mcp-whatsmeow\scripts\start-bridge.ps1` (o con código numérico: `-PairPhone 519XXXXXXXX`)
- **macOS / Linux:** `~/whatsapp-mcp-whatsmeow/scripts/start-bridge.sh` (o `PAIR_PHONE=519XXXXXXXX ...`)

## Instala con un agente de IA

Pega esto en Codex u otro agente con terminal:

> Instala y configura el MCP de WhatsApp de este repositorio:
> https://github.com/srsergi0/whatsapp-mcp-whatsmeow

1. **Descarga e instala.** Clona la rama `main` en la carpeta de proyectos (si ya existe, reutilízala y conserva `whatsapp-bridge/store/`). Ejecuta `./scripts/install.sh` en macOS/Linux o `.\scripts\install.ps1` en Windows. Descarga los binarios precompilados desde GitHub Releases (con fallback a compilación local solo si se pasa `--from-source` / `-FromSource` o la plataforma no tiene binario) e instala/actualiza Bun a `>=1.4.4`.
2. **Registra.** En Codex usa `codex mcp add whatsapp-whatsmeow -- <ruta-absoluta-a-bun> <ruta-absoluta-a-whatsapp-mcp-bun/index.ts>`. Usa el nombre de una instalación anterior solo si el usuario pidió reemplazarla. Si el puerto `8080` está ocupado, pasa `WHATSAPP_BRIDGE_PORT=8081` al puente y al MCP.
3. **Arranca el puente.** En macOS/Linux usa `./scripts/start-bridge.sh` y en Windows `.\scripts\start-bridge.ps1` (dejando el proceso en ejecución). Si la sesión aún no está vinculada, muestra el QR para que el usuario lo escanee. Si pidió código y dio su número internacional, inicia el puente con `PAIR_PHONE` (`-PairPhone` en PowerShell).
4. **Verifica.** Si hace falta, abre un chat nuevo para cargar el MCP. Después del escaneo o del código, confirma que `session_status` devuelva `connected: true` y `logged_in: true`. Si falta la acción en el teléfono, informa que la vinculación está pendiente.

[Guía completa, Windows y compilación manual](docs/INSTALL.md) · [Herramientas](docs/FUNCTIONS.md) · [Licencia](LICENSE)
