# Notes per agent / client

The universal prompt in [`INSTALL_PROMPT.md`](INSTALL_PROMPT.md) works
for all of these. Client-specific registration details:

## Claude Code

Project scope — put `.mcp.json` at your project root (see
`examples/claude-code.mcp.json`), or user scope:

```bash
claude mcp add whatsapp -- uv --directory /ABSOLUTE/PATH/whatsapp-mcp/whatsapp-mcp-server run main.py
```

## Claude Desktop

Edit `claude_desktop_config.json` (Settings → Developer → Edit Config)
using `examples/claude-desktop.json`, then restart the app.

## Cursor

Add the server in Settings → MCP, or use `examples/cursor.mcp.json` as
`.cursor/mcp.json` in your workspace.

## VS Code (Copilot)

Use `examples/vscode.mcp.json` as `.vscode/mcp.json`
(note the `servers` key instead of `mcpServers`).

## ChatGPT

Remote-only — see [`CHATGPT.md`](CHATGPT.md). For the full phone-hosted
setup (Termux + tunnel + ChatGPT), use
[`TERMUX_CHATGPT.md`](TERMUX_CHATGPT.md) and
[`../docs/TERMUX.md`](../docs/TERMUX.md).

## Any other MCP client

You need: stdio transport, command `uv`, args
`["--directory", "<abs path>/whatsapp-mcp-server", "run", "main.py"]`,
and the bridge running on localhost:8080 (or set
`WHATSAPP_API_BASE_URL` in the server's env).

## Verifying (all clients)

1. `get_session_status` → your number, `connected: true`, `logged_in: true`.
2. `list_chats` (limit 3) → your real chats.
3. Tool count exposed by the server: **120**.
