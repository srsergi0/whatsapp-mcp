# WhatsApp MCP

Leia e gerencie o WhatsApp no Codex, Claude Code ou outro agente MCP com Bun e whatsmeow.

## Instalação rápida (sem Go nem compilador C)

O bridge Go já está **pré-compilado** em [GitHub Releases](https://github.com/srsergi0/whatsapp-mcp-whatsmeow/releases) para Windows x64, macOS (arm64/amd64) e Linux (amd64/arm64).

**Windows (PowerShell):**
```powershell
irm https://raw.githubusercontent.com/srsergi0/whatsapp-mcp-whatsmeow/main/scripts/install.ps1 | iex
```

**macOS / Linux:**
```sh
curl -fsSL https://raw.githubusercontent.com/srsergi0/whatsapp-mcp-whatsmeow/main/scripts/install.sh | bash
```

1. Inicie o bridge: `.\scripts\start-bridge.ps1` no Windows ou `./scripts/start-bridge.sh` no macOS/Linux.
   No primeiro acesso, vincule o telefone pelo QR ou informe `PAIR_PHONE` (`-PairPhone` no PowerShell) para receber um código.
2. Registre o servidor com `codex mcp add whatsapp-whatsmeow -- <caminho-do-bun> <caminho-do-repo>/whatsapp-mcp-bun/index.ts`.
3. Mantenha o bridge ativo. Abra uma nova conversa no agente e verifique `session_status`. Os campos `connected` e `logged_in` devem ser `true`.

[Instalação manual e compilação a partir do código-fonte](docs/INSTALL.md) · [Licença](LICENSE)
