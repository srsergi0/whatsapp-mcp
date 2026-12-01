# Prompt — install in Termux and connect ChatGPT

Use this when the user wants the whole stack on their **Android phone
(Termux)** so **ChatGPT** can use their WhatsApp. Paste it into any agent
that can guide the user (or that has access to the phone's Termux).

---

```
Goal: run the whatsapp-mcp project (120-tool WhatsApp MCP) entirely in
Termux on my Android phone, and connect it to ChatGPT. Guide me one
command at a time — I paste each command into Termux myself. After each
step, wait for my output before giving the next command. Label every
command clearly as "COMMAND — copy only this line".

CONTEXT
- Repo: https://github.com/ARSADM7/whatsapp-mcp (or the local copy
  I point you to). Docs that govern this install: docs/TERMUX.md,
  docs/SECURITY.md, docs/TROUBLESHOOTING.md — follow them, don't improvise.
- ChatGPT connects to REMOTE MCP over HTTPS only, so the phone will run:
  bridge (Go) + MCP server (Python) + mcp-proxy + Cloudflare tunnel.

STEPS
1. In Termux: pkg install -y git, then clone the repo.
2. Run: bash scripts/install-termux.sh
   (installs golang, clang, python; builds the bridge natively — warn me
   it can take several minutes; installs the MCP server and mcp-proxy.)
3. Battery survival: tell me to run termux-wake-lock and to set Termux
   battery usage to "Unrestricted" in Android settings.
4. Pairing: run ./scripts/start-bridge.sh, show me the pairing code, and
   walk me through WhatsApp → Linked devices → Link with phone number.
   Success = bridge logs my number as logged in. Then stop the bridge.
   NEVER ask for my password or SMS codes — pairing uses only this code.
   The folder whatsapp-bridge/store/ holds my account keys: never upload
   or share it.
5. Start everything: bash scripts/start-termux.sh
   It prints a https://....trycloudflare.com URL. Give me the FULL
   connector URL (that URL + /mcp) and walk me through ChatGPT:
   Settings → Connectors → Create → paste the URL.
6. Verify from ChatGPT: ask it to call get_session_status and list_chats
   (limit 3). Success = my number, connected=true, and my real chats.
7. Safety briefing, in plain words:
   - The tunnel URL is a secret — anyone with it can use my WhatsApp via
     ChatGPT. I must keep it private; restarting start-termux.sh rotates it.
   - Phone off or offline = ChatGPT loses access.
   - In ChatGPT, keep approvals on: it must ask before sending messages,
     posting, or changing groups/channels.

Report at the end: my number, tool count (120), the connector URL, and
how to start/stop everything.
```

---

## Manual equivalent (no agent)

`docs/TERMUX.md` is the same flow written for a human, step by step.
