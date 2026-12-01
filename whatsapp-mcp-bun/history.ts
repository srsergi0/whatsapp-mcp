import { Database } from 'bun:sqlite';
import { join } from 'node:path';
import { createReadStream, existsSync, mkdirSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { z } from 'zod';
import { storeDir } from './bridge';
import { localShort, renderMessage, shortId } from './compact';
import { fold, readContacts } from './contacts';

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
    ORDER BY julianday(timestamp) DESC, rowid DESC LIMIT 1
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

function expandId(db: Database, value: string, chat?: string): string {
  if (/^#[a-z0-9]{17,}$/i.test(value)) return value.slice(1);
  if (!/^#?[a-z0-9]{5,16}$/i.test(value)) return value;
  const jid = chat ? chatJid(chat) : null;
  const lookup = (sql: string, term: string) => db.query<{ id: string }, [string, string | null, string | null]>(
    'SELECT DISTINCT id FROM messages WHERE ' + sql + ' AND (? IS NULL OR chat_jid = ?) LIMIT 2',
  ).all(term, jid, jid);
  const suffix = value.replace(/^#/, '');
  if (!value.startsWith('#') && lookup('id = ?', value).length) return value;
  const rows = suffix.length === 8
    ? lookup('substr(id, -8) = ? COLLATE NOCASE', suffix)
    : lookup('id LIKE ?', '%' + suffix);
  if (rows.length > 1) throw new Error('ID ambiguo. Usa más caracteres o el ID completo.');
  if (rows.length) return rows[0].id;
  if (value.startsWith('#')) throw new Error('ID corto no encontrado en el historial.');
  return value;
}

export function resolveMessageId(value: string, chat?: string): string {
  if (/^#[a-z0-9]{17,}$/i.test(value)) return value.slice(1);
  if (!/^#?[a-z0-9]{5,16}$/i.test(value)) return value;
  if (!existsSync(historyPath)) {
    if (value.startsWith('#')) throw new Error('ID corto no encontrado en el historial.');
    return value;
  }
  return read(db => expandId(db, value, chat));
}

const isoDate = z.union([z.iso.date(), z.iso.datetime({ offset: true })]);
const dateBoundary = z.string().refine(value => isoDate.safeParse(value).success, 'Use an ISO date or timestamp.');
const messageQuery = z.object({
  chat_jid: z.string().trim().min(1).describe('Chat name, phone or JID.').optional(),
  query: z.string().trim().min(1).optional(),
  sender: z.string().trim().min(1).describe('Name, phone, JID or me.').optional(),
  after: dateBoundary.optional(),
  before: dateBoundary.describe('Date inclusive; timestamp exclusive.').optional(),
  after_message_id: z.string().min(1).describe('Full or #short ID; requires a chat.').optional(),
  unseen_only: z.boolean().default(false).describe('Read newer messages since this client last read the chat.'),
  media_type: z.string().trim().min(1).describe('Media type or text.').optional(),
  filename: z.string().trim().min(1).optional(),
  limit: z.number().int().min(1).max(100).default(20),
  offset: z.number().int().min(0).default(0),
  max_chars: z.number().int().min(0).max(10_000).default(350).describe('Per compact message; 0 is full text.'),
  format: z.enum(['compact', 'json']).default('compact'),
});

type Message = {
  id: string;
  chat_jid: string;
  chat_name: string | null;
  row_key: number;
  sort_time: number | null;
  sender: string | null;
  content: string | null;
  timestamp: string;
  is_from_me: number;
  media_type: string | null;
  filename: string | null;
};

function timestamp(value: string): number {
  return Date.parse(value.replace(/ [A-Z]{3,}$/, '')) / 1000;
}

type Contacts = ReturnType<typeof readContacts>;

function calendarBoundary(value: string | undefined, nextDay = false): string | null {
  if (!value) return null;
  if (value.includes('T')) return new Date(value).toISOString();
  const date = new Date(value + 'T00:00:00');
  if (nextDay) date.setDate(date.getDate() + 1);
  return date.toISOString();
}

function resolveChat(db: Database, input: string, contacts: Contacts): string {
  if (input.includes('@')) return input;
  const chats = db.query<{ jid: string; name: string | null }, []>('SELECT jid, name FROM chats').all();
  if (/^\+?\d+$/.test(input)) {
    const jid = chatJid(input);
    return chats.find(chat => chat.jid === jid)?.jid
      ?? chats.find(chat => contacts.canonical(chat.jid) === contacts.canonical(jid))?.jid
      ?? jid;
  }
  const key = fold(input);
  const searchable = chats.map(chat => ({ ...chat, name: contacts.name(chat.jid) ?? chat.name }));
  const exact = searchable.filter(chat => fold(chat.name) === key);
  const matches = exact.length ? exact : searchable.filter(chat => fold(chat.name).includes(key));
  if (matches.length === 1) return matches[0].jid;
  if (!matches.length) throw new Error('Chat no encontrado. Usa su JID o busca en inbox.');
  throw new Error('Varios chats coinciden: ' + matches.slice(0, 6).map(chat => chat.name + ' ' + chat.jid).join(', '));
}

function knownSender(sender: string | null, chat: string): string {
  if (!sender) return '';
  if (chat.endsWith('@g.us') && (sender === chat || sender === chat.split('@')[0])) return '';
  return sender;
}

type Cursor = { row_key: number; sort_time: number | null };

export function createHistoryTools(seen: ReadState) {
  const cursors = new Map<string, Cursor>();
  return {
    get_messages: {
      description: 'Read/search history by chat, text, sender, date or file.',
      schema: messageQuery,
      run: (input: z.infer<typeof messageQuery>) => {
        const { chat_jid, query, sender, after, before, after_message_id, unseen_only, media_type, filename, limit, offset, max_chars, format } = input;
        if ((after_message_id || unseen_only) && !chat_jid) throw new Error('La lectura incremental requiere un chat.');
        if (!existsSync(historyPath)) return format === 'json' ? { messages: [] } : 'Sin mensajes.';
        const contacts = readContacts();
        const [afterTime, beforeTime] = [calendarBoundary(after), calendarBoundary(before, true)];
        if (afterTime && beforeTime && afterTime >= beforeTime) throw new Error('Rango de fechas vacío.');
        const { jid, rows, incremental, tracksCursor } = read(db => db.transaction(() => {
          const jid = chat_jid ? resolveChat(db, chat_jid, contacts) : null;
          db.function('fold_text', { deterministic: true }, fold);
          db.function('sender_matches', { deterministic: true }, (stored: string | null, chat: string, mine: number, filter: string) => {
            if (fold(filter) === 'me' || fold(filter) === 'yo') return Number(!!mine);
            return Number(contacts.matches(knownSender(stored, chat), filter));
          });
          const filters: string[] = [];
          let anchor = jid && unseen_only ? cursors.get(jid) : undefined;
          if (jid && after_message_id) {
            const messageId = expandId(db, after_message_id, jid);
            anchor = db.query<Cursor, [string, string]>(
              'SELECT rowid AS row_key, julianday(timestamp) AS sort_time FROM messages WHERE chat_jid = ? AND id = ?',
            ).get(jid, messageId) ?? undefined;
            if (!anchor || anchor.sort_time === null) throw new Error('No se encontró el mensaje de referencia.');
          }
          const values: (string | number)[] = [];
          const filterBy = (sql: string, value: string | null | undefined) => {
            if (value == null) return;
            filters.push(sql);
            values.push(value);
          };
          filterBy('m.chat_jid = ?', jid);
          filterBy('instr(fold_text(m.content), ?) > 0', query && fold(query));
          filterBy('sender_matches(m.sender, m.chat_jid, m.is_from_me, ?) = 1', sender);
          filterBy('julianday(m.timestamp) >= julianday(?)', afterTime);
          filterBy('julianday(m.timestamp) < julianday(?)', beforeTime);
          filterBy("coalesce(nullif(m.media_type, ''), 'text') = ?", media_type?.toLowerCase());
          filterBy('instr(fold_text(m.filename), ?) > 0', filename && fold(filename));
          const unfiltered = !!jid && filters.length === 1;
          if (anchor?.sort_time != null) {
            filters.push('(julianday(m.timestamp), m.rowid) > (?, ?)');
            values.push(anchor.sort_time, anchor.row_key);
          }
          const incremental = anchor?.sort_time != null;
          const direction = incremental ? 'ASC' : 'DESC';
          const rows = db.query<Message, (string | number)[]>(`
            SELECT m.id, m.chat_jid, c.name AS chat_name, m.sender, m.content,
                   m.rowid AS row_key, julianday(m.timestamp) AS sort_time,
                   m.timestamp, m.is_from_me, m.media_type, m.filename
            FROM messages m LEFT JOIN chats c ON c.jid = m.chat_jid
            ${filters.length ? 'WHERE ' + filters.join(' AND ') : ''}
            ORDER BY sort_time ${direction}, m.rowid ${direction} LIMIT ? OFFSET ?
          `).all(...values, limit + 1, offset);
          const tracksCursor = unfiltered && offset === 0 && !after_message_id;
          if (jid && tracksCursor) {
            const newest = incremental ? rows[Math.min(rows.length, limit) - 1] : rows[0];
            if (newest?.sort_time != null) cursors.set(jid, newest);
            if (!incremental || rows.length <= limit) seen.set(jid, newestIncoming(db, jid));
          }
          return { jid, rows, incremental, tracksCursor };
        })());
        const moreUnseen = rows.length > limit && incremental && unseen_only && tracksCursor;
        const next = rows.length > limit && !moreUnseen ? offset + limit : undefined;
        const messages = rows.slice(0, limit).map(({ row_key, sort_time, ...row }) => ({
          ...row,
          short_id: shortId(row.id),
          chat_name: contacts.name(row.chat_jid) ?? row.chat_name,
          sender_name: contacts.name(knownSender(row.sender, row.chat_jid)) ?? null,
        }));
        if (format === 'json') return { messages, next_offset: next, more_unseen: moreUnseen || undefined };
        const groups = new Map<string, string[]>();
        for (const row of incremental ? messages : messages.reverse()) {
          let group = groups.get(row.chat_jid);
          if (!group) {
            group = jid === chat_jid ? [] : [row.chat_name ? row.chat_name + ' (' + row.chat_jid + ')' : row.chat_jid];
            groups.set(row.chat_jid, group);
          }
          const ts = timestamp(row.timestamp);
          group.push(renderMessage({
            id: row.id, sender: knownSender(row.sender, row.chat_jid) || undefined,
            sender_name: row.sender_name, from_me: !!row.is_from_me, ts,
            type: row.media_type || 'text', text: row.content, media: { name: row.filename },
          }, { ids: true, maxChars: max_chars }, Number.isFinite(ts) ? localShort : () => row.timestamp));
        }
        const transcript = [...groups.values()].flat().join('\n');
        if (!transcript) return incremental ? 'Sin mensajes nuevos.' : 'Sin mensajes.';
        if (moreUnseen) return transcript + '\nMás: unseen_only=true';
        return next === undefined ? transcript : transcript + '\nnext_offset=' + next;
      },
    },
    inbox: {
      description: 'List recent chats, chats awaiting your reply or chats awaiting their reply.',
      schema: z.object({
        view: z.enum(['recent', 'needs_reply', 'follow_ups']).default('recent'),
        limit: z.number().int().min(1).max(100).default(20),
        format: z.enum(['compact', 'json']).default('compact'),
      }),
      run: ({ view, limit, format }: { view: string; limit: number; format: string }) => {
        if (!existsSync(historyPath)) return format === 'json' ? [] : 'Sin chats.';
        const contacts = readContacts();
        const rows = read(db => db.query<{ jid: string; name: string | null; timestamp: string; is_from_me: number; preview: string }, [string, number, number]>(`
          SELECT c.jid, c.name, m.timestamp, m.is_from_me,
                 substr(coalesce(m.content, ''), 1, 180) AS preview
          FROM chats c JOIN messages m ON m.rowid = (
            SELECT rowid FROM messages WHERE chat_jid = c.jid ORDER BY timestamp DESC, rowid DESC LIMIT 1
          )
          WHERE m.chat_jid NOT LIKE '%@newsletter' AND m.chat_jid <> 'status@broadcast'
            AND (? = 'recent' OR m.is_from_me = ?)
          ORDER BY m.timestamp DESC, m.rowid DESC LIMIT ?
        `).all(view, view === 'follow_ups' ? 1 : 0, limit))
          .map(row => ({ ...row, name: contacts.name(row.jid) ?? row.name }));
        if (format === 'json') return rows;
        return rows.map(row => {
          const ts = timestamp(row.timestamp);
          const when = Number.isFinite(ts) ? localShort(ts) : row.timestamp;
          const chat = row.name && row.name !== row.jid ? row.name + ' (' + row.jid + ')' : row.jid;
          const preview = row.preview.replace(/\s+/g, ' ').trim();
          return when + ' ' + chat + ' · ' + (row.is_from_me ? 'me: ' : '') + (preview || '[media]');
        }).join('\n') || 'Sin chats.';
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
        const id = message_id ? resolveMessageId(message_id, chat_jid) : undefined;
        const path = join(storeDir, 'events.jsonl');
        if (!existsSync(path)) return [];
        const rows = [];
        for await (const line of createInterface({ input: createReadStream(path), crlfDelay: Infinity })) {
          let event;
          try { event = JSON.parse(line); } catch { continue; }
          if (event.type !== 'receipt' || (chat_jid && event.chat_jid !== chat_jid)) continue;
          if (id && !event.message_ids?.includes(id)) continue;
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
