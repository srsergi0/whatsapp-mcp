# Instalación manual

La instalación usa Bun y un puente Go. El flujo documentado cubre macOS,
Linux y Windows x64.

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

Windows tiene su propia secuencia de [instalación desde PowerShell](#windows-x64).

## Vincular y arrancar el puente

Para vincular mediante QR, ejecuta `./scripts/start-bridge.sh` y escanea el
código desde **WhatsApp → Dispositivos vinculados → Vincular un dispositivo**.
Para generar un código por teléfono, usa el número en formato internacional.

```sh
PAIR_PHONE=519XXXXXXXX ./scripts/start-bridge.sh
```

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


## Windows x64

### Instalar los requisitos

Abre PowerShell. Instala [Git para Windows](https://git-scm.com/install/windows)
y [Go 1.26 o posterior](https://go.dev/dl/) si faltan, y vuelve a abrir
PowerShell para que encuentre los ejecutables.

```powershell
git --version
go version
```

Si Bun falta o es anterior a 1.4.4, instala la versión estable con
el [instalador oficial](https://bun.com/docs/installation).

```powershell
irm https://bun.com/install.ps1 | iex
& "$env:USERPROFILE\.bun\bin\bun.exe" --version
```

Para compilar SQLite, instala [MSYS2](https://www.msys2.org/) y abre
**MSYS2 UCRT64** desde el menú Inicio. Instala GCC en esa terminal.

```sh
pacman -S --needed mingw-w64-ucrt-x86_64-gcc
```

### Compilar y registrar

Vuelve a PowerShell y ejecuta estos comandos desde tu carpeta de proyectos.
Ajusta `C:\msys64` si instalaste MSYS2 en otra ruta.

```powershell
git clone https://github.com/srsergi0/whatsapp-mcp-whatsmeow.git
Set-Location whatsapp-mcp-whatsmeow
$repo = (Get-Location).Path

$bun = (Get-Command bun.exe -ErrorAction SilentlyContinue).Source
if (-not $bun) { $bun = Join-Path $env:USERPROFILE '.bun\bin\bun.exe' }
& $bun --version

$env:Path = "C:\msys64\ucrt64\bin;$env:Path"
$env:CC = 'gcc'
$env:CGO_ENABLED = '1'
gcc --version

Set-Location (Join-Path $repo 'whatsapp-bridge')
go build -mod=readonly -o whatsapp-bridge.exe .

Set-Location (Join-Path $repo 'whatsapp-mcp-bun')
& $bun install --frozen-lockfile
$entry = Join-Path $repo 'whatsapp-mcp-bun\index.ts'
codex mcp add whatsapp-whatsmeow -- "$bun" "$entry"
```

Si `bun --version` sigue mostrando una versión anterior a 1.4.4,
asigna a `$bun` la ruta del ejecutable que instalaste y vuelve a comprobarla.

### Vincular y verificar

Vuelve a la carpeta del puente y ejecútalo con esa carpeta como directorio
de trabajo. Si aún falta vincular la cuenta, escanea el QR desde
**WhatsApp → Dispositivos vinculados → Vincular un dispositivo**.

```powershell
Set-Location (Join-Path $repo 'whatsapp-bridge')
.\whatsapp-bridge.exe
```

Para vincular por número, configura `$env:PAIR_PHONE` con tu número
internacional antes de iniciar el ejecutable. Introduce en el teléfono el
código que aparece en la terminal. Conserva la terminal abierta y, desde un
chat nuevo en Codex, ejecuta `session_status` y comprueba que `connected`
y `logged_in` estén en `true`.

## Compartir un proceso Bun entre chats

Deja el puente Go en ejecución y arranca una instancia del servidor MCP en
modo HTTP desde la carpeta del repositorio.

```sh
bun whatsapp-mcp-bun/index.ts --http
```

El servidor escucha en `127.0.0.1:3939` y guarda su token en
`whatsapp-bridge/store/mcp-token`. Si cambias `WHATSAPP_MCP_PORT`, usa ese
mismo puerto en la URL de Codex.

En el archivo `config.toml` de Codex, registra el endpoint local. Si ya
tienes una entrada con ese nombre, reemplaza su configuración de stdio por
este bloque. Sustituye el marcador por el contenido del archivo del token.

```toml
[mcp_servers.whatsapp]
url = "http://127.0.0.1:3939/mcp"
http_headers = { Authorization = "Bearer <token-local>" }
```

Abre un chat nuevo y verifica `session_status`. Cada chat conserva su
propia sesión de protocolo y comparte el mismo proceso Bun y el mismo puente.

### Usar Claude Desktop y Codex a la vez

Con el servidor compartido en marcha, agrega esta entrada a `mcpServers`
en el archivo local `claude_desktop_config.json` de Claude Desktop.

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

En macOS y Linux, `./scripts/install.sh` compila el adaptador. En Windows,
desde `whatsapp-bridge`, ejecuta
`go build -mod=readonly -trimpath -ldflags="-s -w" -o whatsapp-mcp-proxy.exe ./cmd/mcp-proxy`
y apunta `command` a ese archivo. Usa `--port` si cambiaste el puerto
HTTP compartido. Reinicia Claude Desktop y verifica `session_status`.

El adaptador lee el token de su archivo y reenvía por HTTP local las
peticiones stdio de Claude Desktop. Codex y Claude Desktop mantienen sus
propias sesiones MCP sobre el mismo proceso Bun y el mismo puente Go.
