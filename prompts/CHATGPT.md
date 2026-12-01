# Using this MCP with ChatGPT

ChatGPT (web/app) connects to **remote** MCP servers over HTTPS, while
this project runs as a **local stdio** server. You have three options:

## Option A — ChatGPT with a local agent mode (simplest)

If your ChatGPT client can run local tools/agents on your machine, paste
[`INSTALL_PROMPT.md`](INSTALL_PROMPT.md) as-is and let it install and
register the server locally.

## Option B — Expose the stdio server as a remote MCP

Run the MCP server behind an MCP proxy that serves it over HTTPS
(e.g. `mcp-proxy` or `supergateway`), put it behind TLS **and
authentication**, then add it in ChatGPT as a custom connector
(Settings → Connectors → Create) with your server's URL.

⚠️ The bridge's REST API itself has **no authentication**. Never expose
the bridge port (8080) directly — expose only the authenticated MCP
endpoint. Read `docs/SECURITY.md` first.

## Option C — Use a desktop agent instead

Claude Desktop, Claude Code and Cursor connect to local stdio MCP servers
natively — see the configs in `examples/`. For most people this is the
smoothest path, and the universal prompt works unchanged.

## Prompt to give ChatGPT

```
Help me connect my self-hosted WhatsApp MCP (120 tools, stdio server)
to ChatGPT. The project is at <repo URL or local path>. Read its README
and prompts/INSTALL_PROMPT.md. Because ChatGPT needs a remote HTTPS MCP
endpoint, set up an authenticated MCP proxy in front of the local stdio
server (Option B in prompts/CHATGPT.md), verify get_session_status
returns my number, and follow the safety defaults from the install
prompt: ask my approval before sending or changing anything.
```
