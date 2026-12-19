# Levantar el servidor con Docker

Un contenedor con el puente de WhatsApp, el servidor MCP remoto y un panel web. Creas tu usuario, enlazas tus WhatsApp desde el navegador y conectas tus aplicaciones por URL. Cómo funciona el acceso: [REMOTE.md](REMOTE.md).

Necesitas Docker con Compose y, para usarlo desde otras máquinas o desde Claude web, un dominio con HTTPS.

## 1. Arrancar

```sh
mkdir whatsapp-mcp && cd whatsapp-mcp
curl -fsSLO https://raw.githubusercontent.com/srsergi0/whatsapp-mcp/main/docker-compose.yml
docker compose up -d
```

Descarga la imagen `ghcr.io/srsergi0/whatsapp-mcp` (amd64 y arm64); no hace falta clonar el repositorio ni construir nada.

## 2. Crear tu usuario

Abre `http://127.0.0.1:3940` en esa máquina y crea el usuario y la contraseña del administrador. Si el servidor no tiene navegador, entra desde tu PC con `ssh -L 3940:127.0.0.1:3940 tu-servidor` y abre la misma dirección.

**Hazlo antes de publicar el dominio**: en un servidor vacío, el primero que abre la página se queda con el administrador. Esa página se cierra al crear el usuario, o una hora después de arrancar (`docker compose restart whatsapp` la reabre).

## 3. Enlazar WhatsApp

En el panel escribe un nombre (por ejemplo `personal`) y el número con código de país. Aparece un código: ingrésalo en el teléfono, en *WhatsApp → Dispositivos vinculados → Vincular un dispositivo → Vincular con el número de teléfono*. Repite con cada cuenta.

## 4. Publicar el dominio

Crea el archivo `.env` y pon tu dominio en `WHATSAPP_REMOTE_URL`. Desde entonces el panel se abre solo por ese dominio.

```sh
curl -fsSL https://raw.githubusercontent.com/srsergi0/whatsapp-mcp/main/.env.example -o .env
```

**Con Cloudflare (sin abrir puertos).** Crea un túnel en el panel de Cloudflare, agrega tu dominio como *public hostname* con el servicio `http://whatsapp:3940`, y copia el token en `TUNNEL_TOKEN`:

```sh
docker compose --profile tunnel up -d
```

**Con tu propio proxy.** Envía el dominio a `127.0.0.1:3940` conservando la cabecera `Host`, y pon `WHATSAPP_REMOTE_IP_HEADER=x-forwarded-for` en `.env` para que los límites se apliquen por visitante. Con Caddy basta:

```
wa.ejemplo.com {
    reverse_proxy 127.0.0.1:3940
}
```

```sh
docker compose up -d
```

## 5. Conectar

```sh
claude mcp add --transport http whatsapp https://tu-dominio/mcp
```

O agrega esa URL como conector personalizado en Claude web. Entras con tu usuario y contraseña y marcas qué sesiones recibe esa aplicación.

## Administrar

Todo está en el panel. También desde la terminal:

```sh
docker compose exec whatsapp wa admin <usuario>   # contraseña nueva, si la olvidaste
docker compose exec whatsapp wa status            # sesiones
docker compose exec whatsapp wa link <sesión> <teléfono>
docker compose exec whatsapp wa access            # quién tiene acceso
docker compose exec whatsapp wa revoke <id>       # quitar un acceso (--all para todos)
docker compose logs -f whatsapp
```

Actualizar: `docker compose pull && docker compose up -d`. Las sesiones se conservan. `latest` es la rama `main`; para fijar una versión, usa en `docker-compose.yml` una etiqueta `sha-…` de las [publicadas](https://github.com/srsergi0/whatsapp-mcp/pkgs/container/whatsapp-mcp).

Construir desde el código: clona el repositorio y ejecuta `docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build`.

## Importante

- **Nunca uses la misma sesión desde dos puentes a la vez**: WhatsApp puede cerrar una o las dos. No arranques una copia del volumen en otro servidor mientras este siga en marcha. Dos contenedores sobre el mismo volumen no pueden coincidir: el segundo puente se niega a arrancar.
- **El volumen `whatsapp-data` es tu cuenta de WhatsApp**: quien lo tenga puede leer y escribir como tú. `docker compose down -v` lo borra y obliga a enlazar de nuevo.
- Usa un solo contenedor, sin réplicas.

### Pasar una instalación existente a Docker

Detén primero la instalación anterior y comprueba que el puente terminó:

```sh
systemctl --user disable --now whatsapp-mcp whatsapp-mcp-remote
pkill -TERM -x whatsapp-bridge; sleep 3; pgrep -x whatsapp-bridge   # no debe mostrar nada
```

Copia sus datos al volumen y arranca:

```sh
docker compose pull
docker compose run --rm --no-deps -T --user root --cap-add CHOWN --cap-add FOWNER --cap-add DAC_OVERRIDE \
  -v /ruta/whatsapp-bridge/store:/old:ro --entrypoint sh whatsapp \
  -c 'cp -a /old/. /data/ && chown -R bun:bun /data'
docker compose up -d
```
