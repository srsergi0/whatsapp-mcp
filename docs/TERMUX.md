# Running on Android with Termux (incl. ChatGPT access)

Your phone can be the whole server: bridge, MCP server and the HTTPS
endpoint ChatGPT connects to — no PC, no VPS.

```
ChatGPT ──HTTPS──▶ Cloudflare tunnel ──▶ Termux (your phone)
                                           ├─ mcp-proxy      :8000/mcp
                                           ├─ MCP server     (Python)
                                           └─ bridge         :8080 ──▶ WhatsApp
```

## Install

In Termux:

```bash
pkg install -y git
git clone https://github.com/ARSADM7/whatsapp-mcp.git
cd whatsapp-mcp
bash scripts/install-termux.sh
```

The first Go build on a phone takes a few minutes (native arm64 + CGO for
SQLite). Later starts take seconds.

## Pair

```bash
./scripts/start-bridge.sh
```

Enter the pairing code on the same phone:
**WhatsApp → Settings → Linked devices → Link a device → Link with phone
number instead**. Wait for the logged-in message, then stop (Ctrl+C).

## Keep it alive (important on Android)

Android kills background apps aggressively. Do all three:

1. Run `termux-wake-lock` (the start script does this).
2. Android Settings → Apps → Termux → Battery → **Unrestricted**.
3. Keep the Termux session open (don't swipe it away).

If the bridge dies, `scripts/ensure-bridge.sh` under a Termux cron/boot
setup can restart it; simplest is to re-run `scripts/start-termux.sh`.

## Connect ChatGPT

```bash
bash scripts/start-termux.sh
```

It starts the bridge, the MCP proxy and a **Cloudflare quick tunnel**,
which prints a URL like `https://random-words.trycloudflare.com`.
In ChatGPT: **Settings → Connectors → Create** (developer mode may be
required) and paste `https://random-words.trycloudflare.com/mcp`.

ChatGPT then sees the same 120 tools. It can read and — with your
approval settings — act on your WhatsApp, as long as the phone is on and
online.

### Security of the tunnel

- A quick-tunnel URL is unguessable and works like a **bearer secret**:
  anyone who has it can use the connector. Keep it private; never post it.
- Restarting `start-termux.sh` **rotates** the URL (old one dies).
- For a fixed URL, create a named Cloudflare tunnel with Cloudflare
  Access in front — never expose the proxy or the bridge port without
  authentication. See `docs/SECURITY.md`.
- The bridge port (8080) and proxy port (8000) stay bound to localhost;
  only the tunnel is public.

## Notes & limits

- Phone off / no network = ChatGPT loses access until it returns.
- Mobile data usage is just the linked-device sync — small.
- Everything else (pairing cadence, server-side limits) is the same as
  the desktop setup: see `docs/TROUBLESHOOTING.md`.
