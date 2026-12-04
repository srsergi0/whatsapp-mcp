import { Database } from 'bun:sqlite';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { storeDir } from './bridge';
import { readContacts } from './contacts';
import { readSessionsRegistry } from './sessions';

const POLL_MS = 2_000;
const MAX_AGE_MS = 10 * 60 * 1000; // skip history-sync backfill of old messages

type Row = { rowid: number; id: string; chat_jid: string; sender: string | null; content: string | null; timestamp: string; media_type: string | null; chat_name: string | null };

export function buildWebhookPayload(row: Row, senderName?: string) {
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
  };
}

function sessionDirs(): string[] {
  return Object.values(readSessionsRegistry().sessions)
    .map(s => !s.dir || s.dir === '.' ? storeDir : join(storeDir, s.dir));
}

// Polls each session's messages.db for new incoming rows and POSTs them to WEBHOOK_URL.
export function startWebhook(url = process.env.WEBHOOK_URL) {
  if (!url) return;
  const lastRowid = new Map<string, number>();
  const sent = new Set<string>(); // INSERT OR REPLACE gives edited rows a new rowid
  const tick = async () => {
    for (const dir of sessionDirs()) {
      const path = join(dir, 'messages.db');
      if (!existsSync(path)) continue;
      const db = new Database(path, { readonly: true });
      let rows: Row[];
      try {
        if (!lastRowid.has(dir)) {
          lastRowid.set(dir, db.query<{ m: number | null }, []>('SELECT MAX(rowid) AS m FROM messages').get()?.m ?? 0);
          continue;
        }
        rows = db.query<Row, [number]>(`
          SELECT m.rowid, m.id, m.chat_jid, m.sender, m.content, m.timestamp, m.media_type, c.name AS chat_name
          FROM messages m LEFT JOIN chats c ON c.jid = m.chat_jid
          WHERE m.rowid > ? AND m.is_from_me = 0 ORDER BY m.rowid
        `).all(lastRowid.get(dir)!);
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
        const payload = buildWebhookPayload(row);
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
