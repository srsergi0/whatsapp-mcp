# Troubleshooting

## Pairing

**The bridge prints a pairing code but the phone rejects it**
Codes expire fast. Restart the bridge and enter the new code immediately.
On the phone use **Link with phone number instead**, not the QR scanner.

**`405` / outdated client errors at login**
WhatsApp raised the minimum client version. Update `github.com/polymorfa/hypermeow` in
`whatsapp-bridge` (`go get github.com/polymorfa/hypermeow@latest && go mod tidy`),
rebuild, and pair again.

**It asks to pair again after days/weeks**
Normal. WhatsApp expires linked-device sessions periodically. Just run the
bridge and pair again; your `store/` keeps everything else.

## Bridge

**Port already in use**
Another bridge (or instance) is running. Stop it, or start with a
different port: `WHATSAPP_BRIDGE_PORT=8081 ./scripts/start-bridge.sh`
(and point the server's `WHATSAPP_BRIDGE_PORT` at it).

**Bridge runs but tools say "connection refused"**
The MCP server expects the bridge at `http://localhost:8080/api` by
default. Check the bridge is up (`curl http://localhost:8080/api/...` is
not needed — call `session_status` through your agent) and that the
env var matches your port.

**Messages are missing from history**
History sync is progressive after pairing and only covers what WhatsApp
sends to new linked devices. `get_messages` reads the local store; older
history may simply not exist locally. Receipts (`receipts`)
exist only from when the bridge started logging events.

## Server-side limits you will hit

- `set_privacy_setting` (write) and `set_profile_photo` may return
  **"info query timed out"** — WhatsApp does not answer these IQs from
  linked devices. Read operations work.
- `get_newsletter_subscribers` returns **GraphQL 405** — blocked for
  linked devices.
- `mute_chat`, `star_message`, `delete_chat` may return **409 conflict**
  on accounts whose `regular_high` app-state hash diverged from the phone.
  The phone app can still do these; the tools retry after a full app-state
  sync and succeed on accounts without the divergence.
- `get_newsletter_message_updates` may time out server-side.

## Audio

**`send_audio_message` fails on conversion**
Install `ffmpeg`. Without it, use `send_file` (sends as a document/audio
file instead of a voice note).

**`transcribe_audio` returns "no STT engine"**
Install one locally — `pip install faster-whisper` (or whisper / vosk) —
and the tool activates automatically.

## Starting over

Stop the bridge, delete `whatsapp-bridge/store/`, restart and pair again.
This loses the local message history and event logs, nothing else.
