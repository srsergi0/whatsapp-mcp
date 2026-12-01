# WhatsApp MCP

Lee y gestiona WhatsApp desde Codex con Bun y whatsmeow.
Consulta las [herramientas disponibles](docs/FUNCTIONS.md).

## Instala este MCP

Pega esto en Codex u otro agente con terminal:

> Instala y configura el MCP de WhatsApp de este repositorio:
> https://github.com/srsergi0/whatsapp-mcp-whatsmeow

1. **Descarga.** Clona la rama `main` en la carpeta de proyectos. Si ya existe esa copia, reutilízala y conserva `whatsapp-bridge/store/`.
2. **Instala.** En macOS o Linux ejecuta `./scripts/install.sh`. Instala Bun automáticamente si falta o es anterior a 1.4.4. El puente se compila con Go 1.26+ y un compilador C. Si faltan, prepáralos con el gestor del sistema. En Windows, sigue los pasos de la [guía de Windows](docs/INSTALL.md#windows-x64).
3. **Registra.** En Codex usa `codex mcp add whatsapp-whatsmeow -- <ruta-absoluta-a-bun> <ruta-absoluta-a-whatsapp-mcp-bun/index.ts>`. Usa el nombre de una instalación anterior solo si el usuario pidió reemplazarla.
4. **Arranca el puente.** En macOS o Linux usa `./scripts/start-bridge.sh` y deja el proceso en ejecución. Si la sesión aún no está vinculada, muestra el QR para que el usuario lo escanee. Si pidió código y dio su número internacional, inicia el puente con `PAIR_PHONE`.
5. **Verifica.** Si hace falta, abre un chat nuevo para cargar el MCP. Después del escaneo o del código, confirma que `session_status` devuelva `connected: true` y `logged_in: true`. Si falta la acción en el teléfono, informa que la vinculación está pendiente.

[Windows (PowerShell)](docs/INSTALL.md#windows-x64) · [Instalación manual y configuración del puerto](docs/INSTALL.md) · [Licencia](LICENSE)
