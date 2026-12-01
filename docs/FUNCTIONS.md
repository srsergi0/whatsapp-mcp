# Herramientas MCP

| Herramienta | Función |
| --- | --- |
| `session_status` | Estado de conexión y vinculación |
| `get_messages` | Historial local y búsqueda, en formato compacto o JSON |
| `inbox` | Chats recientes, pendientes de tu respuesta o pendientes de la suya |
| `receipts` | Eventos de entrega, lectura y reproducción |
| `report` | Actividad por día, hora, remitente o tipo de archivo |
| `chat_memory` | Leer, guardar o borrar una nota por conversación |
| `message_action`, `chat_action` | Envío, edición, multimedia y organización de chats |
| `poll`, `group`, `community`, `channel`, `account_action` | Acciones por área de WhatsApp |

En una herramienta agrupada, llama con `action: "help"` para listar sus
acciones. Añade `params: {"action":"vote_in_poll"}` para ver los parámetros
de esa acción en `poll`. El [catálogo](../whatsapp-mcp-bun/actions.json)
contiene el esquema completo.
