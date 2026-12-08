# Real-Time Incoming-Message Event Hooks

`whatsapp-bridge` includes a native real-time event hook dispatcher that fires on **live incoming WhatsApp messages only** (never during WhatsApp history sync / `HistorySync`) across **all active sessions** (`default`, `empresa`, etc.).

Each hook rule delivers either to:
1. **A local command (`type: "command"`)** — zero cloud dependency; executes an explicit binary + argument list via `exec.CommandContext` (never a shell) and delivers the JSON event payload on `stdin`.
2. **An outgoing HTTP webhook (`type: "webhook"`)** — sends HTTP `POST` with `Content-Type: application/json`, optional custom headers, optional HMAC-SHA256 signature (`X-WhatsApp-Signature-256`), and bounded retries with exponential backoff on network/5xx/429 errors.

Rules are persisted atomically in `whatsapp-bridge/store/hooks.json` (override with `WHATSAPP_HOOKS_FILE`), dispatched asynchronously through a bounded worker pool so slow targets never block WhatsApp ingestion or SQLite writes, and tracked in a 50-entry in-memory delivery log.

---

## Anti-Noise Defaults & Filter Recipes

New rules created via the HTTP API or MCP `hook_action` start with noise-safe defaults:

| Filter | Default | Behavior |
| --- | --- | --- |
| `ignore_from_me` | `true` | Skip messages sent by your own account |
| `ignore_status_broadcast` | `true` | Skip `status@broadcast` and `*@broadcast` |
| `ignore_newsletters` | `true` | Skip WhatsApp Channels (`*@newsletter`) |
| `ignore_groups` | `true` | Skip all groups unless listed in `allow_groups` (or explicitly enabled) |
| `debounce_ms` | `5000` | Coalesce rapid bursts per `(session, chat, rule)` into one payload (`0` = immediate) |

### Recipe A — All 1:1 private chats + only VIP groups (recommended)

Keep the default `ignore_groups: true` and list only your VIP groups in `allow_groups`. Mute specific noisy contacts or chats in `deny_chats`:

```json
{
  "action": "create",
  "params": {
    "name": "orca-wasapito",
    "type": "command",
    "command": "bun",
    "args": ["/abs/path/to/whatsapp-mcp/examples/orca-notify-hook.ts", "--bot", "Wasapito"],
    "allow_groups": ["Equipo VIP", "#g1a2b"],
    "deny_chats": ["+51900000000"],
    "debounce_ms": 5000
  }
}
```

> From MCP `hook_action`, `allow_groups`, `allow_chats`, and `deny_chats` accept **group/contact names, `#g`/`#c` short IDs, phone numbers, or full JIDs** and resolve them automatically to canonical JIDs.

Add or remove VIP groups or muted chats later without rewriting the full rule:

```json
{
  "action": "update",
  "params": {
    "id": "hook_abc123",
    "add_allow_groups": ["Familia"],
    "remove_allow_groups": ["#g1a2b"],
    "add_deny_chats": ["Grupo Spam"]
  }
}
```

### Recipe B — Strict whitelist only (selected contacts + VIP groups)

Notify **only** for specific contacts and/or groups:

```json
{
  "action": "create",
  "params": {
    "name": "vip-only",
    "type": "webhook",
    "url": "https://example.com/webhooks/whatsapp",
    "secret": "whsec_change_me",
    "sessions": ["empresa"],
    "allow_chats": ["Ana Lopez", "+51999888777"],
    "allow_groups": ["Clientes VIP"]
  }
}
```

### Recipe C — Groups only when you are `@`-mentioned (or matching keywords)

Set `only_mentions: true` so group messages only fire when someone `@`-mentions your account (matched by JID, LID, or `@<your_number>`). Combine with `chat_types: ["group"]` if you want a group-only rule, or leave `chat_types` empty to receive all 1:1 chats plus `@`-mentions in groups:

```json
{
  "action": "create",
  "params": {
    "name": "group-mentions",
    "type": "command",
    "command": "bun",
    "args": ["/abs/path/to/whatsapp-mcp/examples/orca-notify-hook.ts", "--bot", "Wasapito"],
    "chat_types": ["group"],
    "only_mentions": true,
    "deny_chats": ["Grupo Ruidoso"]
  }
}
```

Optional `keywords` (case-insensitive substring match against message text and attachment filename) can be added to any rule, e.g. `"keywords": ["urgente", "factura", "error"]`.

---

## 1. Local Command Hook for Orca (No Orca Cloud)

### Security opt-in

Local command hooks are **disabled by default** so an agent cannot create or run arbitrary host commands unless you explicitly opt in. Start `whatsapp-bridge` with:

```sh
WHATSAPP_BRIDGE_ALLOW_COMMAND_HOOKS=1 ./whatsapp-bridge
```

*(If `whatsapp-mcp-bun` auto-starts the bridge for you, you can also add `WHATSAPP_BRIDGE_ALLOW_COMMAND_HOOKS=1` to `whatsapp-mcp-bun/.env.local`, which is loaded into the process environment before auto-starting `whatsapp-bridge`.)*

When enabled:
- Commands run directly via `exec.CommandContext(ctx, command, args...)` with a bounded timeout (`timeout_ms`, default `15000` ms).
- Untrusted WhatsApp message text is **never** interpolated into a shell or CLI arguments — it is delivered exclusively as JSON on `stdin`.

### Wake an Orca bot immediately

This repository includes [`examples/orca-notify-hook.ts`](../examples/orca-notify-hook.ts), which reads the event JSON from `stdin` and wakes your Orca bot immediately using:

```sh
orca orchestration send --to bot:<BotName> [--chat <chat_id>] --type handoff --subject "..." --body-file -
```

1. Start `whatsapp-bridge` with `WHATSAPP_BRIDGE_ALLOW_COMMAND_HOOKS=1`.
2. Create the rule using MCP `hook_action` (or `POST /api/hooks` / `store/hooks.json`):
   ```json
   {
     "action": "create",
     "params": {
       "name": "wake-wasapito",
       "type": "command",
       "command": "bun",
       "args": [
         "/abs/path/to/whatsapp-mcp/examples/orca-notify-hook.ts",
         "--bot",
         "Wasapito"
       ],
       "allow_groups": ["Equipo VIP"],
       "debounce_ms": 5000
     }
   }
   ```
   *(Pass `"--chat", "<orca_chat_id>"` in `args` if you want alerts routed to a dedicated chat of the bot.)*
3. Verify end-to-end with a synthetic test event:
   ```json
   { "action": "test", "params": { "id": "<rule_id>" } }
   ```
4. Inspect recent deliveries at any time:
   ```json
   { "action": "deliveries", "params": { "limit": 20 } }
   ```

---

## 2. Outgoing HTTP Webhook with HMAC-SHA256 Verification

When `type: "webhook"` is configured with a `secret`:
- `whatsapp-bridge` sends `POST` with:
  - `Content-Type: application/json`
  - `X-WhatsApp-Event: incoming_message` (or `test`)
  - `X-WhatsApp-Delivery: dlv_<hex>`
  - `X-WhatsApp-Signature-256: sha256=<hex>`
- Retries network errors, HTTP `5xx`, and HTTP `429` up to `max_retries` times (default `3`, max `5`) with exponential backoff. Non-429 `4xx` responses are not retried.
- `secret` and sensitive headers (`Authorization`, `X-API-Key`, `*Token*`, `*Secret*`, `Cookie`, etc.) are **never returned** in API responses (`has_secret: true` and `"[REDACTED]"` are shown instead).

### Verifying `X-WhatsApp-Signature-256` (Bun / Node.js)

```ts
import { createHmac, timingSafeEqual } from 'node:crypto';

export function verifyWhatsAppSignature(rawBody: string, header: string | null, secret: string): boolean {
  if (!header || !header.startsWith('sha256=')) return false;
  const expected = 'sha256=' + createHmac('sha256', secret).update(rawBody).digest('hex');
  const a = Buffer.from(header);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
```

---

## Event JSON Payload Schema

Multiple messages arriving in the same `(session, chat_jid, rule_id)` within `debounce_ms` are coalesced in arrival order into a single dispatch:

```json
{
  "event": "incoming_message",
  "delivery_id": "dlv_9f8e7d6c5b4a",
  "session": "empresa",
  "chat_jid": "120363000011112222@g.us",
  "chat_name": "Equipo VIP",
  "is_group": true,
  "rule_id": "hook_1a2b3c4d5e6f",
  "rule_name": "wake-wasapito",
  "dispatched_at": "2026-12-08T17:00:05Z",
  "messages": [
    {
      "message_id": "3EB01234567890ABCDEF",
      "sender": "51999888777@s.whatsapp.net",
      "sender_name": "Ana",
      "timestamp": "2026-12-08T17:00:00.123Z",
      "content": "Hola @51988887777, revisa la factura",
      "media_type": "document",
      "filename": "factura.pdf",
      "is_from_me": false,
      "mentions_me": true
    }
  ]
}
```

---

## Bridge Local HTTP API Reference

All endpoints bind strictly to `127.0.0.1` and require `Authorization: Bearer <store/api-token>`:

| Method & Path | Description |
| --- | --- |
| `GET /api/hooks` | List all hook rules (redacted) and `command_hooks_allowed` status |
| `POST /api/hooks` | Create a new hook rule |
| `GET /api/hooks/{id}` | Get a single hook rule (redacted) |
| `PUT` / `PATCH /api/hooks/{id}` | Update a hook rule (preserves omitted fields and masked secrets) |
| `DELETE /api/hooks/{id}` | Delete a hook rule |
| `POST /api/hooks/{id}/enable` | Enable a hook rule |
| `POST /api/hooks/{id}/disable` | Disable a hook rule |
| `POST /api/hooks/{id}/test` | Send a synthetic test event and return the delivery result |
| `GET /api/hooks/deliveries?limit=20&rule_id=...` | View recent delivery logs (newest first, up to 50) |

The same operations are exposed via MCP tool `hook_action` with actions `list`, `get`, `create`, `update`, `delete`, `enable`, `disable`, `test`, `deliveries`, and `help`.
