# Arquitectura

Codex lanza `whatsapp-mcp-bun/index.ts` con Bun y se comunica con el
servidor MCP por stdio. Para acciones en WhatsApp, el MCP llama al puente Go
en `127.0.0.1`. El puente autentica esas solicitudes con un token y utiliza
hypermeow, un fork de whatsmeow, para comunicarse con WhatsApp como dispositivo vinculado.

El puente guarda credenciales en `whatsapp-bridge/store/whatsapp.db`,
mensajes en `messages.db` y eventos en `events.jsonl`. El MCP consulta el
historial local en modo de solo lectura y guarda notas por chat en
`assistant.db`.

`whatsapp-mcp-bun/actions.json` contiene los parámetros de las acciones
agrupadas. `history.ts` implementa la lectura compacta, la bandeja, los
recibos, la memoria y los reportes locales.
