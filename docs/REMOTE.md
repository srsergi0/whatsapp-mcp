# Modo remoto

Permite usar las sesiones de WhatsApp de este servidor desde otra computadora, otro servidor o Claude web, sin volver a enlazar WhatsApp. No hay claves fijas: cada aplicación entra con OAuth, y el administrador elige con su contraseña qué sesiones recibe.

Para levantarlo con Docker, sigue [DOCKER.md](DOCKER.md). Esto es para una instalación directa.

## Configuración

En `whatsapp-mcp-bun/.env.local`:

```sh
WHATSAPP_REMOTE_URL=https://tu-dominio        # dirección pública, sin ruta
WHATSAPP_REMOTE_PORT=3940                     # opcional
WHATSAPP_REMOTE_IP_HEADER=cf-connecting-ip    # opcional: con otro proxy, x-forwarded-for
WHATSAPP_SESSION_ALIASES=personal=default     # opcional: otros nombres para sesiones existentes
```

```sh
cd whatsapp-mcp-bun && bun run start:remote   # equivale a: bun index.ts --remote
```

Escucha solo en `127.0.0.1`; un túnel HTTPS (p. ej. Cloudflare) debe enviar el dominio a ese puerto conservando la cabecera `Host`. Requiere un puente con la acción `send_login_code`. Sin `WHATSAPP_REMOTE_URL` funciona en local con `http://127.0.0.1:3940/mcp`.

## Conectar

```sh
claude mcp add --transport http whatsapp https://tu-dominio/mcp
```

En Claude web o escritorio: agrega un conector personalizado con la misma URL. Se abre la página de acceso: entra con el usuario administrador, marca las sesiones que recibe esa aplicación y autoriza. Después puedes cambiar la selección en el panel, sin volver a conectar.

## Panel

`https://tu-dominio` pide usuario y contraseña. Ahí se enlazan sesiones con un código de emparejamiento, se quitan, y se administran:

- **Aplicaciones con acceso:** *Editar* cambia qué sesiones usa cada una y vale de inmediato, aunque esté conectada; *Revocar* la desconecta.
- **Webhook de cada sesión:** crear, editar y borrar la dirección que recibe sus mensajes nuevos, y sus opciones (los que escribes tú, grupos). Es el mismo que maneja la herramienta `sessions` del MCP local. La dirección guardada se muestra recortada. Lo envía el servicio (`--service`), que el Docker ya incluye. Las reglas de `hook_action` ([HOOKS.md](HOOKS.md)) son aparte y no aparecen aquí.

El administrador se crea una sola vez, en `/setup`:

| Servidor | Quién puede crearlo |
| --- | --- |
| Vacío | El primero que abre la página, durante una hora desde el arranque |
| Con sesiones enlazadas | Quien reciba un código en el WhatsApp de una de ellas |
| Con historial pero sin sesiones enlazadas | Solo desde la terminal |

Desde la terminal, para crearlo o si olvidaste la contraseña: `bun admin.ts admin <usuario>`.

## Reglas

| | |
| --- | --- |
| Contraseña | 10 caracteres o más, guardada con argon2id; 10 intentos cada 15 minutos por IP y 300 en total |
| Panel | 12 horas por navegador; cambiar la contraseña cierra los demás |
| Código de `/setup` | 8 dígitos, un solo uso, 5 minutos, 5 intentos; 3 envíos cada 15 minutos por sesión |
| Token de acceso | 1 hora |
| Token de renovación | cambia en cada uso; vence tras 30 días sin usarse. Reutilizar uno antiguo anula el acceso |

- **La contraseña abre todas las sesiones**: quien la tenga puede dar acceso a cualquiera. Usa una larga y única.
- Cada aplicación ve solo las sesiones marcadas y queda atada al número: si la sesión se enlaza a otro número, deja de servir.
- Cambiar la contraseña no quita los accesos ya dados: revócalos en el panel.
- No están disponibles para las aplicaciones: enlazar, crear o borrar sesiones, webhooks, hooks ni actualizaciones.
- Los archivos del servidor no son accesibles. Para enviar uno, `file_upload` da un enlace de subida (o acepta base64) y un `media_path`; `download_media` devuelve un enlace que no pide contraseña. Vencen en 10 minutos.

## Leer los archivos que llegan

Puedes pedir «revisa los documentos que me mandó Ana»: `download_media` incluye el contenido en la respuesta, sin que la aplicación tenga que abrir el enlace.

| Archivo | Qué recibe la aplicación |
| --- | --- |
| Imágenes y stickers | La imagen, reducida a 1568 px como máximo |
| PDF | El texto por página; las páginas escaneadas, como imagen |
| Word, Excel, PowerPoint (también `.doc`, `.xls` y `.ppt`), LibreOffice, RTF | El texto |
| Videos | Hasta 6 imágenes repartidas por el video, con su minuto |
| Texto, CSV, JSON, XML… | El texto |
| Audios | Solo el enlace; las notas de voz (`.ogg`) se convierten a MP3. No se transcriben |
| Otros archivos | Solo el enlace |

- Cada respuesta lleva hasta 30 000 caracteres y 6 imágenes. Si queda más, indica con qué `page` seguir.
- Cada archivo se lee en un proceso aparte, sin las claves del servidor y con un máximo de 30 segundos.
- Cloudflare puede rechazar (403) descargas del enlace hechas con `urllib` de Python; con `curl` funcionan.

## Ver y revocar accesos desde la terminal

```sh
cd whatsapp-mcp-bun
bun remote-grants.ts                 # lista
bun remote-grants.ts revoke <id>     # revoca uno, con efecto inmediato
bun remote-grants.ts revoke --all
```
