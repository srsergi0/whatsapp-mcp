# WhatsApp MCP

Leia e gerencie mensagens, grupos, comunidades e canais do WhatsApp no **Codex, Claude Code, Antigravity, Cursor, Claude Desktop ou OpenCode** com Bun e whatsmeow.

- **Sem Go nem compilador C:** binários pré-compilados com SHA-256 em [GitHub Releases](https://github.com/srsergi0/whatsapp-mcp/releases).
- **Zero configuração manual:** o MCP inicia o bridge automaticamente em segundo plano, escolhe uma porta livre se `8080` estiver ocupada e prioriza pareamento por **código de 8 dígitos** direto no chat (`session_pair`).

## Instalação em um comando

**Windows (PowerShell):**
```powershell
irm https://raw.githubusercontent.com/srsergi0/whatsapp-mcp/main/scripts/install.ps1 | iex
```

**macOS / Linux:**
```sh
curl -fsSL https://raw.githubusercontent.com/srsergi0/whatsapp-mcp/main/scripts/install.sh | bash
```

Depois, abra uma nova conversa no seu agente, informe seu número internacional (ex. `55119XXXXXXXX`) em `session_pair(phone="...")` para receber o código de 8 dígitos (use `method="qr"` apenas se preferir QR) e confirme `session_status` (`connected: true`, `logged_in: true`).

## Orca

- **Modo HTTP:** `cd whatsapp-mcp-bun && bun run start:http` e cole `http://127.0.0.1:3939/mcp` em Orca ("Adicionar um app por URL"), com o cabeçalho `Authorization: Bearer <token>` (novo a cada início) de `whatsapp-bridge/store/mcp-token`. Porta: `WHATSAPP_MCP_PORT`.
- **Webhook opcional por sessão:** cada mensagem nova recebida é enviada por `POST` (JSON) ao webhook da sua sessão. Configure pelo MCP: `sessions(action="set_webhook", name="empresa", webhook_url="https://…")` (também `webhook` para ver, `clear_webhook` para remover, ou `webhook_url` em `create`/`session_pair`). A URL fica junto à sessão (`webhook.json`, permissões `600`), as respostas e logs só a mostram mascarada e o serviço aplica as mudanças sem reiniciar. `WEBHOOK_URL` em `.env.local` é o fallback global; `WEBHOOK_URL_<SESSAO>` está obsoleto (só compatibilidade). Opções por sessão com `sessions(action="set_webhook_options", …)`: `include_from_me` (também as mensagens que o dono envia do próprio telefone, com `is_from_me: true` no payload; nunca as enviadas pelo MCP), `ignore_groups` e `allow_groups` (JIDs de grupo entregues mesmo com `ignore_groups`). Cada URL tem progresso e novas tentativas independentes (um endpoint fora do ar não atrasa os outros), com um único emissor (`webhook.lock`) e sem perdas nem duplicados após reinícios.
- **Serviço fixo (Linux/systemd):** `scripts/install-service.sh` roda `index.ts --service` com `Restart=always` como único emissor do webhook e do aviso ao Orca (`NOTIFY_ONLY_SERVICE=1` em `.env.local` silencia os MCP de cada chat). Ver [docs/INSTALL.md](docs/INSTALL.md#servicio-fijo-systemd).
- **Acordar um bot de Orca:** `ORCA_NOTIFY_BOT=<bot>` e `ORCA_NOTIFY_CHAT_ID=<id>` (de `orca bot chats`) agrupam as mensagens novas a cada `ORCA_NOTIFY_INTERVAL_SEC` segundos (60) num `orca orchestration send`. `ORCA_NOTIFY_CHATS` limita os chats e `ORCA_NOTIFY_SESSIONS` (nomes de sessão separados por vírgulas) limita as contas; sem ela, todas avisam. Também são lidas de `whatsapp-mcp-bun/.env.local`. Detalhes no [README em espanhol](README.md#modo-http-orca-u-otra-app-por-url).
- **Integrar num bot de Orca passo a passo:** [skills/orca-integration/SKILL.md](skills/orca-integration/SKILL.md) (um agente pode seguir sozinho se você disser "integra WhatsApp en este bot").

[Guia completo e compilação manual](docs/INSTALL.md) · [Licença](LICENSE)
