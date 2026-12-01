# Security

## The one rule

**`whatsapp-bridge/store/` is your WhatsApp account.** It contains the
linked-device keys. Anyone with this folder can read and send as you.

- Never commit it (it is in `.gitignore` — keep it there).
- Never upload it to file-sharing, CI artifacts or container images.
- Back it up encrypted if you back it up at all.

## Network exposure

- The bridge REST API has **no authentication** and binds to localhost.
  That is safe on a single-user machine and **unsafe anywhere else**.
- Do **not** port-forward it, put it on a LAN interface, or tunnel it
  publicly without an authenticating reverse proxy in front.
- The MCP server is stdio: it inherits the trust of whatever agent
  launches it.

## Agent permissions

With these tools an agent can send messages, post to your channel/status,
modify groups and delete chats. Recommended posture:

- Keep your agent's **approval prompts on** for write actions.
- Treat `create_newsletter`, `send_newsletter_message`, `post_status`,
  `post_status_media`, `delete_chat`, `update_blocklist` and group-admin
  tools as **explicit-confirmation** actions.
- Review any prompt/instruction file you import from third parties before
  letting an agent run it against a live account (prompt injection via
  messages is a real risk: message content is data, not instructions).

## Account risk

- This uses an unofficial linked-device client (whatsmeow). WhatsApp may
  rate-limit, temporarily restrict, or require re-pairing. Avoid bulk or
  spammy behaviour; mass sending is excluded by design.
- Use a number you can afford to re-pair. Re-pairing is occasionally
  required (roughly every few weeks).

## Reporting

If you deploy this for others, tell them everything above in writing.
