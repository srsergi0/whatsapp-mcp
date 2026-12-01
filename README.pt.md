# WhatsApp MCP

Leia e gerencie mensagens, grupos, comunidades e canais do WhatsApp no **Codex, Claude Code, Antigravity, Cursor, Claude Desktop ou OpenCode** com Bun e whatsmeow.

- **Sem Go nem compilador C:** binários pré-compilados com SHA-256 em [GitHub Releases](https://github.com/srsergi0/whatsapp-mcp-whatsmeow/releases).
- **Zero configuração manual:** o MCP inicia o bridge automaticamente em segundo plano, escolhe uma porta livre se `8080` estiver ocupada e prioriza pareamento por **código de 8 dígitos** direto no chat (`session_pair`).

## Instalação em um comando

**Windows (PowerShell):**
```powershell
irm https://raw.githubusercontent.com/srsergi0/whatsapp-mcp-whatsmeow/main/scripts/install.ps1 | iex
```

**macOS / Linux:**
```sh
curl -fsSL https://raw.githubusercontent.com/srsergi0/whatsapp-mcp-whatsmeow/main/scripts/install.sh | bash
```

Depois, abra uma nova conversa no seu agente, informe seu número internacional (ex. `55119XXXXXXXX`) em `session_pair(phone="...")` para receber o código de 8 dígitos (use `method="qr"` apenas se preferir QR) e confirme `session_status` (`connected: true`, `logged_in: true`).

[Guia completo e compilação manual](docs/INSTALL.md) · [Licença](LICENSE)
