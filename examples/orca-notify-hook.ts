#!/usr/bin/env bun
/**
 * Local command hook helper for whatsapp-bridge -> Orca bot (zero Orca Cloud dependency).
 *
 * Reads a WhatsApp event-hook JSON payload from stdin and immediately wakes the
 * target Orca bot via `orca orchestration send --to bot:<name> --type handoff`.
 *
 * Usage (configured as a `command` hook in whatsapp-bridge):
 *   command: "bun"
 *   args: ["/abs/path/to/whatsapp-mcp/examples/orca-notify-hook.ts", "--bot", "Wasapito"]
 *   # Optional: add "--chat", "<orca_chat_id>" to route into a dedicated bot chat.
 *
 * Security:
 *   - Requires starting whatsapp-bridge with WHATSAPP_BRIDGE_ALLOW_COMMAND_HOOKS=1.
 *   - Untrusted WhatsApp message text is read only from stdin JSON and forwarded
 *     to `orca` via `--body-file -` (never interpolated into a shell).
 */

type HookMessage = {
  message_id: string;
  sender: string;
  sender_name: string;
  timestamp: string;
  content: string;
  media_type: string;
  filename: string;
  is_from_me: boolean;
  mentions_me?: boolean;
};

type HookEventPayload = {
  event: string;
  delivery_id: string;
  session: string;
  chat_jid: string;
  chat_name: string;
  is_group: boolean;
  rule_id: string;
  rule_name: string;
  dispatched_at: string;
  messages: HookMessage[];
};

function parseArgs(argv: string[]) {
  let bot = process.env.ORCA_NOTIFY_BOT ?? '';
  let chatId = process.env.ORCA_NOTIFY_CHAT_ID ?? '';
  let orcaBin = process.env.ORCA_BIN ?? '';
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--bot' && argv[i + 1]) bot = argv[++i];
    else if (arg === '--chat' && argv[i + 1]) chatId = argv[++i];
    else if (arg === '--orca' && argv[i + 1]) orcaBin = argv[++i];
    else if (!arg.startsWith('-') && !bot) bot = arg;
  }
  return { bot: bot.trim(), chatId: chatId.trim(), orcaBin: orcaBin.trim() };
}

function formatLine(payload: HookEventPayload, msg: HookMessage): string {
  const d = new Date(msg.timestamp);
  const hhmm = Number.isNaN(d.getTime())
    ? '--:--'
    : `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  const who = msg.sender_name || msg.sender.split('@')[0] || 'unknown';
  const where = payload.is_group ? `${payload.chat_name || payload.chat_jid} / ${who}` : (payload.chat_name || who);
  const rawText = msg.content || (msg.media_type ? `[${msg.media_type}${msg.filename ? `: ${msg.filename}` : ''}]` : '');
  const text = rawText.length > 500 ? `${rawText.slice(0, 500)}…` : rawText;
  const mentionTag = msg.mentions_me ? ' [@me]' : '';
  return `[${hhmm}] ${where}${mentionTag}: ${text}`;
}

const { bot, chatId, orcaBin } = parseArgs(process.argv.slice(2));
if (!bot) {
  console.error('Usage: orca-notify-hook.ts --bot <BotName> [--chat <chat_id>] [--orca <path>]');
  process.exit(2);
}

const rawStdin = (await Bun.stdin.text()).trim();
if (!rawStdin) {
  console.error('Expected event JSON on stdin');
  process.exit(2);
}

let payload: HookEventPayload;
try {
  payload = JSON.parse(rawStdin) as HookEventPayload;
} catch (err) {
  console.error(`Invalid JSON on stdin: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(2);
}

const messages = Array.isArray(payload.messages) ? payload.messages : [];
if (messages.length === 0) {
  process.exit(0);
}

const orca = orcaBin || Bun.which('orca') || '';
if (!orca) {
  console.error('orca CLI not found on PATH (pass --orca /path/to/orca or set ORCA_BIN)');
  process.exit(1);
}

const chatLabel = payload.chat_name || payload.chat_jid;
const subject = payload.event === 'test'
  ? `WhatsApp hook test (${payload.rule_name || payload.rule_id})`
  : `WhatsApp: ${messages.length} mensaje${messages.length === 1 ? '' : 's'} en ${chatLabel}`;

const header = `Chat: ${chatLabel} (${payload.chat_jid}, session=${payload.session}, rule=${payload.rule_name || payload.rule_id})`;
const lines = messages.map(m => formatLine(payload, m));
const body = `${header}\n${lines.join('\n')}`;

const cmd = [
  orca,
  'orchestration',
  'send',
  '--to',
  `bot:${bot}`,
  ...(chatId ? ['--chat', chatId] : []),
  '--type',
  'handoff',
  '--subject',
  subject,
  '--body-file',
  '-',
];

const proc = Bun.spawn(cmd, {
  stdin: new TextEncoder().encode(body),
  stdout: 'pipe',
  stderr: 'pipe',
});

const exitCode = await proc.exited;
if (exitCode !== 0) {
  const errText = (await new Response(proc.stderr).text()).trim();
  console.error(`orca orchestration send failed (exit ${exitCode}): ${errText}`);
  process.exit(exitCode);
}
