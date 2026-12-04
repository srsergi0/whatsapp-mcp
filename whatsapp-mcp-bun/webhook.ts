import { Database } from 'bun:sqlite';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { storeDir } from './bridge';
import { readContacts } from './contacts';
import { readSessionsRegistry } from './sessions';

const POLL_MS = 2_000;
const MAX_AGE_MS = 10 * 60 * 1000; // skip history-sync backfill of old messages

type Row = { rowid: number; id: string; chat_jid: string; sender: string | null; content: string | null; timestamp: string; media_type: string | null; chat_name: string | null };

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

// Returns false on failure, e.g. Orca refuses a send from the very chat it targets.
async function sendToOrca(bot: string, chatId: string | undefined, items: Payload[]): Promise<boolean> {
  const orca = Bun.which('orca');
  if (!orca) { console.error('Orca notify skipped: orca not found on PATH'); return false; }
  const proc = Bun.spawn([orca, 'orchestration', 'send', '--to', `bot:${bot}`, ...(chatId ? ['--chat', chatId] : []),
    '--type', 'handoff', '--subject', `WhatsApp: ${items.length} mensajes nuevos`, '--body-file', '-'], {
    stdin: new TextEncoder().encode(buildOrcaBody(items)),
    stdout: 'pipe', // never inherit: our stdout is the MCP stdio channel
    stderr: 'pipe',
  });
  const timer = setTimeout(() => proc.kill(), 30_000);
  const [code, err] = await Promise.all([proc.exited, new Response(proc.stderr).text(), new Response(proc.stdout).text()]);
  clearTimeout(timer);
  if (code !== 0) console.error(`Orca notify failed (exit ${code}): ${err.trim().slice(0, 300)}`);
  return code === 0;
}

function sessionDirs(): [string, string][] {
  return Object.entries(readSessionsRegistry().sessions)
    .map(([name, s]) => [name, !s.dir || s.dir === '.' ? storeDir : join(storeDir, s.dir)]);
}

function maxRowid(db: Database) {
  return db.query<{ m: number | null }, []>('SELECT MAX(rowid) AS m FROM messages').get()?.m ?? 0;
}

function incomingAfter(db: Database, rowid: number) {
  return db.query<Row, [number]>(`
    SELECT m.rowid, m.id, m.chat_jid, m.sender, m.content, m.timestamp, m.media_type, c.name AS chat_name
    FROM messages m LEFT JOIN chats c ON c.jid = m.chat_jid
    WHERE m.rowid > ? AND m.is_from_me = 0 ORDER BY m.rowid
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

// Polls each session's messages.db for new incoming rows; POSTs them to WEBHOOK_URL
// and/or batches them into an `orca orchestration send` to bot ORCA_NOTIFY_BOT.
export function startWebhook() {
  loadLocalEnv();
  const url = process.env.WEBHOOK_URL;
  const bot = process.env.ORCA_NOTIFY_BOT;
  if (bot) startOrcaNotify(bot);
  if (!url) return;
  const lastRowid = new Map<string, number>();
  const sent = new Set<string>(); // INSERT OR REPLACE gives edited rows a new rowid
  const tick = async () => {
    for (const [session, dir] of sessionDirs()) {
      const path = join(dir, 'messages.db');
      if (!existsSync(path)) continue;
      const db = new Database(path, { readonly: true });
      let rows: Row[];
      try {
        if (!lastRowid.has(dir)) {
          lastRowid.set(dir, maxRowid(db));
          continue;
        }
        rows = incomingAfter(db, lastRowid.get(dir)!);
      } finally {
        db.close();
      }
      if (!rows.length) continue;
      lastRowid.set(dir, rows[rows.length - 1].rowid);
      const contacts = readContacts(dir);
      for (const row of rows) {
        const key = `${dir}\0${row.chat_jid}\0${row.id}`;
        if (sent.has(key) || Date.now() - new Date(row.timestamp).getTime() > MAX_AGE_MS) continue;
        sent.add(key);
        if (sent.size > 10_000) sent.delete(sent.values().next().value!);
        const payload = buildWebhookPayload(row, undefined, session);
        payload.sender_name = contacts.name(payload.sender) ?? '';
        // Never log the URL: it may embed a secret.
        await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(5_000),
        }).catch(error => console.error(`Webhook POST failed: ${error instanceof Error ? error.name : 'error'}`));
      }
    }
  };
  let running = false;
  const timer = setInterval(() => {
    if (running) return;
    running = true;
    tick().catch(error => console.error(`Webhook poll failed: ${error instanceof Error ? error.message : error}`))
      .finally(() => { running = false; });
  }, POLL_MS);
  timer.unref();
  console.error('Webhook enabled for new incoming messages');
}

// Only the lock holder reads and sends. Progress lives in a shared marks file, so whichever
// MCP process takes the lock next resumes where the last successful send stopped.
function startOrcaNotify(bot: string) {
  const lockPath = join(storeDir, 'orca-notify.lock');
  const marksPath = join(storeDir, 'orca-notify-state.json');
  const intervalSec = Number(process.env.ORCA_NOTIFY_INTERVAL_SEC) || 60;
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
      const items = collectSince(sessionDirs(), marks, keep);
      if (items.length && !await sendToOrca(bot, chatId, items)) return false;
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
