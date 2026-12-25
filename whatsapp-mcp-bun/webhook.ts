import { Database } from 'bun:sqlite';
import { existsSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { storeDir } from './bridge';
import { readContacts } from './contacts';
import { readSessionsRegistry } from './sessions';
import { DEFAULT_WEBHOOK_OPTIONS, chatAllowed, maskWebhookUrl, readWebhookOptions, type WebhookOptions, webhookRouteFor } from './session-webhook';

export { webhookEnvKey, webhookRouteFor } from './session-webhook';

const POLL_MS = 2_000;
const MAX_AGE_MS = 10 * 60 * 1000; // skip history-sync backfill of old messages

type Row = { rowid: number; id: string; chat_jid: string; sender: string | null; content: string | null; timestamp: string; media_type: string | null; chat_name: string | null; is_from_me?: number | boolean | null };

export function buildWebhookPayload(row: Row, senderName?: string, session = '') {
  const sender = row.sender && !row.sender.includes('@') ? `${row.sender}@s.whatsapp.net` : (row.sender ?? '');
  return {
    chat_jid: row.chat_jid,
    chat_name: row.chat_name ?? '',
    sender,
    sender_name: senderName ?? '',
    timestamp: new Date(row.timestamp).toISOString(),
    text: row.content || (row.media_type ? `[${row.media_type}]` : ''),
    is_group: row.chat_jid.endsWith('@g.us'),
    message_id: row.id,
    session,
    is_from_me: Boolean(row.is_from_me),
  };
}

// Orca starts the MCP with no env, so settings can also live in .env.local next to index.ts.
export function loadLocalEnv(path = join(import.meta.dir, '.env.local')) {
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
}

type Payload = ReturnType<typeof buildWebhookPayload>;

export function buildOrcaBody(items: Payload[]): string {
  return items.map(p => {
    const d = new Date(p.timestamp);
    const time = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    const who = p.sender_name || p.sender.split('@')[0];
    const where = p.is_group ? `${p.chat_name || p.chat_jid} / ${who}` : (p.chat_name || who);
    const text = p.text.length > 500 ? `${p.text.slice(0, 500)}…` : p.text;
    return `[${time}] ${where}: ${text} (${p.chat_jid}${p.session ? `, session=${p.session}` : ''})`;
  }).join('\n');
}

export function chatFilter(spec = process.env.ORCA_NOTIFY_CHATS) {
  const wanted = new Set((spec ?? '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean));
  return (p: Payload) => !wanted.size || wanted.has(p.chat_jid.toLowerCase()) || wanted.has(p.chat_name.toLowerCase());
}

// ORCA_NOTIFY_SESSIONS: session names (sessions.json) whose messages may wake the bot; empty means all.
export function sessionFilter(spec = process.env.ORCA_NOTIFY_SESSIONS) {
  const wanted = new Set((spec ?? '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean));
  return (session: string) => !wanted.size || wanted.has(session.toLowerCase());
}

function pidAlive(pid: number) {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

// One notifier per store dir, so two Orca sessions running this MCP don't double-send.
// shortcut: a recycled PID of a dead holder blocks takeover until that PID exits; fine for a desktop machine.
export function acquireLock(path: string, pid = process.pid): boolean {
  for (let i = 0; i < 2; i++) {
    try {
      writeFileSync(path, String(pid), { flag: 'wx' });
      process.once('exit', () => { try { if (readFileSync(path, 'utf8') === String(pid)) unlinkSync(path); } catch {} });
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return false;
      const holder = Number(readFileSync(path, 'utf8')) || 0;
      if (holder === pid) return true;
      if (holder && pidAlive(holder)) return false;
      try { unlinkSync(path); } catch {}
    }
  }
  return false;
}

export function releaseLock(path: string, pid = process.pid) {
  try { if (readFileSync(path, 'utf8') === String(pid)) unlinkSync(path); } catch {}
}

// One handoff per chat (session + chat_jid), so the bot never gets two clients' messages mixed in one body.
export function groupByChat(items: Payload[]): Payload[][] {
  const groups = new Map<string, Payload[]>();
  for (const p of items) {
    const key = `${p.session}\0${p.chat_jid}`;
    groups.set(key, [...(groups.get(key) ?? []), p]);
  }
  return [...groups.values()];
}

export function orcaSubject(items: Payload[]): string {
  const first = items[0];
  const label = first.chat_name || (first.is_group ? first.chat_jid : first.sender_name || first.sender.split('@')[0]);
  return `WhatsApp: ${items.length} mensaje${items.length === 1 ? '' : 's'} de ${label}`;
}

// Identifies a message already handed to Orca, so a failed later chat does not resend the earlier ones.
export const orcaSentKey = (p: Payload) => `${p.session}\0${p.chat_jid}\0${p.message_id}`;
const ORCA_SENT_KEEP = 2_000;

export function readOrcaSent(path: string): string[] {
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    return Array.isArray(raw) ? raw.filter((k): k is string => typeof k === 'string') : [];
  } catch {
    return [];
  }
}

// Maps each WhatsApp chat (session|chat_jid) to the Orca chat of the bot that holds it, so a client keeps one chat.
export const orcaChatKey = (p: Payload) => `${p.session}|${p.chat_jid}`;

export function readOrcaChats(path: string): Record<string, string> {
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    return Object.fromEntries(Object.entries(raw).filter((e): e is [string, string] => typeof e[1] === 'string'));
  } catch {
    return {};
  }
}

type OrcaChat = { id: string; title: string };

// The Orca chat a `--chat new` send created: the only chat that appeared since `before` (titled like the subject
// when several did). Undefined when it cannot be told apart, so the mapping is left unset rather than guessed.
export function newOrcaChatId(before: string[], after: OrcaChat[], subject: string): string | undefined {
  const seen = new Set(before);
  const fresh = after.filter(c => !seen.has(c.id));
  if (fresh.length === 1) return fresh[0].id;
  const titled = fresh.filter(c => c.title === subject);
  return titled.length === 1 ? titled[0].id : undefined;
}

async function runOrca(args: string[], stdin?: string): Promise<{ code: number; out: string; err: string } | undefined> {
  const orca = Bun.which('orca');
  if (!orca) { console.error('Orca notify skipped: orca not found on PATH'); return undefined; }
  const proc = Bun.spawn([orca, ...args], {
    stdin: stdin === undefined ? 'ignore' : new TextEncoder().encode(stdin),
    stdout: 'pipe', // never inherit: our stdout is the MCP stdio channel
    stderr: 'pipe',
  });
  const timer = setTimeout(() => proc.kill(), 30_000);
  const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  clearTimeout(timer);
  return { code, out, err };
}

export async function listOrcaChats(bot: string): Promise<OrcaChat[] | undefined> {
  const run = await runOrca(['bot', 'chats', '--bot', bot, '--json']);
  if (!run || run.code !== 0) return undefined;
  try {
    const raw = JSON.parse(run.out) as { result?: { chats?: { id?: unknown; title?: unknown }[] } };
    return (raw.result?.chats ?? []).filter((c): c is { id: string; title?: unknown } => typeof c.id === 'string')
      .map(c => ({ id: c.id, title: typeof c.title === 'string' ? c.title : '' }));
  } catch {
    return undefined;
  }
}

// Returns false on failure, e.g. Orca refuses a send from the very chat it targets. `chat` is an Orca chat id or 'new'.
async function sendToOrca(bot: string, chat: string | undefined, items: Payload[], subject = orcaSubject(items)): Promise<boolean> {
  const run = await runOrca(['orchestration', 'send', '--to', `bot:${bot}`, ...(chat ? ['--chat', chat] : []),
    '--type', 'handoff', '--subject', subject, '--body-file', '-'], buildOrcaBody(items));
  if (!run) return false;
  if (run.code !== 0) console.error(`Orca notify failed (exit ${run.code}): ${run.err.trim().slice(0, 300)}`);
  return run.code === 0;
}

function sessionDirs(): [string, string][] {
  return Object.entries(readSessionsRegistry().sessions)
    .map(([name, s]) => [name, !s.dir || s.dir === '.' ? storeDir : join(storeDir, s.dir)]);
}

function maxRowid(db: Database) {
  return db.query<{ m: number | null }, []>('SELECT MAX(rowid) AS m FROM messages').get()?.m ?? 0;
}

// Rows after `rowid`. Only messages from others unless includeFromMe; even then, messages the bridge sent
// through its API (the bot/MCP, recorded in api_sent) are left out: only what the owner typed is added.
// A bridge older than api_sent has no such table, so there the bot's messages would also come through.
export function incomingAfter(db: Database, rowid: number, includeFromMe = false) {
  const hasApiSent = includeFromMe
    && !!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'api_sent'").get();
  const fromMe = !includeFromMe ? 'AND m.is_from_me = 0'
    : hasApiSent ? 'AND NOT (m.is_from_me = 1 AND EXISTS (SELECT 1 FROM api_sent a WHERE a.id = m.id AND a.chat_jid = m.chat_jid))'
    : '';
  return db.query<Row, [number]>(`
    SELECT m.rowid, m.id, m.chat_jid, m.sender, m.content, m.timestamp, m.media_type, m.is_from_me, c.name AS chat_name
    FROM messages m LEFT JOIN chats c ON c.jid = m.chat_jid
    WHERE m.rowid > ? ${fromMe} ORDER BY m.rowid
  `).all(rowid);
}

type Marks = Record<string, number>;

export function readMarks(path: string): Marks {
  try { return JSON.parse(readFileSync(path, 'utf8')) as Marks; } catch { return {}; }
}

// Collects incoming rows past each dir's mark and advances the marks; a dir without a mark starts at its newest row.
export function collectSince(dirs: [string, string][], marks: Marks, keep: (session: string, p: Payload) => boolean, now = Date.now()): Payload[] {
  const items: Payload[] = [];
  for (const [session, dir] of dirs) {
    const path = join(dir, 'messages.db');
    if (!existsSync(path)) continue;
    const db = new Database(path, { readonly: true });
    let rows: Row[];
    try {
      if (marks[dir] === undefined) { marks[dir] = maxRowid(db); continue; }
      rows = incomingAfter(db, marks[dir]);
    } finally {
      db.close();
    }
    if (!rows.length) continue;
    marks[dir] = rows[rows.length - 1].rowid;
    const contacts = readContacts(dir);
    for (const row of rows) {
      if (now - new Date(row.timestamp).getTime() > MAX_AGE_MS) continue;
      const payload = buildWebhookPayload(row, undefined, session);
      payload.sender_name = contacts.name(payload.sender) ?? '';
      if (keep(session, payload) && items.length < 500) items.push(payload);
    }
  }
  return items;
}

export function isServiceMode(argv = process.argv) {
  return argv.includes('--service');
}

const truthy = (v?: string) => /^(1|true|yes|on)$/i.test((v ?? '').trim());

// NOTIFY_ONLY_SERVICE=1 reserves both notifiers (WEBHOOK_URL and ORCA_NOTIFY_BOT) for `index.ts --service`,
// so the stdio MCPs that Orca starts per chat (which also read .env.local) never send. Without it any
// process may send (legacy), but still only one at a time thanks to the locks in the store.
export function notifyAllowed(env: Record<string, string | undefined> = process.env, service = isServiceMode()) {
  return service || !truthy(env.NOTIFY_ONLY_SERVICE);
}

export type WebhookState = { marks: Marks; sent: string[] };

export function readWebhookState(path: string): WebhookState {
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<WebhookState>;
    return { marks: raw.marks ?? {}, sent: Array.isArray(raw.sent) ? raw.sent : [] };
  } catch {
    return { marks: {}, sent: [] };
  }
}

export function writeWebhookState(path: string, state: WebhookState) {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(state));
  renameSync(tmp, path); // atomic: a crash never leaves a half-written state
}

const SENT_KEEP = 2_000;

// Delivers incoming rows past each dir's mark, in order, each session to its own target URL (see webhookRouteFor).
// The mark advances only past rows that were delivered (or skipped as stale/duplicate/filtered chat), so a failed POST is
// retried next tick and a restart neither loses nor resends messages. Each target runs on its own: a failing
// endpoint stops only its sessions, the others keep going. `route` returns undefined to skip a session
// (no URL, or its target is backing off). `sent` dedups edits (INSERT OR REPLACE gives them a new rowid).
// Returns one entry per target that was attempted: true = all delivered, false = retry later.
export async function deliverPending(
  dirs: [string, string][], state: WebhookState,
  route: (session: string) => string | undefined,
  post: (target: string, p: Payload) => Promise<boolean>, now = Date.now(),
  optionsFor: (session: string, dir: string) => WebhookOptions = () => DEFAULT_WEBHOOK_OPTIONS,
): Promise<Record<string, boolean>> {
  const sent = new Set(state.sent);
  const byTarget = new Map<string, [string, string][]>();
  for (const [session, dir] of dirs) {
    const target = route(session);
    if (!target) continue;
    byTarget.set(target, [...byTarget.get(target) ?? [], [session, dir]]);
  }
  const deliverTarget = async (target: string, list: [string, string][]) => {
    for (const [session, dir] of list) {
      const path = join(dir, 'messages.db');
      if (!existsSync(path)) continue;
      const options = optionsFor(session, dir);
      const db = new Database(path, { readonly: true });
      let rows: Row[];
      try {
        if (state.marks[dir] === undefined) { state.marks[dir] = maxRowid(db); continue; }
        rows = incomingAfter(db, state.marks[dir], options.include_from_me);
      } finally {
        db.close();
      }
      if (!rows.length) continue;
      const contacts = readContacts(dir);
      for (const row of rows) {
        const key = `${dir}\0${row.chat_jid}\0${row.id}`;
        if (!sent.has(key) && now - new Date(row.timestamp).getTime() <= MAX_AGE_MS && chatAllowed(options, row.chat_jid)) {
          const payload = buildWebhookPayload(row, undefined, session);
          payload.sender_name = contacts.name(payload.sender) ?? '';
          if (!await post(target, payload)) return false;
          sent.add(key);
        }
        state.marks[dir] = row.rowid;
      }
    }
    return true;
  };
  const results: Record<string, boolean> = {};
  try {
    await Promise.all([...byTarget].map(async ([target, list]) => {
      results[target] = await deliverTarget(target, list).catch(error => {
        console.error(`Webhook ${maskWebhookUrl(target)} poll failed: ${error instanceof Error ? error.message : error}`);
        return false;
      });
    }));
    return results;
  } finally {
    state.sent = [...sent].slice(-SENT_KEEP);
  }
}

// true = delivered (or rejected for good with 4xx); false = retry later (network error, 5xx, 429).
async function postWebhook(url: string, payload: Payload): Promise<boolean> {
  const label = maskWebhookUrl(url); // never log the full URL: it may embed a secret
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(5_000),
    });
    if (res.ok) return true;
    console.error(`Webhook ${label} POST returned HTTP ${res.status}${res.status === 429 || res.status >= 500 ? ', will retry' : ', dropped'}`);
    return !(res.status === 429 || res.status >= 500);
  } catch (error) {
    console.error(`Webhook ${label} POST failed: ${error instanceof Error ? error.name : 'error'}, will retry`);
    return false;
  }
}

// Cheap change detector for a session's messages.db (+ WAL): a session whose db did not change since its
// last fully delivered tick is skipped without opening it, so idle sessions cost two stats per tick.
function dbStamp(dir: string) {
  return ['messages.db', 'messages.db-wal'].map(f => {
    try { const st = statSync(join(dir, f)); return `${st.mtimeMs}:${st.size}`; } catch { return '-'; }
  }).join('|');
}

export function describeRoutes(routes: Map<string, string>) {
  return [...routes].map(([session, url]) => `${session}->${maskWebhookUrl(url)}`).join(', ') || 'none';
}

// Polls each session's messages.db for new incoming rows and POSTs them to the session's webhook
// (<session dir>/webhook.json, else deprecated WEBHOOK_URL_<SESSION>, else WEBHOOK_URL). One timer for all
// sessions; the config is re-read every tick (mtime-cached), so changes made from the MCP apply without a
// restart. Also starts the `orca orchestration send` notifier when ORCA_NOTIFY_BOT is set.
export function startWebhook({ service = isServiceMode() } = {}) {
  loadLocalEnv();
  const bot = process.env.ORCA_NOTIFY_BOT;
  if (!notifyAllowed(process.env, service)) {
    console.error('Notifications left to the --service process (NOTIFY_ONLY_SERVICE=1)');
    return;
  }
  if (bot) startOrcaNotify(bot);
  // One sender per store dir; progress lives in the store so a restart or a takeover resumes where it stopped.
  const lockPath = join(storeDir, 'webhook.lock');
  const statePath = join(storeDir, 'webhook-state.json');
  let running = false;
  let holding = false;
  let lastRoutes = '';
  const backoffUntil = new Map<string, number>(); // per URL: one endpoint down never delays another
  const delivered = new Map<string, string>(); // dir -> dbStamp when everything up to it was delivered
  const tick = async () => {
    const routes = new Map<string, string>();
    const dirs = sessionDirs();
    for (const [session, dir] of dirs) {
      const route = webhookRouteFor(session, dir);
      if (route) routes.set(session, route.url);
    }
    const desc = describeRoutes(routes);
    if (desc !== lastRoutes) { lastRoutes = desc; console.error(`Webhook routes: ${desc}`); }
    if (!routes.size) return; // nothing configured: don't even take the lock
    if (!acquireLock(lockPath)) { holding = false; return; }
    if (!holding) { holding = true; console.error('Webhook sender: this process holds webhook.lock'); }
    const now = Date.now();
    const stamps = new Map<string, string>();
    const pending = dirs.filter(([session, dir]) => {
      const url = routes.get(session);
      if (!url || now < (backoffUntil.get(url) ?? 0)) return false;
      const stamp = dbStamp(dir);
      stamps.set(dir, stamp);
      return delivered.get(dir) !== stamp;
    });
    if (!pending.length) return;
    const state = readWebhookState(statePath);
    const results = await deliverPending(pending, state, s => routes.get(s), postWebhook, Date.now(), (_s, dir) => readWebhookOptions(dir));
    writeWebhookState(statePath, state);
    for (const [url, ok] of Object.entries(results)) {
      if (ok) backoffUntil.delete(url); else backoffUntil.set(url, Date.now() + 10_000);
    }
    for (const [session, dir] of pending) {
      if (results[routes.get(session)!]) delivered.set(dir, stamps.get(dir)!); else delivered.delete(dir);
    }
  };
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    tick()
      .catch(error => console.error(`Webhook poll failed: ${error instanceof Error ? error.message : error}`))
      .finally(() => { running = false; });
  }, POLL_MS);
  timer.unref();
  console.error(`Webhook sender started${service ? ' (service mode)' : ''}; per-session config in <session dir>/webhook.json`);
}

// Only the lock holder reads and sends. Progress lives in a shared marks file, so whichever
// MCP process takes the lock next resumes where the last successful send stopped.
function startOrcaNotify(bot: string) {
  const lockPath = join(storeDir, 'orca-notify.lock');
  const marksPath = join(storeDir, 'orca-notify-state.json');
  const sentPath = join(storeDir, 'orca-notify-sent.json');
  const chatsPath = join(storeDir, 'orca-notify-chats.json');
  const intervalSec = Number(process.env.ORCA_NOTIFY_INTERVAL_SEC) || 60;
  // ORCA_NOTIFY_CHAT_ID: one fixed Orca chat for everyone (legacy). Unset: one Orca chat per WhatsApp chat.
  const chatId = process.env.ORCA_NOTIFY_CHAT_ID || undefined;
  // Orca refuses a send into the chat it comes from, so an MCP running inside the target chat never notifies.
  if (chatId && chatId.toLowerCase() === (process.env.ORCA_AGENT_SESSION_ID ?? '').toLowerCase()) {
    console.error('Orca notify skipped: this MCP runs inside ORCA_NOTIFY_CHAT_ID; an MCP in another chat must send');
    return;
  }
  const wantChat = chatFilter();
  const wantSession = sessionFilter();
  const keep = (session: string, p: Payload) => wantSession(session) && wantChat(p);
  let flushing = false;
  let backoffUntil = 0;
  const flush = setInterval(() => {
    if (flushing || Date.now() < backoffUntil || !acquireLock(lockPath)) return;
    flushing = true;
    (async () => {
      const marks = readMarks(marksPath);
      const sent = new Set(readOrcaSent(sentPath));
      const items = collectSince(sessionDirs(), marks, keep).filter(p => !sent.has(orcaSentKey(p)));
      // Chats go one by one; each delivered chat is recorded at once, so a failure only resends the chats still pending.
      const chats = readOrcaChats(chatsPath);
      for (const group of groupByChat(items)) {
        const subject = orcaSubject(group);
        const key = orcaChatKey(group[0]);
        if (chatId) {
          if (!await sendToOrca(bot, chatId, group, subject)) return false;
        } else if (chats[key]) {
          if (!await sendToOrca(bot, chats[key], group, subject)) {
            delete chats[key]; // the chat may be gone: next tick opens a new one for this client
            writeFileSync(chatsPath, JSON.stringify(chats));
            return false;
          }
        } else {
          // First message of this WhatsApp chat: open a new Orca chat for it and remember its id.
          const before = await listOrcaChats(bot);
          if (!await sendToOrca(bot, 'new', group, subject)) return false;
          const id = before && newOrcaChatId(before.map(c => c.id), await listOrcaChats(bot) ?? [], subject);
          if (id) {
            chats[key] = id;
            writeFileSync(chatsPath, JSON.stringify(chats));
          } else {
            console.error(`Orca notify: could not tell which chat was opened for ${subject}; the next message from it may open another`);
          }
        }
        for (const p of group) sent.add(orcaSentKey(p));
        writeFileSync(sentPath, JSON.stringify([...sent].slice(-ORCA_SENT_KEEP)));
      }
      writeFileSync(marksPath, JSON.stringify(marks));
      return true;
    })()
      .catch(error => { console.error(`Orca notify failed: ${error instanceof Error ? error.message : error}`); return false; })
      .then(ok => {
        if (ok) return;
        // Marks stay put, so the next lock holder resends these messages.
        releaseLock(lockPath);
        backoffUntil = Date.now() + 5 * intervalSec * 1000;
      })
      .finally(() => { flushing = false; });
  }, intervalSec * 1000);
  flush.unref();
  console.error(`Orca notify enabled for bot ${bot} every ${intervalSec}s`);
}
