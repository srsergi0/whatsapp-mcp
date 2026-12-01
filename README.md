# WhatsApp MCP

Lee y gestiona mensajes, grupos, comunidades y canales de WhatsApp desde **Codex, Claude Code, Antigravity, Cursor, Claude Desktop u OpenCode** usando Bun y whatsmeow.
Consulta las [herramientas disponibles](docs/FUNCTIONS.md).

- **Sin Go ni compilador C:** binarios precompilados con verificación SHA-256 en [GitHub Releases](https://github.com/srsergi0/whatsapp-mcp-whatsmeow/releases) (Windows x64, macOS arm64/amd64, Linux amd64/arm64).
- **Sin terminales abiertas ni conflictos de puerto:** el MCP arranca el puente local automáticamente en segundo plano y elige un puerto libre si `8080` está ocupado.
- **Vinculación desde el chat:** llama a `session_pair` para ver el QR o generar un código numérico sin salir del agente.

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
2. **Vincula y verifica:** abre un chat nuevo (si el cliente no recarga MCPs en caliente) y ejecuta `session_pair` (con `phone` si el usuario dio su número internacional, o sin argumentos para mostrar el QR directamente en el chat). Una vez vinculado en el teléfono, confirma que `session_status` devuelva `connected: true` y `logged_in: true`.

[Guía completa, opciones avanzadas y compilación manual](docs/INSTALL.md) · [Herramientas](docs/FUNCTIONS.md) · [Licencia](LICENSE)
