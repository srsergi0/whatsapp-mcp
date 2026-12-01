# Instalación manual

## Descargar e instalar

```sh
git clone https://github.com/srsergi0/whatsapp-mcp-whatsmeow.git
cd whatsapp-mcp-whatsmeow
```

En macOS o Linux, instala Go 1.26 o posterior y un compilador C para construir
el puente SQLite. El instalador comprueba la versión de Bun e instala una
versión compatible para tu usuario si hace falta.

```sh
./scripts/install.sh
```

En Windows, instala Bun desde PowerShell con
`irm https://bun.com/install.ps1 | iex`, Go 1.26+ y un compilador C compatible
con CGO. Desde `whatsapp-bridge`, ejecuta
`go build -mod=readonly -o whatsapp-bridge.exe .` con CGO habilitado.
Desde `whatsapp-mcp-bun`, ejecuta `bun install --frozen-lockfile`.

## Vincular y arrancar el puente

Para vincular mediante QR, ejecuta `./scripts/start-bridge.sh` y escanea el
código desde **WhatsApp → Dispositivos vinculados → Vincular un dispositivo**.
Para generar un código por teléfono, usa el número en formato internacional.

```sh
PAIR_PHONE=519XXXXXXXX ./scripts/start-bridge.sh
```

En Windows, inicia `./whatsapp-bridge.exe` desde `whatsapp-bridge`. Para usar
un código, configura `$env:PAIR_PHONE` antes de iniciar el ejecutable.

Deja el puente en ejecución. Su API escucha en `127.0.0.1:8080` y usa un token
que genera en `whatsapp-bridge/store/api-token`. Usa el mismo
`WHATSAPP_BRIDGE_PORT` en ambos procesos si cambias el puerto. El directorio
`store/` contiene credenciales y mensajes.

## Registrar el MCP

```sh
codex mcp add whatsapp-whatsmeow -- /ruta/absoluta/a/bun /ruta/al/repo/whatsapp-mcp-bun/index.ts
```

Abre un chat nuevo si Codex todavía muestra el registro anterior. Comprueba
`session_status` y confirma que `connected` y `logged_in` estén en `true`
después de vincular el teléfono. Si el estado indica que el puente está caído,
comprueba que siga en ejecución y que ambos procesos usen el mismo puerto.
