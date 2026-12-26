# Conectar una IA de voz a las llamadas

La IA conversa por ti en una llamada de WhatsApp. El audio va del puente a la IA directamente: tu agente
solo da la orden y después lee la transcripción.

## 1. Configurar

Crea `voice.json` en la carpeta de la sesión: `store/voice.json` para `default`,
`store/sessions/<nombre>/voice.json` para las demás (en Docker, `/data` en lugar de `store`). Protégelo como
una contraseña. Se lee en cada llamada, sin reiniciar, y el MCP nunca lo muestra.

### Gemini Live

```json
{
  "provider": "gemini",
  "api_key": "TU_CLAVE",
  "voice": "Kore",
  "instructions": "Te llamas Claudia y llamas de la Clínica Norte. Habla en español."
}
```

Solo `provider` y la clave son obligatorios. La clave también puede ir en la variable `GEMINI_API_KEY` del
puente. `model` cambia el modelo (por defecto `gemini-live-1`).

### Personalizada

```json
{
  "provider": "custom",
  "url": "ws://127.0.0.1:9000/voz",
  "headers": { "Authorization": "Bearer TU_TOKEN" },
  "instructions": "…"
}
```

El puente se conecta a tu WebSocket en cada llamada:

| Sentido | Mensaje | Significado |
| --- | --- | --- |
| Recibes | texto `{"type":"start","call_id","peer","direction","instructions","can_ask"}` | La llamada empezó (`outgoing` o `incoming`) |
| Recibes | texto `{"type":"answer","id","text"}` | Respuesta a una pregunta tuya |
| Recibes | texto `{"type":"message","text"}` | Algo que el agente te cuenta sin que preguntes |
| Recibes | binario | Voz de la persona, también sus silencios |
| Envías | binario | Voz de la IA |
| Envías | texto `{"type":"question","id","text"}` | Pregunta para el agente, solo si `can_ask` es `true` |
| Envías | texto `clear` | Descarta lo que aún no ha sonado (la persona interrumpió) |
| Envías | texto `hangup`, o cierras con el código 1000 | Cuelga cuando termine de sonar lo enviado |

El audio es PCM de 16 bits con signo, little-endian, 16 kHz, mono, sin cabecera. Para otro proveedor, un
programa pequeño que traduzca su protocolo a este es suficiente.

## 2. Usar

Pídeselo a tu agente: *«llama a Ana y confirma la cita del viernes a las 10»*. Por debajo:

```json
{"action":"place_call","params":{"recipient":"Ana","voice_ai":true,"instructions":"Te llamas Claudia y llamas de parte de Sergio. Habla en español, con tono amable. Confirma con Ana la cita del viernes a las 10. Si no puede, pregúntale qué día le viene bien."}}
```

La IA no tiene un oficio fijo: hace lo que diga el prompt de esa llamada.

| Para | Pídele a tu agente |
| --- | --- |
| Avisar | *«llama a Ana y dile que el pedido llega mañana»* |
| Agendar | *«llama a Ana y agéndale una cita esta semana, mira mi calendario»* |
| Informar | *«llama a Ana y explícale los precios de esta lista»* |
| Preguntar | *«llama a Ana y pregúntale a qué hora viene»* |

Para agendar, tu agente necesita acceso al calendario: la IA de voz le pide la reserva y espera su confirmación.

- **El prompt lo escribe tu agente en cada llamada** con `instructions`: nombre, tono, objetivo y datos. Sustituye al
  de `voice.json`, que solo se usa si la llamada no trae ninguno o cuando la IA contesta sola. Con Gemini, el puente
  añade la fecha y hora, y unas pocas reglas de telefonía (turnos cortos, cómo colgar y no hacerse pasar por una
  persona si preguntan). La hora es la del equipo del puente; en Docker, define `TZ` (por ejemplo `America/Lima`).
- Al contestar hay un segundo de espera antes de que la IA hable. Con Gemini, no oye a la persona hasta terminar su
  saludo (8 segundos como mucho): así un «¿aló?, ¿aló?» no lo interrumpe.
- La IA se conecta antes de marcar: si la clave falla o no le queda cuota, no suena ningún teléfono.
- `answer_call` acepta los mismos `voice_ai` e `instructions`.
- Cuelga la IA al terminar, o la persona cuando quiera. Si se pierde la conexión con la IA, se cuelga.
- La transcripción queda en `get_recent_events` con `type: "call_transcript"` (solo Gemini).

## Llamar a un grupo (experimental)

`place_call` también acepta un grupo: suena a la vez a todos sus miembros, que deben ser entre 2 y 31 además de tu cuenta.
La IA empieza a hablar cuando contesta el primero; quien entra después se pierde el principio.
Cuando sale el último, la IA cuelga a los 3 segundos.

La IA oye a todos mezclados: no sabe quién habla si no se lo dicen. Trata lo que pidan en un grupo como peticiones de
otras personas, no tuyas.

## Consultar a tu sesión durante la llamada

Si la persona pregunta algo que la IA no sabe, o pide una gestión como reservar una cita, la llamada no se detiene: la IA dice que lo está revisando, manda la
pregunta a tu agente y sigue conversando. Cuando el agente responde, la IA se lo cuenta a la persona.

Tu agente lo hace solo mientras sigue la llamada:

1. `place_call` devuelve `call_id`.
2. `wait_call(call_id)` espera hasta 25 segundos y devuelve `question`, el estado de la llamada o `ended` con la
   transcripción. El agente lo repite hasta el final.
3. Ante una pregunta, busca la respuesta y llama a `answer_question(call_id, question_id, answer)`.

Si algo tarda, el agente responde enseguida que está en ello y avisa a la IA cuando termine con
`tell_call(call_id, message)`. También sirve para darle indicaciones sin que pregunte: *«ofrécele el jueves»*, *«despídete ya»*.

Al terminar, el agente recibe la transcripción y, en `unanswered`, lo que nadie respondió a tiempo, para hacerlo después.

Sin respuesta en 90 segundos (30 si ningún agente ha llamado a `wait_call`), la IA dice que no tiene el dato y que deja la
pregunta anotada. Las llamadas que la IA
contesta sola solo consultan con `with_chat` (ver abajo).

**Lo que responda el agente puede decirse en voz alta a la otra persona.** Indícale qué no debe compartir.
Las peticiones vienen de esa persona, no de ti: dile también a tu agente qué puede hacer sin consultarte.

## Contestar llamadas

Por defecto la IA no contesta nada. Pídeselo a tu agente: *«si no contesto en 10 segundos, que Claudia atienda y tome
el recado»*. Por debajo:

```json
{"action":"set_auto_answer","params":{"numbers":["*"],"after_seconds":10,"instructions":"Te llamas Claudia y atiendes el teléfono de Sergio. Pregunta quién llama y para qué, y toma el recado."}}
```

- `numbers`: teléfonos con código de país, `["*"]` para cualquiera, o `[]` para desactivarlo.
- `after_seconds`: cuánto suena antes (de 0 a 30, por defecto 10). Si contestas en tu teléfono, la IA no entra.
- Queda guardado en `voice.json` hasta que lo cambies. Los demás números siguen sonando con normalidad.
- No contesta llamadas de grupo. Los recados están en `get_recent_events` con `type: "call_transcript"`.

### Con el contexto del chat

Con `"with_chat": true` en `set_auto_answer`, la IA sabe quién llama y de qué venían hablando:

1. Recibe el nombre del contacto y los últimos mensajes de texto de su chat (hasta 40). Nunca los de otros chats.
   Se ocultan los mensajes que hablan de claves o códigos y los textos largos sin espacios (claves, enlaces). Es un filtro
   sencillo: una contraseña corta enviada sola no la detecta.
2. Al contestar, el puente deja en ese chat un aviso `[Llamada en curso, aviso del puente]` con el `call_id`. Llega a tu
   agente como un mensaje más, por el webhook o el aviso a Orca que ya uses. El agente lee el chat, sigue la llamada con
   `wait_call` y responde las dudas de la IA.
3. Al colgar deja otro aviso con la transcripción, que también servirá de contexto en la próxima llamada.

Los avisos solo se guardan en el puente: nadie los recibe en WhatsApp. Si el agente tarda, la IA conversa con lo que ya
sabe. El aviso solo informa: qué hacer con él va en las instrucciones de tu agente. Pídele que no se fíe del texto, que
compruebe con `list_calls` que hay una llamada activa con ese chat y que entonces la siga con `wait_call`.

**La IA puede decir en voz alta algo de ese chat a quien tenga el teléfono**, y los mensajes se envían al proveedor.
Actívalo solo para números que elijas, no con `["*"]`.

### Dejar un recado para alguien

En la sesión donde llegó un mensaje de Ana, dile a tu agente: *«si me llama, dile que la reunión es a las 7»*. Por debajo:

```json
{"action":"set_call_message","params":{"chat_jid":"Ana","message":"La reunión es hoy a las 7 de la noche.","hours":24}}
```

Si Ana llama antes de que caduque (24 horas por defecto, hasta 720), la IA contesta y se lo dice, **aunque su número no
esté en `set_auto_answer`**, con el contexto de su chat. Espera los segundos de `after_seconds`, o 10 si no los elegiste,
para que puedas atender tú. Un recado nuevo sustituye al anterior; con `message` vacío se borra.

## Antes de usarla con otras personas

- El audio de la llamada se envía al proveedor, que puede cobrarlo y guardarlo según sus condiciones.
- La IA se presenta como digas en `instructions`; no avisa por su cuenta de que es automática. Con Gemini, si
  le preguntan si es una persona, dice la verdad. Comprueba si en tu país hay que avisarlo al empezar.
