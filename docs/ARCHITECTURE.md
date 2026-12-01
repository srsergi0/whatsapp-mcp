# Architecture

## Components

### 1. Go bridge — `whatsapp-bridge/`

A single Go binary built on [whatsmeow](https://github.com/tulir/whatsmeow).

- Holds the WhatsApp **linked-device session** in `store/whatsapp.db`
  (sqlstore). Pairing happens on first run (pairing code / QR printed to
  stdout).
- Keeps a **local message store** in `store/messages.db`, filled from
  history sync and live events.
- Serves a REST API on `http://localhost:<port>/api`
  (`WHATSAPP_BRIDGE_PORT`, default `8080`):
  - `POST /api/send` — send text or media (upload + build message).
  - `POST /api/download` — download stored media by chat/message ID.
  - `POST /api/action` — generic dispatcher: `{ "action": "...", "params": {...} }`
    mapping to ~90 bridge actions (groups, channels, app state, polls,
    presence, receipts, business, calls-reject, …).
- Appends **event logs** to `store/`:
  - `events.jsonl` — receipts (read/delivered/played), revokes, presence.
  - `polls.jsonl` — polls created through the bridge.
  - `poll_votes.jsonl` — poll votes received.

### 2. Python MCP server — `whatsapp-mcp-server/`

FastMCP (stdio) server exposing **120 tools**.

- `whatsapp.py` — original upstream helpers: REST send/download and direct
  reads of the local message store. API base URL from
  `WHATSAPP_API_BASE_URL` (default `http://localhost:8080/api`).
- `extra.py` — the expansion layer: `api_action()` client for
  `/api/action`, plus composite tools (owned groups, receipts with LID→phone
  resolution via the store's `whatsmeow_lid_map`, unanswered chats, writing
  style, scheduling to a local file).
- `main.py` — tool definitions (original + expansion).
- `audio.py` — voice-message sending (Opus conversion) and transcription
  hooks.

### 3. Vendored whatsmeow — `third_party/whatsmeow/`

Upstream whatsmeow (MPL-2.0) plus **one added file**, `zz_local_ext.go`,
exporting three Mex operations the library defines but does not expose:
`UpdateNewsletter`, `GetNewsletterSubscribers`,
`GetRecommendedNewsletters`. The bridge's `go.mod` has a `replace`
directive pointing here. See `third_party/whatsmeow/LOCAL-CHANGES.md`.

## Data flow

```
agent ──MCP/stdio──▶ main.py ──HTTP──▶ bridge /api/action ──▶ whatsmeow ──▶ WhatsApp
                    └─ direct SQLite reads (messages.db) for history/search
bridge events ──▶ store/*.jsonl ──▶ extra.py (receipts, poll results)
```

## Multi-number setups

One bridge process = one number = one `store/`. To run several numbers,
copy the repo per number and give each bridge its own
`WHATSAPP_BRIDGE_PORT` and each server its matching
`WHATSAPP_API_BASE_URL`.

## Design exclusions

Deliberately **not** implemented: account deletion, logout as a tool,
mass/broadcast sending, and phone pairing as a tool. Sending and public
actions are ordinary tools — gate them in your agent's approval settings.
