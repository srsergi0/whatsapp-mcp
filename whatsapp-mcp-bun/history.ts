import { Database } from 'bun:sqlite';
import { join } from 'node:path';
import { createReadStream, existsSync, mkdirSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { z } from 'zod';
import { storeDir } from './bridge';
import { localShort, renderMessage } from './compact';

const historyPath = join(storeDir, 'messages.db');
const agentPath = join(storeDir, 'assistant.db');
export type ReadState = Map<string, string | undefined>;

function read<T>(operation: (db: Database) => T): T {
  const db = new Database(historyPath, { readonly: true });
  try {
    return operation(db);
  } finally {
    db.close();
  }
}

function newestIncoming(db: Database, chat: string): string | undefined {
  return db.query<{ id: string }, [string]>(`
    SELECT id FROM messages WHERE chat_jid = ? AND is_from_me = 0
    ORDER BY timestamp DESC, rowid DESC LIMIT 1
  `).get(chat)?.id;
}

function chatJid(chat: string): string {
  return /^\+?\d+$/.test(chat) ? `${chat.replace(/^\+/, '')}@s.whatsapp.net` : chat;
}

export function guardReply(seen: ReadState, chat: string) {
  const jid = chatJid(chat);
  if (seen.has(jid) && read(db => newestIncoming(db, jid)) !== seen.get(jid)) {
    throw new Error('Hay mensajes nuevos en el chat. Lee los mensajes antes de responder.');
  }
}

export function resolveMessageId(chat: string, shortId: string): string {
  const matches = read(db => db.query<{ id: string }, [string, string]>(
    'SELECT id FROM messages WHERE chat_jid = ? AND substr(id, -8) = ? LIMIT 2',
  ).all(chatJid(chat), shortId.slice(1)));
  if (matches.length !== 1) throw new Error('Usa el ID completo del mensaje.');
  return matches[0].id;
}

const messageQuery = z.object({
  chat_jid: z.string().min(1).optional(),
  query: z.string().optional(),
  limit: z.number().int().min(1).max(100).default(20),
  offset: z.number().int().min(0).default(0),
  format: z.enum(['compact', 'json']).default('compact'),
});

type Message = {
  id: string;
  chat_jid: string;
  sender: string;
  content: string | null;
  timestamp: string;
  is_from_me: number;
  media_type: string | null;
  filename: string | null;
};

function timestamp(value: string): number {
  return Date.parse(value.replace(/ [A-Z]{3,}$/, '')) / 1000;
}

export function createHistoryTools(seen: ReadState) {
  return {
    get_messages: {
      description: 'Read recent messages or search by text, in one chat or across all chats.',
      schema: messageQuery,
      run: ({ chat_jid, query, limit, offset, format }: z.infer<typeof messageQuery>) => {
        if (!existsSync(historyPath)) return { messages: [] };
        const jid = chat_jid ? chatJid(chat_jid) : null;
        const messages = read(db => db.transaction(() => {
          const rows = db.query<Message, [string | null, string | null, string, string, number, number]>(`
            SELECT id, chat_jid, sender, content, timestamp, is_from_me, media_type, filename
            FROM messages
            WHERE (? IS NULL OR chat_jid = ?) AND (? = '' OR instr(lower(content), lower(?)) > 0)
            ORDER BY timestamp DESC, rowid DESC LIMIT ? OFFSET ?
          `).all(jid, jid, query ?? '', query ?? '', limit, offset);
          // Read the snapshot in the same transaction as the transcript.
          if (jid && !query && offset === 0) {
            seen.set(jid, newestIncoming(db, jid));
          }
          return rows;
        })());
        if (format === 'json') return { messages };
        return messages.reverse().map(row => {
          const ts = timestamp(row.timestamp);
          return renderMessage({
            id: row.id, sender: row.sender, from_me: !!row.is_from_me, ts,
            type: row.media_type || 'text', text: row.content, media: { name: row.filename },
          }, { ids: true, maxChars: 350 }, Number.isFinite(ts) ? localShort : () => row.timestamp, chat_jid ? undefined : row.chat_jid);
        }).join('\n') || 'Sin mensajes.';
      },
    },
    inbox: {
      description: 'List recent chats, chats awaiting your reply or chats awaiting their reply.',
      schema: z.object({
        view: z.enum(['recent', 'needs_reply', 'follow_ups']).default('recent'),
        limit: z.number().int().min(1).max(100).default(20),
      }),
      run: ({ view, limit }: { view: string; limit: number }) => {
        if (!existsSync(historyPath)) return [];
        return read(db => db.query(`
          SELECT c.jid, c.name, m.timestamp, m.is_from_me,
                 substr(coalesce(m.content, ''), 1, 180) AS preview
          FROM chats c JOIN messages m ON m.rowid = (
            SELECT rowid FROM messages WHERE chat_jid = c.jid ORDER BY timestamp DESC, rowid DESC LIMIT 1
          )
          WHERE m.chat_jid NOT LIKE '%@newsletter' AND m.chat_jid <> 'status@broadcast'
            AND (? = 'recent' OR m.is_from_me = ?)
          ORDER BY m.timestamp DESC, m.rowid DESC LIMIT ?
        `).all(view, view === 'follow_ups' ? 1 : 0, limit));
      },
    },
    receipts: {
      description: 'Read delivered/read/played events captured by the bridge.',
      schema: z.object({
        chat_jid: z.string().optional(),
        message_id: z.string().optional(),
        limit: z.number().int().min(1).max(100).default(25),
      }),
      run: async ({ chat_jid, message_id, limit }: { chat_jid?: string; message_id?: string; limit: number }) => {
        const path = join(storeDir, 'events.jsonl');
        if (!existsSync(path)) return [];
        const rows = [];
        for await (const line of createInterface({ input: createReadStream(path), crlfDelay: Infinity })) {
          let event;
          try { event = JSON.parse(line); } catch { continue; }
          if (event.type !== 'receipt' || (chat_jid && event.chat_jid !== chat_jid)) continue;
          if (message_id && !event.message_ids?.includes(message_id)) continue;
          rows.push(event);
          if (rows.length > limit) rows.shift();
        }
        return rows.reverse();
      },
    },
    report: {
      description: 'Summarize local WhatsApp activity by day, hour, sender or media type.',
      schema: z.object({
        breakdown: z.enum(['day', 'hour', 'sender', 'media']),
        chat_jid: z.string().optional(),
        days: z.number().int().min(1).max(365).default(7),
        limit: z.number().int().min(1).max(100).default(20),
      }),
      run: ({ breakdown, chat_jid, days, limit }: {
        breakdown: 'day' | 'hour' | 'sender' | 'media'; chat_jid?: string; days: number; limit: number;
      }) => {
        if (!existsSync(historyPath)) return [];
        const field = {
          day: "strftime('%Y-%m-%d', timestamp, 'localtime')",
          hour: "strftime('%H:00', timestamp, 'localtime')",
          sender: 'sender',
          media: "coalesce(nullif(media_type, ''), 'text')",
        }[breakdown];
        return read(db => db.query(`
          SELECT ${field} AS bucket, count(*) AS messages,
                 sum(is_from_me) AS sent, sum(1 - is_from_me) AS received
          FROM messages
          WHERE julianday(timestamp) >= julianday('now', ?) AND (? IS NULL OR chat_jid = ?)
          GROUP BY bucket ORDER BY messages DESC, bucket LIMIT ?
        `).all(`-${days} days`, chat_jid ?? null, chat_jid ?? null, limit));
      },
    },
    chat_memory: {
      description: 'Read, save or remove persistent notes about a chat.',
      schema: z.discriminatedUnion('action', [
        z.object({ action: z.literal('get'), chat_jid: z.string().min(1) }),
        z.object({ action: z.literal('set'), chat_jid: z.string().min(1), note: z.string().min(1).max(4000) }),
        z.object({ action: z.literal('delete'), chat_jid: z.string().min(1) }),
      ]),
      run: (input: { action: string; chat_jid: string; note?: string }) => {
        mkdirSync(storeDir, { recursive: true, mode: 0o700 });
        const db = new Database(agentPath);
        try {
          db.run('CREATE TABLE IF NOT EXISTS chat_memory (chat_jid TEXT PRIMARY KEY, note TEXT NOT NULL)');
          if (input.action === 'set') {
            db.run('INSERT OR REPLACE INTO chat_memory VALUES (?, ?)', [input.chat_jid, input.note!]);
          } else if (input.action === 'delete') {
            db.run('DELETE FROM chat_memory WHERE chat_jid = ?', [input.chat_jid]);
          }
          return db.query('SELECT note FROM chat_memory WHERE chat_jid = ?').get(input.chat_jid) ?? { note: null };
        } finally {
          db.close();
        }
      },
    },
  };
}
