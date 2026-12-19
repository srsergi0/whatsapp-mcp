import { Database } from 'bun:sqlite';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { z } from 'zod';
import { storeDir } from './bridge';
import { localShort, renderMessage, shortId } from './compact';
import { fold, readContacts } from './contacts';
import { resolveChatRef } from './directory';
import { readReceipts } from './receipts';
import { resolveSessionStoreDir } from './sessions';

export type ReadState = Map<string, string | undefined>;

function historyPathFor(dir = storeDir): string {
  return join(dir, 'messages.db');
}

function agentPathFor(dir = storeDir): string {
  return join(dir, 'assistant.db');
}

function read<T>(operation: (db: Database) => T, dir = storeDir): T {
  const db = new Database(historyPathFor(dir), { readonly: true });
  try {
    return operation(db);
  } finally {
    db.close();
  }
}

const placeholders = (values: string[]) => values.map(() => '?').join(', ');

function newestIncoming(db: Database, chats: string[]): string | undefined {
  return db.query<{ id: string }, string[]>(`
    SELECT id FROM messages WHERE chat_jid IN (${placeholders(chats)}) AND is_from_me = 0
    ORDER BY julianday(timestamp) DESC, rowid DESC LIMIT 1
  `).get(...chats)?.id;
}

function chatJid(chat: string, dir = storeDir): string {
  const resolved = resolveChatRef(chat, dir);
  return /^\+?\d+$/.test(resolved) ? `${resolved.replace(/^\+/, '')}@s.whatsapp.net` : resolved;
}

function stateKey(sessionName: string, jid: string): string {
  return `${sessionName}\0${jid}`;
}

export function guardReply(seen: ReadState, chat: string, dir = storeDir, sessionName = 'default') {
  const jid = chatJid(chat, dir);
  const key = stateKey(sessionName, jid);
  if (seen.has(key) && existsSync(historyPathFor(dir)) && read(db => newestIncoming(db, readContacts(dir).samePerson(jid)), dir) !== seen.get(key)) {
    throw new Error('Hay mensajes nuevos en el chat. Lee los mensajes antes de responder.');
  }
}

function expandId(db: Database, value: string, chat?: string, dir = storeDir): string {
  if (/^#[a-z0-9]{17,}$/i.test(value)) return value.slice(1);
  if (!/^#?[a-z0-9]{5,16}$/i.test(value)) return value;
  const jids = chat ? readContacts(dir).samePerson(chatJid(chat, dir)) : [];
  const lookup = (sql: string, term: string) => db.query<{ id: string }, string[]>(
    'SELECT DISTINCT id FROM messages WHERE ' + sql + (jids.length ? ` AND chat_jid IN (${placeholders(jids)})` : '') + ' LIMIT 2',
  ).all(term, ...jids);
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

export function resolveMessageId(value: string, chat?: string, dir = storeDir): string {
  if (/^#[a-z0-9]{17,}$/i.test(value)) return value.slice(1);
  if (!/^#?[a-z0-9]{5,16}$/i.test(value)) return value;
  if (!existsSync(historyPathFor(dir))) {
    if (value.startsWith('#')) throw new Error('ID corto no encontrado en el historial.');
    return value;
  }
  return read(db => expandId(db, value, chat, dir), dir);
}

/** The chat that holds a message: the given one, or the other chat of the same person. */
export function chatOfMessage(id: string, chat: string, dir = storeDir): string {
  if (!existsSync(historyPathFor(dir))) return chat;
  const jids = readContacts(dir).samePerson(chatJid(chat, dir));
  const found = read(db => db.query<{ chat_jid: string }, string[]>(
    `SELECT chat_jid FROM messages WHERE id = ? AND chat_jid IN (${placeholders(jids)})`,
  ).all(id, ...jids), dir).map(row => row.chat_jid);
  return !found.length || found.includes(chat) ? chat : found[0];
}

const sessionOpt = z.string().trim().min(1).describe('Optional WhatsApp session name (defaults to active default session).').optional();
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
  media_type: z.string().trim().min(1).describe('image, video, audio, document, sticker, text, media (any attachment), or comma-separated (e.g. image,pdf).').optional(),
  filename: z.string().trim().min(1).optional(),
  limit: z.number().int().min(1).max(100).default(20),
  offset: z.number().int().min(0).default(0),
  max_chars: z.number().int().min(0).max(10_000).default(350).describe('Per compact message; 0 is full text.'),
  format: z.enum(['compact', 'json']).default('compact'),
  session: sessionOpt,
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

function resolveChat(db: Database, input: string, contacts: Contacts, dir = storeDir): string {
  const expanded = resolveChatRef(input, dir);
  if (expanded.includes('@')) return expanded;
  const chats = db.query<{ jid: string; name: string | null }, []>('SELECT jid, name FROM chats').all();
  if (/^\+?\d+$/.test(expanded)) {
    const jid = chatJid(expanded, dir);
    return chats.find(chat => chat.jid === jid)?.jid
      ?? chats.find(chat => contacts.canonical(chat.jid) === contacts.canonical(jid))?.jid
      ?? jid;
  }
  const key = fold(expanded);
  const searchable = chats.map(chat => ({ ...chat, name: contacts.name(chat.jid) ?? chat.name }));
  const exact = searchable.filter(chat => fold(chat.name) === key);
  const matches = exact.length ? exact : searchable.filter(chat => fold(chat.name).includes(key));
  if (matches.length === 1) return matches[0].jid;
  if (matches.length && new Set(matches.map(chat => contacts.canonical(chat.jid))).size === 1) {
    return matches.find(chat => chat.jid === contacts.canonical(chat.jid))?.jid ?? matches[0].jid;
  }
  if (!matches.length) throw new Error('Chat no encontrado. Usa su JID o busca en inbox.');
  throw new Error('Varios chats coinciden: ' + matches.slice(0, 6).map(chat => chat.name + ' ' + chat.jid).join(', '));
}

function knownSender(sender: string | null, chat: string): string {
  if (!sender) return '';
  if (chat.endsWith('@g.us') && (sender === chat || sender === chat.split('@')[0])) return '';
  return sender;
}

const MEDIA_TYPE_ALIASES: Record<string, string> = {
  image: 'image', img: 'image', photo: 'image', photos: 'image', foto: 'image', fotos: 'image', imagen: 'image', imagenes: 'image',
  video: 'video', videos: 'video', vid: 'video',
  audio: 'audio', audios: 'audio', voice: 'audio', voz: 'audio', nota: 'audio',
  document: 'document', documents: 'document', doc: 'document', documento: 'document', documentos: 'document', file: 'document', files: 'document', archivo: 'document', archivos: 'document',
  sticker: 'sticker', stickers: 'sticker', pegatina: 'sticker', pegatinas: 'sticker', calcomania: 'sticker', calcomanias: 'sticker', webp: 'sticker',
  text: 'text', texto: 'text',
};

const ANY_MEDIA_ALIASES = new Set(['media', 'any', 'all', 'attachment', 'attachments', 'adjunto', 'adjuntos', 'multimedia']);

export type MediaSqlFilter = {
  clauses: string[];
  values: (string | number)[];
};

export function buildMediaSqlFilter(mediaType?: string, filename?: string): MediaSqlFilter {
  const clauses: string[] = [];
  const values: (string | number)[] = [];

  const rawType = mediaType?.trim();
  if (rawType) {
    const parts = rawType.split(/[,|]+/).map(part => fold(part.trim())).filter(Boolean);
    if (parts.some(part => ANY_MEDIA_ALIASES.has(part))) {
      clauses.push("coalesce(m.media_type, '') != ''");
    } else if (parts.length) {
      const orClauses: string[] = [];
      for (const part of parts) {
        const canonical = MEDIA_TYPE_ALIASES[part];
        if (canonical) {
          orClauses.push("coalesce(nullif(lower(m.media_type), ''), 'text') = ?");
          values.push(canonical);
        } else {
          const ext = part.replace(/^\.+/, '');
          if (ext) {
            const token = /^[a-z0-9]{2,6}$/.test(ext) ? `.${ext}` : ext;
            orClauses.push('instr(fold_text(m.filename), ?) > 0');
            values.push(token);
          }
        }
      }
      if (orClauses.length === 1) clauses.push(orClauses[0]);
      else if (orClauses.length > 1) clauses.push(`(${orClauses.join(' OR ')})`);
    }
  }

  const rawFile = filename?.trim();
  if (rawFile) {
    const fileParts = rawFile.split(/[,|]+/).map(part => fold(part.trim())).filter(Boolean);
    if (fileParts.length === 1) {
      clauses.push('instr(fold_text(m.filename), ?) > 0');
      values.push(fileParts[0]);
    } else if (fileParts.length > 1) {
      clauses.push(`(${fileParts.map(() => 'instr(fold_text(m.filename), ?) > 0').join(' OR ')})`);
      values.push(...fileParts);
    }
  }

  return { clauses, values };
}

export function normalizeMediaFilters(mediaType?: string, filename?: string): { mediaType?: string; filenameFilters: string[] } {
  const filenameFilters: string[] = [];
  if (filename?.trim()) filenameFilters.push(fold(filename.trim()));

  const rawType = mediaType?.trim();
  if (!rawType) return { filenameFilters };

  const foldedType = fold(rawType);
  const canonical = MEDIA_TYPE_ALIASES[foldedType];
  if (canonical) return { mediaType: canonical, filenameFilters };

  const ext = foldedType.replace(/^\.+/, '');
  if (ext) {
    const token = /^[a-z0-9]{2,6}$/.test(ext) ? `.${ext}` : ext;
    if (!filenameFilters.some(f => f.includes(ext))) filenameFilters.push(token);
  }
  return { filenameFilters };
}

export type FindMediaInput = {
  chat_jid: string;
  filename?: string;
  media_type?: string;
  sender?: string;
  query?: string;
  after?: string;
  before?: string;
  limit?: number;
};

export function findMediaMessages(
  input: FindMediaInput,
  dir = storeDir,
): Array<{ id: string; chat_jid: string; filename: string; media_type: string }> {
  const dbPath = join(dir, 'messages.db');
  if (!existsSync(dbPath)) throw new Error('No hay historial local de mensajes.');
  const limit = Math.min(20, Math.max(1, Math.trunc(input.limit ?? 1)));
  if (input.after?.trim() && !isoDate.safeParse(input.after.trim()).success) {
    throw new Error('Usa una fecha ISO para after (ej. 2026-12-01).');
  }
  if (input.before?.trim() && !isoDate.safeParse(input.before.trim()).success) {
    throw new Error('Usa una fecha ISO para before (ej. 2026-12-02).');
  }
  const [afterTime, beforeTime] = [
    calendarBoundary(input.after?.trim() || undefined),
    calendarBoundary(input.before?.trim() || undefined, true),
  ];
  if (afterTime && beforeTime && afterTime >= beforeTime) throw new Error('Rango de fechas vacío.');

  const contacts = readContacts(dir);
  const db = new Database(dbPath, { readonly: true });
  try {
    const jid = resolveChat(db, input.chat_jid, contacts, dir);
    db.function('fold_text', { deterministic: true }, fold);
    db.function('sender_matches', { deterministic: true }, (stored: string | null, chat: string, mine: number, filter: string) => {
      if (fold(filter) === 'me' || fold(filter) === 'yo') return Number(!!mine);
      return Number(contacts.matches(knownSender(stored, chat), filter));
    });

    const jids = contacts.samePerson(jid);
    const filters: string[] = [`m.chat_jid IN (${placeholders(jids)})`, "coalesce(m.media_type, '') != ''"];
    const values: (string | number)[] = [...jids];
    const mediaSql = buildMediaSqlFilter(input.media_type, input.filename);
    filters.push(...mediaSql.clauses);
    values.push(...mediaSql.values);

    if (input.query?.trim()) {
      filters.push('instr(fold_text(m.content), ?) > 0');
      values.push(fold(input.query.trim()));
    }
    if (input.sender?.trim()) {
      filters.push('sender_matches(m.sender, m.chat_jid, m.is_from_me, ?) = 1');
      values.push(resolveChatRef(input.sender.trim(), dir));
    }
    if (afterTime) {
      filters.push('julianday(m.timestamp) >= julianday(?)');
      values.push(afterTime);
    }
    if (beforeTime) {
      filters.push('julianday(m.timestamp) < julianday(?)');
      values.push(beforeTime);
    }

    const rows = db.query<{ id: string; chat_jid: string; filename: string | null; media_type: string | null }, (string | number)[]>(`
      SELECT m.id, m.chat_jid, m.filename, m.media_type
      FROM messages m
      WHERE ${filters.join(' AND ')}
      ORDER BY julianday(m.timestamp) DESC, m.rowid DESC
      LIMIT ?
    `).all(...values, limit);

    if (!rows.length) {
      const hint = [input.filename, input.media_type].filter(Boolean).join('/');
      throw new Error(hint
        ? `No se encontró ningún adjunto (${hint}) en ese chat.`
        : 'No se encontró ningún adjunto en ese chat.');
    }
    return rows.map(row => ({ id: row.id, chat_jid: row.chat_jid, filename: row.filename ?? '', media_type: row.media_type ?? '' }));
  } finally {
    db.close();
  }
}

export function findLatestMediaMessage(
  input: Omit<FindMediaInput, 'limit'>,
  dir = storeDir,
): { id: string; chat_jid: string; filename: string; media_type: string } {
  return findMediaMessages({ ...input, limit: 1 }, dir)[0];
}

export function sanitizeOutputFilename(name: string): string {
  const normalized = name.trim().replaceAll('\\', '/');
  const base = normalized.split('/').filter(Boolean).pop() ?? '';
  const cleaned = base.replace(/[\x00-\x1f<>:"/\\|?*]/g, '_').trim().replace(/[. ]+$/, '');
  return cleaned && cleaned !== '.' && cleaned !== '..' ? cleaned : 'file';
}

function deduplicateFilename(dirPath: string, filename: string, usedPaths?: Set<string>): string {
  const initial = resolve(join(dirPath, filename));
  if (!usedPaths) return initial;
  const key = (p: string) => p.toLowerCase();
  if (!usedPaths.has(key(initial))) {
    usedPaths.add(key(initial));
    return initial;
  }
  const ext = extname(filename);
  const stem = ext ? filename.slice(0, -ext.length) : filename;
  for (let i = 2; i < 10_000; i++) {
    const candidate = resolve(join(dirPath, `${stem}_${i}${ext}`));
    if (!usedPaths.has(key(candidate))) {
      usedPaths.add(key(candidate));
      return candidate;
    }
  }
  return initial;
}

const SAVE_DIR_ALIASES: Record<string, string> = {
  downloads: 'Downloads',
  download: 'Downloads',
  descargas: 'Downloads',
  descarga: 'Downloads',
  desktop: 'Desktop',
  escritorio: 'Desktop',
  documents: 'Documents',
  documentos: 'Documents',
};

export function saveDownloadedMedia(
  sourcePath: string,
  filename: string,
  saveTo: string,
  homeDir = homedir(),
  usedPaths?: Set<string>,
): string {
  const raw = saveTo.trim();
  if (!raw) return sourcePath;

  const aliasFolder = SAVE_DIR_ALIASES[fold(raw)];
  let target: string;
  let forceDir = false;
  if (aliasFolder) {
    target = join(homeDir, aliasFolder);
    forceDir = true;
  } else if (raw === '~') {
    target = homeDir;
    forceDir = true;
  } else if (raw.startsWith('~/') || raw.startsWith('~\\')) {
    target = join(homeDir, raw.slice(2));
  } else {
    target = raw;
  }

  const trailingSep = raw.endsWith('/') || raw.endsWith('\\');
  const existsAsDir = existsSync(target) && statSync(target).isDirectory();
  const isDir = forceDir || trailingSep || existsAsDir || extname(basename(target)) === '';

  let destPath: string;
  if (isDir) {
    mkdirSync(target, { recursive: true });
    const safeName = sanitizeOutputFilename(filename || basename(sourcePath));
    destPath = deduplicateFilename(target, safeName, usedPaths);
  } else {
    mkdirSync(dirname(target), { recursive: true });
    destPath = usedPaths ? deduplicateFilename(dirname(target), basename(target), usedPaths) : target;
  }

  const absSource = resolve(sourcePath);
  const absDest = resolve(destPath);
  if (absSource !== absDest) copyFileSync(absSource, absDest);
  return absDest;
}

export function quoteFromHistory(input: { chat: string; id: string; sender: string; text: string }, dir = storeDir) {
  const contacts = readContacts(dir);
  const stored = existsSync(historyPathFor(dir)) ? read(db => {
    const chat = input.chat ? resolveChat(db, input.chat, contacts, dir) : null;
    const id = expandId(db, input.id, chat ?? undefined, dir);
    const rows = db.query<Pick<Message, 'id' | 'chat_jid' | 'sender' | 'content'>, [string, string | null, string | null]>(
      'SELECT id, chat_jid, sender, content FROM messages WHERE id = ? AND (? IS NULL OR chat_jid = ?) LIMIT 2',
    ).all(id, chat, chat);
    if (rows.length > 1) throw new Error('ID presente en varios chats. Indica el chat.');
    return rows[0];
  }, dir) : undefined;
  if (!stored) {
    if (input.chat && input.text && !input.id.startsWith('#') && (!input.chat.endsWith('@g.us') || input.sender)) {
      return { chat_jid: chatJid(input.chat, dir), quoted_message_id: input.id };
    }
    throw new Error('Mensaje citado no encontrado. Lee el historial del chat y usa su ID.');
  }
  const rawSender = knownSender(stored.sender, stored.chat_jid);
  const sender = rawSender.includes('@') ? rawSender : contacts.canonical(rawSender);
  const group = stored.chat_jid.endsWith('@g.us');
  const participant = sender.includes('@') ? sender : input.sender || (!group ? stored.chat_jid : '');
  if (!participant) throw new Error('El historial no identifica al remitente. Indica quoted_sender.');
  const text = stored.content || input.text;
  if (!text) throw new Error('El historial no contiene texto para citar este mensaje.');
  return { chat_jid: stored.chat_jid, quoted_message_id: stored.id, quoted_sender: participant, quoted_text: text };
}

function searchExcerpt(text: string | null, query: string | undefined, max: number): string | null {
  if (!text || !query || max <= 0 || text.length <= max) return text;
  const target = fold(query);
  const match = fold(text).indexOf(target);
  if (match < 0 || match + target.length <= max) return text;
  // Map the normalized match offset back to the original Unicode text.
  let offset = 0;
  let normalized = 0;
  for (const character of text) {
    if (normalized >= match) break;
    normalized += fold(character).length;
    offset += character.length;
  }
  const start = Math.max(0, offset - Math.floor(max / 3));
  const head = start ? '…' : '';
  const body = text.slice(start, start + Math.max(0, max - head.length));
  const clipped = start + body.length < text.length;
  return head + (clipped && body ? body.slice(0, -1) + '…' : body);
}

type Cursor = { row_key: number; sort_time: number | null };

export type MessageEnrichment = {
  reactions: Map<string, { pills: string[]; details: Array<{ sender: string; sender_name: string | null; emoji: string }> }>;
  quotes: Map<string, { id: string; from: string; text?: string }>;
};

export function loadMessageEnrichments(db: Database, rows: Array<{ id: string; chat_jid: string }>, contacts: Contacts): MessageEnrichment {
  const reactions: MessageEnrichment['reactions'] = new Map();
  const quotes: MessageEnrichment['quotes'] = new Map();
  if (!rows.length) return { reactions, quotes };

  const tables = new Set(
    db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('reactions', 'message_quotes')")
      .all().map(t => t.name),
  );
  const ids = [...new Set(rows.map(r => r.id))];
  const placeholders = ids.map(() => '?').join(',');

  if (tables.has('reactions')) {
    const raw = db.query<{ message_id: string; chat_jid: string; sender: string; emoji: string }, string[]>(
      `SELECT message_id, chat_jid, sender, emoji FROM reactions WHERE message_id IN (${placeholders}) ORDER BY timestamp ASC`,
    ).all(...ids);
    const byKey = new Map<string, Array<{ sender: string; sender_name: string | null; emoji: string }>>();
    for (const r of raw) {
      if (!r.emoji) continue;
      const k = `${r.chat_jid}\0${r.message_id}`;
      const list = byKey.get(k) ?? [];
      list.push({ sender: r.sender, sender_name: contacts.name(r.sender) ?? null, emoji: r.emoji });
      byKey.set(k, list);
    }
    for (const [k, details] of byKey) {
      const counts = new Map<string, number>();
      for (const d of details) counts.set(d.emoji, (counts.get(d.emoji) ?? 0) + 1);
      const pills = [...counts.entries()].map(([emoji, count]) => (count > 1 ? `${emoji}×${count}` : emoji));
      reactions.set(k, { pills, details });
    }
  }

  if (tables.has('message_quotes')) {
    const raw = db.query<{
      message_id: string;
      chat_jid: string;
      quoted_id: string;
      quoted_sender: string | null;
      quoted_text: string | null;
      parent_content: string | null;
      parent_media: string | null;
      parent_file: string | null;
      parent_sender: string | null;
    }, string[]>(`
      SELECT q.message_id, q.chat_jid, q.quoted_id, q.quoted_sender, q.quoted_text,
             p.content AS parent_content, p.media_type AS parent_media, p.filename AS parent_file, p.sender AS parent_sender
      FROM message_quotes q
      LEFT JOIN messages p ON p.id = q.quoted_id AND p.chat_jid = q.chat_jid
      WHERE q.message_id IN (${placeholders})
    `).all(...ids);
    for (const q of raw) {
      const k = `${q.chat_jid}\0${q.message_id}`;
      const authorRaw = knownSender(q.quoted_sender || q.parent_sender, q.chat_jid);
      const from = contacts.name(authorRaw) ?? (authorRaw || '?');
      const fallbackMedia = q.parent_media
        ? (q.parent_media === 'document' && q.parent_file ? `[doc ${q.parent_file}]` : `[${q.parent_media}]`)
        : undefined;
      const text = (q.quoted_text?.trim() || q.parent_content?.trim() || fallbackMedia) ?? undefined;
      quotes.set(k, { id: shortId(q.quoted_id), from, text });
    }
  }

  return { reactions, quotes };
}

export function createHistoryTools(seen: ReadState) {
  const cursors = new Map<string, Cursor>();
  return {
    get_messages: {
      description: 'Read/search history by chat, text, sender, date or file.',
      schema: messageQuery,
      run: (input: z.infer<typeof messageQuery>) => {
        const { chat_jid, query, sender, after, before, after_message_id, unseen_only, media_type, filename, limit, offset, max_chars, format, session } = input;
        if ((after_message_id || unseen_only) && !chat_jid) throw new Error('La lectura incremental requiere un chat.');
        const { session: sessName, dir } = resolveSessionStoreDir(session);
        if (!existsSync(historyPathFor(dir))) return format === 'json' ? { messages: [] } : 'Sin mensajes.';
        const contacts = readContacts(dir);
        const [afterTime, beforeTime] = [calendarBoundary(after), calendarBoundary(before, true)];
        if (afterTime && beforeTime && afterTime >= beforeTime) throw new Error('Rango de fechas vacío.');
        const { jid, rows, incremental, tracksCursor, enrichments } = read(db => db.transaction(() => {
          const jid = chat_jid ? resolveChat(db, chat_jid, contacts, dir) : null;
          const jids = jid ? contacts.samePerson(jid) : [];
          db.function('fold_text', { deterministic: true }, fold);
          db.function('sender_matches', { deterministic: true }, (stored: string | null, chat: string, mine: number, filter: string) => {
            if (fold(filter) === 'me' || fold(filter) === 'yo') return Number(!!mine);
            return Number(contacts.matches(knownSender(stored, chat), filter));
          });
          const filters: string[] = [];
          const cursorKey = jid ? stateKey(sessName, jid) : '';
          let anchor = jid && unseen_only ? cursors.get(cursorKey) : undefined;
          if (jid && after_message_id) {
            const messageId = expandId(db, after_message_id, jid, dir);
            anchor = db.query<Cursor, string[]>(
              `SELECT rowid AS row_key, julianday(timestamp) AS sort_time FROM messages WHERE chat_jid IN (${placeholders(jids)}) AND id = ?`,
            ).get(...jids, messageId) ?? undefined;
            if (!anchor || anchor.sort_time === null) throw new Error('No se encontró el mensaje de referencia.');
          }
          const values: (string | number)[] = [];
          const filterBy = (sql: string, value: string | null | undefined) => {
            if (value == null) return;
            filters.push(sql);
            values.push(value);
          };
          const mediaSql = buildMediaSqlFilter(media_type, filename);
          if (jid) {
            filters.push(`m.chat_jid IN (${placeholders(jids)})`);
            values.push(...jids);
          }
          filterBy('instr(fold_text(m.content), ?) > 0', query && fold(query));
          filterBy('sender_matches(m.sender, m.chat_jid, m.is_from_me, ?) = 1', sender ? resolveChatRef(sender, dir) : undefined);
          filterBy('julianday(m.timestamp) >= julianday(?)', afterTime);
          filterBy('julianday(m.timestamp) < julianday(?)', beforeTime);
          filters.push(...mediaSql.clauses);
          values.push(...mediaSql.values);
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
            if (newest?.sort_time != null) cursors.set(cursorKey, newest);
            if (!incremental || rows.length <= limit) seen.set(cursorKey, newestIncoming(db, jids));
          }
          const enrichments = loadMessageEnrichments(db, rows.slice(0, limit), contacts);
          return { jid, rows, incremental, tracksCursor, enrichments };
        })(), dir);
        const moreUnseen = rows.length > limit && incremental && unseen_only && tracksCursor;
        const next = rows.length > limit && !moreUnseen ? offset + limit : undefined;
        const messages = rows.slice(0, limit).map(({ row_key, sort_time, ...row }) => {
          const key = `${row.chat_jid}\0${row.id}`;
          const react = enrichments.reactions.get(key);
          const quote = enrichments.quotes.get(key);
          return {
            ...row,
            short_id: shortId(row.id),
            chat_name: contacts.name(row.chat_jid) ?? row.chat_name,
            sender_name: contacts.name(knownSender(row.sender, row.chat_jid)) ?? null,
            ...(quote ? { quoted: quote } : {}),
            ...(react ? { reactions: react.details } : {}),
          };
        });
        if (format === 'json') return { messages, next_offset: next, more_unseen: moreUnseen || undefined };
        const groups = new Map<string, string[]>();
        for (const row of incremental ? messages : messages.reverse()) {
          let group = groups.get(row.chat_jid);
          if (!group) {
            group = row.chat_jid === chat_jid ? [] : [row.chat_name ? row.chat_name + ' (' + row.chat_jid + ')' : row.chat_jid];
            groups.set(row.chat_jid, group);
          }
          const ts = timestamp(row.timestamp);
          const key = `${row.chat_jid}\0${row.id}`;
          const excerpt = searchExcerpt(row.content, query, max_chars);
          group.push(renderMessage({
            id: row.id, sender: knownSender(row.sender, row.chat_jid) || undefined,
            sender_name: row.sender_name, from_me: !!row.is_from_me, ts,
            type: row.media_type || 'text',
            text: excerpt,
            caption: row.media_type ? excerpt : undefined,
            media: { name: row.filename },
            quoted: enrichments.quotes.get(key),
            reactions: enrichments.reactions.get(key)?.pills,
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
        session: sessionOpt,
      }),
      run: ({ view, limit, format, session }: { view: string; limit: number; format: string; session?: string }) => {
        const { dir } = resolveSessionStoreDir(session);
        if (!existsSync(historyPathFor(dir))) return format === 'json' ? [] : 'Sin chats.';
        const contacts = readContacts(dir);
        const rows = read(db => db.query<{ jid: string; name: string | null; timestamp: string; is_from_me: number; preview: string }, [string, number, number]>(`
          SELECT c.jid, c.name, m.timestamp, m.is_from_me,
                 substr(coalesce(m.content, ''), 1, 180) AS preview
          FROM chats c JOIN messages m ON m.rowid = (
            SELECT rowid FROM messages WHERE chat_jid = c.jid ORDER BY timestamp DESC, rowid DESC LIMIT 1
          )
          WHERE m.chat_jid NOT LIKE '%@newsletter' AND m.chat_jid <> 'status@broadcast'
            AND (? = 'recent' OR m.is_from_me = ?)
          ORDER BY m.timestamp DESC, m.rowid DESC LIMIT ?
        `).all(view, view === 'follow_ups' ? 1 : 0, limit), dir)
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
      description: 'Latest delivery/read/play status per reader and message.',
      schema: z.object({
        chat_jid: z.string().optional(),
        message_id: z.string().optional(),
        limit: z.number().int().min(1).max(100).default(25),
        detail: z.boolean().default(false),
        session: sessionOpt,
      }),
      run: async ({ chat_jid, message_id, limit, detail, session }: {
        chat_jid?: string; message_id?: string; limit: number; detail: boolean; session?: string;
      }) => {
        const { dir } = resolveSessionStoreDir(session);
        const chat = chat_jid ? chatJid(chat_jid, dir) : undefined;
        const id = message_id ? resolveMessageId(message_id, chat, dir) : undefined;
        const result = await readReceipts(chat, id, limit, detail, dir);
        return detail || result.length ? result : 'Sin recibos registrados.';
      },
    },
    report: {
      description: 'Summarize local WhatsApp activity by day, hour, sender or media type.',
      schema: z.object({
        breakdown: z.enum(['day', 'hour', 'sender', 'media']),
        chat_jid: z.string().optional(),
        days: z.number().int().min(1).max(365).default(7),
        limit: z.number().int().min(1).max(100).default(20),
        session: sessionOpt,
      }),
      run: ({ breakdown, chat_jid, days, limit, session }: {
        breakdown: 'day' | 'hour' | 'sender' | 'media'; chat_jid?: string; days: number; limit: number; session?: string;
      }) => {
        const { dir } = resolveSessionStoreDir(session);
        if (!existsSync(historyPathFor(dir))) return { total: 0, rows: [] };
        const contacts = readContacts(dir);
        const field = {
          day: "strftime('%Y-%m-%d', timestamp, 'localtime')",
          hour: "strftime('%H:00', timestamp, 'localtime')",
          sender: "CASE WHEN is_from_me = 1 THEN 'me' ELSE canonical_sender(sender, chat_jid) END",
          media: "coalesce(nullif(media_type, ''), 'text')",
        }[breakdown];
        type Bucket = { bucket: string; messages: number; sent: number; received: number; total: number };
        const data = read(db => {
          const jid = chat_jid ? resolveChat(db, chat_jid, contacts, dir) : null;
          if (breakdown === 'sender') {
            db.function('canonical_sender', { deterministic: true }, (sender: string | null, chat: string) =>
              contacts.canonical(knownSender(sender, chat)) || '?');
          }
          return db.query<Bucket, [string, string | null, string | null, number]>(`
            SELECT ${field} AS bucket, count(*) AS messages,
                   sum(is_from_me) AS sent, sum(1 - is_from_me) AS received,
                   sum(count(*)) OVER () AS total
            FROM messages
            WHERE julianday(timestamp) >= julianday('now', ?) AND (? IS NULL OR chat_jid = ?)
            GROUP BY bucket ORDER BY messages DESC, bucket LIMIT ?
          `).all(`-${days} days`, jid, jid, limit);
        }, dir);
        return { total: data[0]?.total ?? 0, rows: data.map(({ total, ...row }) => ({
          ...row, ...(breakdown === 'sender' && contacts.name(row.bucket) ? { name: contacts.name(row.bucket) } : {}),
        })) };
      },
    },
    chat_memory: {
      description: 'Read, save or remove persistent notes about a chat.',
      schema: z.discriminatedUnion('action', [
        z.object({ action: z.literal('get'), chat_jid: z.string().min(1), session: sessionOpt }),
        z.object({ action: z.literal('set'), chat_jid: z.string().min(1), note: z.string().min(1).max(4000), session: sessionOpt }),
        z.object({ action: z.literal('delete'), chat_jid: z.string().min(1), session: sessionOpt }),
      ]),
      run: (input: { action: string; chat_jid: string; note?: string; session?: string }) => {
        const { dir } = resolveSessionStoreDir(input.session);
        const key = resolveChatRef(input.chat_jid, dir);
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        const db = new Database(agentPathFor(dir));
        try {
          db.run('CREATE TABLE IF NOT EXISTS chat_memory (chat_jid TEXT PRIMARY KEY, note TEXT NOT NULL)');
          if (input.action === 'set') {
            db.run('INSERT OR REPLACE INTO chat_memory VALUES (?, ?)', [key, input.note!]);
            return 'Nota guardada.';
          } else if (input.action === 'delete') {
            const result = db.run('DELETE FROM chat_memory WHERE chat_jid = ?', [key]);
            return result.changes ? 'Nota eliminada.' : 'Sin nota.';
          }
          return db.query('SELECT note FROM chat_memory WHERE chat_jid = ?').get(key) ?? { note: null };
        } finally {
          db.close();
        }
      },
    },
  };
}
