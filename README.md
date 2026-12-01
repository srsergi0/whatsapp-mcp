# WhatsApp MCP

Lee y gestiona mensajes, grupos, comunidades y canales de WhatsApp desde **Codex, Claude Code, Antigravity, Cursor, Claude Desktop u OpenCode** usando Bun y whatsmeow.
Consulta las [herramientas disponibles](docs/FUNCTIONS.md).

- **Sin Go ni compilador C:** binarios precompilados con verificación SHA-256 en [GitHub Releases](https://github.com/srsergi0/whatsapp-mcp-whatsmeow/releases) (Windows x64, macOS arm64/amd64, Linux amd64/arm64).
- **Sin terminales abiertas ni conflictos de puerto:** el MCP arranca el puente local automáticamente en segundo plano y elige un puerto libre si `8080` está ocupado.
- **Auto-actualización integrada:** comprueba nuevos Releases en segundo plano (cada 6h) y actualiza código + binarios precompilados verificados con SHA-256 sin perder tu sesión (`whatsapp-bridge/store/`). También puedes actualizar al instante con la herramienta `session_update`.
- **Vinculación por código de 8 dígitos desde el chat:** usa `session_pair(phone="...")` para vincular con tu número (preferido sobre QR para evitar problemas de visualización en terminal/chat; `method="qr"` queda como alternativa opcional).

## Instala con un agente de IA

Solo dile a tu agente:

> Instala este MCP: https://github.com/srsergi0/whatsapp-mcp-whatsmeow

Instrucciones para el agente (2 pasos):

1. **Ejecuta el instalador** (descarga el repo si falta preservando `whatsapp-bridge/store/`, baja el binario precompilado, instala/actualiza Bun a `>=1.4.4`, instala dependencias y registra automáticamente el MCP en los agentes detectados):
   - **Windows (PowerShell):**
     ```powershell
     irm https://raw.githubusercontent.com/srsergi0/whatsapp-mcp-whatsmeow/main/scripts/install.ps1 | iex
     ```
   - **macOS / Linux:**
     ```sh
     curl -fsSL https://raw.githubusercontent.com/srsergi0/whatsapp-mcp-whatsmeow/main/scripts/install.sh | bash
     ```
   *(Si el usuario pidió reemplazar una instalación anterior llamada `whatsapp`, define `WHATSAPP_MCP_NAME=whatsapp` antes de ejecutar el comando.)*
2. **Vincula por pairing code y verifica:** abre un chat nuevo (si el cliente no recarga MCPs en caliente), pide al usuario su número de WhatsApp en formato internacional (ej. `519XXXXXXXX`) y llama a `session_pair(phone="519XXXXXXXX")` para generar un **código numérico de 8 dígitos** que el usuario ingresa en **WhatsApp → Dispositivos vinculados → Vincular un dispositivo → Vincular con el número de teléfono**. *(Prioriza siempre el código numérico; usa `session_pair(method="qr")` solo si el usuario pide QR explícitamente.)* Después confirma que `session_status` devuelva `connected: true` y `logged_in: true`.

[Guía completa, opciones avanzadas y compilación manual](docs/INSTALL.md) · [Herramientas](docs/FUNCTIONS.md) · [Licencia](LICENSE)
