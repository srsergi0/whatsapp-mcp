# WhatsApp MCP

Leia e gerencie o WhatsApp no Codex com Bun e whatsmeow.

1. Clone este repositório. No macOS ou Linux, execute `./scripts/install.sh`.
   No Windows, siga o [guia de PowerShell](docs/INSTALL.md#windows-x64).
2. Inicie o bridge. No macOS ou Linux, execute `./scripts/start-bridge.sh`.
   Se for o primeiro acesso, vincule o telefone pelo QR ou inicie com
   `PAIR_PHONE` para receber um código.
3. Registre o servidor com `codex mcp add whatsapp-whatsmeow -- <caminho-do-bun> <caminho-do-repo>/whatsapp-mcp-bun/index.ts`.
4. Mantenha o bridge ativo. Abra uma nova conversa no Codex e verifique
   `session_status`. Os campos `connected` e `logged_in` devem ser `true`.

[Instalação manual](docs/INSTALL.md) · [Licença](LICENSE)
