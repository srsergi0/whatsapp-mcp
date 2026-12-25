# Herramientas MCP

| Herramienta | Función |
| --- | --- |
| `session_status` | Estado de conexión y vinculación |
| `sessions` | Cuentas simultáneas (`list`, `create`, `set_default`, `remove`) y webhook de cada sesión (`webhook`, `set_webhook`, `clear_webhook`, `set_webhook_options` con `include_from_me` / `ignore_groups` / `allow_groups`; `webhook_url` también en `create`). La URL solo se muestra enmascarada |
| `session_pair` | Vincular una cuenta; `webhook_url` opcional para fijar su webhook |
| `get_messages` | Historial local y búsqueda, en formato compacto o JSON |
| `inbox` | Chats recientes, pendientes de tu respuesta o pendientes de la suya |
| `search_groups` | Buscar o listar grupos priorizando actividad reciente, con límite y formato compacto |
| `search_contacts` | Buscar o listar contactos priorizando actividad reciente, con límite y formato compacto |
| `receipts` | Eventos de entrega, lectura y reproducción |
| `report` | Actividad por día, hora, remitente o tipo de archivo |
| `chat_memory` | Leer, guardar o borrar una nota por conversación |
| `message_action`, `chat_action` | Envío, edición, multimedia y organización de chats |
| `poll`, `group`, `community`, `channel`, `account_action` | Acciones por área de WhatsApp |
| `hook_action` | Gestionar hooks nativos en tiempo real (`list`, `get`, `create`, `update`, `delete`, `enable`, `disable`, `test`, `deliveries`, `help`) — ver [HOOKS.md](HOOKS.md) |

En una herramienta agrupada, llama con `action: "help"` para listar sus
acciones. Añade `params: {"action":"vote_in_poll"}` para ver los parámetros
de esa acción en `poll`. El [catálogo](../whatsapp-mcp-bun/actions.json)
contiene el esquema completo.

## Buscar mensajes

Usa `get_messages` con `chat_jid` (nombre, teléfono o JID), `sender`
(nombre, teléfono, JID o `me`), `query`, `after`, `before`,
`media_type` o `filename`. Puedes combinar filtros.

```json
{"chat_jid":"Equipo","sender":"Ana","query":"catálogo","after":"2026-12-01"}
```

Las fechas sin hora se interpretan en la zona del servidor.
`before` incluye el día completo cuando recibe una fecha. Si hay varios
chats con el mismo nombre, usa el JID que corresponda.

## Reutilizar IDs y leer solo lo nuevo

- Reutiliza los `#ID` impresos en el historial al citar, reaccionar,
  editar, descargar o consultar un mensaje. Si el sufijo coincide con
  varios mensajes, añade el chat o usa más caracteres del ID.
- Después de leer un chat, llama con `unseen_only: true` para obtener
  solo los mensajes nuevos desde la última lectura de ese cliente.
- Para empezar en un mensaje concreto, usa `after_message_id` con el
  chat y un ID corto o completo.
- `get_messages` e `inbox` devuelven texto compacto por defecto. Usa
  `format: "json"` para datos estructurados. `get_messages` acepta
  `max_chars: 0` para leer el texto completo en formato compacto.

## Respuestas breves y detalle

- Para citar un mensaje del historial, llama a `message_action` con
  `action: "reply_with_quote"` y `params: {"quoted_message_id":"#ID","message":"Mi respuesta"}`.
  Si el ID coincide en varios chats, añade `chat_jid`. La cita se arma
  con el texto y el remitente guardados.
- Para descargar uno o varios archivos de un chat (por ejemplo, el último PDF
  o las últimas fotos + un PDF) en 1–2 pasos, llama a `message_action` con
  `action: "download_media"`, pasando `chat_jid` (nombre, `#g...`, teléfono o JID)
  y cualquiera de estas formas:
  - **Directo sin IDs:** omite `message_id` y usa filtros como `filename` (`".pdf"`),
    `media_type` (`"image"`, `"image,pdf"`, `"media"`), `after`/`before` (fechas ISO)
    y `limit` (hasta 20).
  - **Por lote con IDs:** inspecciona primero con `get_messages(chat_jid="...", media_type="media")`
    y pasa `message_ids: ["#ID1", "#ID2", ...]` en una sola llamada.
  - `save_to` acepta `"downloads"`, `"descargas"`, `"desktop"`, `"documents"` o cualquier
    carpeta/ruta local, evitando sobrescrituras cuando varios adjuntos comparten nombre.
  - Por conexión remota no hay rutas: la respuesta trae el contenido del archivo y
    `page` continúa un documento largo ([REMOTE.md](REMOTE.md#leer-los-archivos-que-llegan)).
  - Si la persona tiene dos chats (teléfono y LID), se busca en ambos.
- `group` devuelve los datos principales. En `get_group_info`, usa
  `params.view` con `admins`, `members` o `settings` según lo que necesites.
  En `get_joined_groups` (y en `search_groups`), los resultados se ordenan
  por actividad reciente, se limitan por defecto a 10 y devuelven solo nombre
  e ID compacto (`#g...`, reutilizable en todas las herramientas).
- `search_contacts` busca por nombre o teléfono priorizando contactos con
  actividad reciente, con límite por defecto de 10 y salida compacta
  (teléfono o `#c...`, reutilizable en todas las herramientas).
- `poll` devuelve totales y cuenta el último voto registrado por persona.
  En `get_poll_results`, usa `params.view: "voters"` para ver los votos
  individuales. Los resultados cubren los votos que registró el puente.
- `receipts` devuelve el estado más avanzado registrado por persona y
  mensaje. Usa `detail: true` para consultar los eventos originales.
- Las acciones agrupadas aceptan `detail: true` para recuperar el resultado
  ampliado. `get_recent_events` acepta `params.type` y `params.chat_jid`.
- Para encontrar una acción por intención, usa `action: "help"` y
  `params: {"query":"silenciar chat"}`. La respuesta indica qué herramienta
  llamar y los parámetros obligatorios.

## Llamadas de voz

Con `account_action` se controla una llamada de persona a persona:

- `place_call(recipient)` llama y devuelve `call_id`.
- `list_calls` muestra las llamadas vivas, también las que están entrando, con su
  `state`: `calling`, `ringing` (nadie ha contestado aún), `connecting` o `active` (ya hay audio).
- `answer_call(call_id)`, `hangup_call(call_id)` y `reject_call(caller_jid, call_id)`.
- `play_call_audio(call_id, audio_path)` dice un archivo de audio en la llamada (hasta
  10 minutos, necesita `ffmpeg`).

Al terminar queda el evento `call_end` en `get_recent_events`.

Para que converse una IA de voz (Gemini Live o la tuya), ver [VOICE.md](VOICE.md).

### Audio en vivo

Un programa en la misma máquina que el puente puede hablar y escuchar en tiempo real por WebSocket:

```
ws://127.0.0.1:<puerto>/api/call-audio?session=default&call_id=<call_id>
Authorization: Bearer <token>
```

El puerto está en `store/api-port` y el token en `store/api-token`.

- **Formato:** PCM de 16 bits con signo, little-endian, 16 kHz, mono, sin cabecera.
- **Recibes** mensajes binarios con la voz de la otra persona. Mientras calla pueden no
  llegar mensajes: mide las pausas con el reloj, no contando muestras.
- **Envías** mensajes binarios con lo que quieres decir. Se reproducen en orden, con
  hasta 10 minutos en cola y 1 MB por mensaje.
- El mensaje de texto `clear` descarta lo que aún no ha sonado, para callar al bot cuando lo interrumpen.
- El WebSocket se cierra cuando termina la llamada. Solo admite una conexión por llamada.

```ts
const ws = new WebSocket(url, { headers: { Authorization: `Bearer ${token}` } }); // Bun
ws.binaryType = 'arraybuffer';
ws.onmessage = e => transcribir(new Int16Array(e.data)); // lo que dice la otra persona
ws.onopen = () => ws.send(pcm);                          // lo que dice el bot
```

Este canal no está disponible por la conexión remota (OAuth).
