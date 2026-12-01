# WhatsApp MCP — Self-Hosted, 120 Ferramentas

> Dá ao teu agente de IA acesso completo e self-hosted ao WhatsApp —
> mensagens, grupos, comunidades, canais, enquetes, eventos, etiquetas e
> organização de conversas — através do Model Context Protocol (MCP).
> Sem intermediários, sem custos por mensagem, sem rodapé "Sent via …".
> A tua sessão nunca sai da tua máquina.

**English:** [README.md](README.md)

## ✨ Destaques

- **141 ferramentas MCP** sobre a biblioteca whatsmeow: chats, mídia,
  reacções, editar, apagar para todos, enquetes (criar, resultados **e
  votar**), eventos de grupo, localização, contactos, stickers e mídia
  "ver uma vez".
- **Admin completo de grupos e comunidades** — criar grupos já com as
  opções de admin, membros, pedidos de entrada, links de convite,
  comunidades e sub-grupos.
- **Canais** — ler posts com reacções/partilhas, reagir, publicar no teu
  canal e **editar nome e descrição de um canal já criado**.
- **Organização (app state)** — fixar, arquivar, silenciar, estrela,
  etiquetas e marcar como não lida, sincronizado com o telemóvel.
- **Recibos de leitura** — quem leu as tuas mensagens, em DMs e grupos.
- **100% self-hosted** — ponte Go com a sessão de dispositivo ligado na tua
  máquina; servidor MCP em Python fala com ela por REST local.
- **Instalação por prompt** — cola um prompt (pasta `prompts/`) em qualquer
  agente — Claude, ChatGPT, Cursor — e ele instala e configura tudo.

## 🚀 Início rápido

**Requisitos:** Go ≥ 1.23, Python ≥ 3.11, uv (recomendado), uma conta WhatsApp.

```bash
git clone https://github.com/ARSADM7/whatsapp-mcp.git
cd whatsapp-mcp
./scripts/install.sh        # compila a ponte e instala o servidor
./scripts/start-bridge.sh   # primeira vez: mostra o código de emparelhamento
```

No telemóvel: **WhatsApp → Definições → Dispositivos ligados → Ligar um
dispositivo → Ligar com número de telefone** → escreve o código.
Quando vires `Logged in`, a ponte está ligada.

Depois regista o servidor MCP no teu agente (exemplos em `examples/`):

```json
{
  "mcpServers": {
    "whatsapp": {
      "command": "uv",
      "args": ["--directory", "/CAMINHO/ABSOLUTO/whatsapp-mcp/whatsapp-mcp-server", "run", "main.py"]
    }
  }
}
```

Pergunta ao agente: *"Qual é o estado da minha sessão WhatsApp?"* — a
ferramenta `get_session_status` responde com o teu número.

> ⚠️ A pasta `whatsapp-bridge/store/` contém as chaves da tua conta.
> **Nunca a partilhes nem a publiques** — já está no `.gitignore`.

## 📚 Documentação

- [docs/FUNCTIONS.md](docs/FUNCTIONS.md) — as 141 ferramentas, por área
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — como as peças encaixam
- [docs/SECURITY.md](docs/SECURITY.md) — segurança e boas práticas
- [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md) — problemas comuns
- [prompts/INSTALL_PROMPT.md](prompts/INSTALL_PROMPT.md) — prompt universal
  de instalação para qualquer agente de IA

## ⚠️ Limitações conhecidas

Limites do servidor do WhatsApp para dispositivos ligados (não são bugs):
chamadas de voz/vídeo (a biblioteca não tem VoIP — só regista chamadas
recebidas e permite rejeitar), foto de perfil própria e escrita de
privacidade (timeout do servidor), lista de subscritores de canal (erro
405), e em algumas contas silenciar/estrela/apagar conversa (conflito 409
do app state).

## 📜 Licença

Código deste projeto: **MIT**. Usa
[whatsmeow](https://github.com/tulir/whatsmeow) (MPL-2.0), incluída em
`third_party/` com a licença intacta e um ficheiro adicionado, documentado.
Sem afiliação com a WhatsApp LLC ou a Meta. Envio em massa/spam está fora
do âmbito por desenho.
