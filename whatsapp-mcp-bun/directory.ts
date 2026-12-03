import { Database } from 'bun:sqlite';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { bridge, storeDir as defaultStoreDir } from './bridge';
import { localShort } from './compact';
import { bareJid, fold, readContactDirectory } from './contacts';
import { resolveSessionStoreDir } from './sessions';

const JOINED_GROUPS_TTL_MS = 60_000;
const SHORT_ID_MIN_LEN = 8;

type RawJoinedGroup = {
  jid: string;
  name?: string;
  participant_count?: number;
  owner_jid?: string;
  owner_pn?: string;
  created?: string;
  [key: string]: unknown;
};

type ChatActivity = {
  name: string | null;
  lastActive: number;
  lastReply: number;
};

type MatchInfo = {
  matched: boolean;
  tier: number;
  exact: boolean;
  primaryExact?: boolean;
};

export type SearchGroupsInput = {
  query?: string;
  limit?: number;
  offset?: number;
  include_all?: boolean;
  format?: 'compact' | 'json';
};

export type SearchContactsInput = {
  query?: string;
  limit?: number;
  offset?: number;
  format?: 'compact' | 'json';
};

export type DirectoryDeps = {
  storeDir?: string;
  session?: string;
  fetchJoinedGroups?: () => Promise<RawJoinedGroup[]>;
  now?: () => number;
};

const knownGroupJids = new Set<string>();
const knownContactJids = new Set<string>();
const joinedGroupsCacheByDir = new Map<string, { fetchedAt: number; groups: RawJoinedGroup[] }>();

export function clearDirectoryCache() {
  knownGroupJids.clear();
  knownContactJids.clear();
  joinedGroupsCacheByDir.clear();
}

export function rememberGroupJids(jids: Iterable<string>) {
  for (const raw of jids) {
    const jid = bareJid(raw);
    if (jid.endsWith('@g.us')) knownGroupJids.add(jid);
  }
}

export function rememberContactJids(jids: Iterable<string>) {
  for (const raw of jids) {
    const jid = bareJid(raw);
    if (jid.endsWith('@s.whatsapp.net') || jid.endsWith('@lid')) knownContactJids.add(jid);
  }
}

function normalizeRawGroup(item: unknown): RawJoinedGroup | null {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  const obj = item as Record<string, unknown>;
  const jid = typeof obj.jid === 'string' ? bareJid(obj.jid.trim()) : '';
  if (!jid || !jid.endsWith('@g.us')) return null;
  return {
    ...obj,
    jid,
    name: typeof obj.name === 'string' ? obj.name.trim() : '',
  };
}

export function cacheJoinedGroups(items: unknown, now = Date.now(), dir = defaultStoreDir): RawJoinedGroup[] {
  const list = Array.isArray(items)
    ? items.map(normalizeRawGroup).filter((g): g is RawJoinedGroup => g !== null)
    : [];
  joinedGroupsCacheByDir.set(dir, { fetchedAt: now, groups: list });
  rememberGroupJids(list.map(g => g.jid));
  return list;
}

function jdToEpoch(jd: number | null): number {
  if (jd == null || !Number.isFinite(jd)) return 0;
  const sec = (jd - 2440587.5) * 86400;
  return Number.isFinite(sec) && sec > 0 ? sec : 0;
}

function parseTimestamp(value: string | null | undefined): number {
  if (!value) return 0;
  const ms = Date.parse(value.replace(/ [A-Z]{3,}$/, ''));
  if (!Number.isFinite(ms) || ms <= 0) return 0;
  return ms / 1000;
}

function readLocalActivity(dir: string) {
  const historyPath = join(dir, 'messages.db');
  const chats = new Map<string, ChatActivity>();
  if (!existsSync(historyPath)) return chats;

  const db = new Database(historyPath, { readonly: true });
  try {
    const chatRows = db.query<{
      jid: string;
      name: string | null;
      last_message_time: string | null;
      chat_jd: number | null;
    }, []>(`
      SELECT jid, name, last_message_time, julianday(last_message_time) AS chat_jd
      FROM chats
    `).all();

    for (const row of chatRows) {
      const jid = bareJid(row.jid);
      const ts = jdToEpoch(row.chat_jd) || parseTimestamp(row.last_message_time);
      const name = row.name?.trim() || null;
      const prev = chats.get(jid);
      if (!prev) {
        chats.set(jid, { name, lastActive: ts, lastReply: 0 });
      } else {
        prev.lastActive = Math.max(prev.lastActive, ts);
        if (!prev.name && name) prev.name = name;
      }
    }

    const msgRows = db.query<{
      chat_jid: string;
      last_jd: number | null;
      reply_jd: number | null;
    }, []>(`
      SELECT chat_jid,
             MAX(julianday(timestamp)) AS last_jd,
             MAX(CASE WHEN is_from_me = 1 THEN julianday(timestamp) END) AS reply_jd
      FROM messages
      GROUP BY chat_jid
    `).all();

    for (const row of msgRows) {
      const jid = bareJid(row.chat_jid);
      const lastTs = jdToEpoch(row.last_jd);
      const replyTs = jdToEpoch(row.reply_jd);
      const prev = chats.get(jid);
      if (!prev) {
        chats.set(jid, { name: null, lastActive: lastTs, lastReply: replyTs });
      } else {
        prev.lastActive = Math.max(prev.lastActive, lastTs);
        prev.lastReply = Math.max(prev.lastReply, replyTs);
      }
    }
  } finally {
    db.close();
  }

  return chats;
}

function uniqueSuffix(user: string, prefix: '#g' | '#c', peers: string[]): string {
  const lowerUser = user.toLowerCase();
  for (let len = SHORT_ID_MIN_LEN; len <= user.length; len += 2) {
    const suffix = lowerUser.slice(-len);
    const conflict = peers.some(peer => peer !== lowerUser && peer.endsWith(suffix));
    if (!conflict) return `${prefix}${user.slice(-len)}`;
  }
  return `${prefix}${user}`;
}

export function compactGroupId(jid: string, allGroupJids?: Iterable<string>): string {
  const clean = bareJid(jid);
  if (!clean.endsWith('@g.us')) return clean;
  const user = clean.slice(0, -'@g.us'.length);
  if (!allGroupJids) return `#g${user.slice(-SHORT_ID_MIN_LEN)}`;
  const peers: string[] = [];
  for (const other of allGroupJids) {
    const c = bareJid(other);
    if (c.endsWith('@g.us')) peers.push(c.slice(0, -'@g.us'.length).toLowerCase());
  }
  return uniqueSuffix(user, '#g', peers);
}

export function compactContactId(jid: string, allLidJids?: Iterable<string>): string {
  const clean = bareJid(jid);
  if (clean.endsWith('@s.whatsapp.net')) return clean.slice(0, -'@s.whatsapp.net'.length);
  if (!clean.endsWith('@lid')) return clean;
  const user = clean.slice(0, -'@lid'.length);
  if (!allLidJids) return `#c${user.slice(-SHORT_ID_MIN_LEN)}`;
  const peers: string[] = [];
  for (const other of allLidJids) {
    const c = bareJid(other);
    if (c.endsWith('@lid')) peers.push(c.slice(0, -'@lid'.length).toLowerCase());
  }
  return uniqueSuffix(user, '#c', peers);
}

export function resolveChatRef(value: string, dir = defaultStoreDir): string {
  const trimmed = value.trim();
  const groupMatch = /^#g([a-z0-9-]+)$/i.exec(trimmed);
  if (groupMatch) {
    const suffix = groupMatch[1].toLowerCase();
    const candidates = new Set<string>();
    for (const jid of knownGroupJids) {
      const user = jid.slice(0, -'@g.us'.length).toLowerCase();
      if (user.endsWith(suffix)) candidates.add(jid);
    }
    const historyPath = join(dir, 'messages.db');
    if (existsSync(historyPath)) {
      const db = new Database(historyPath, { readonly: true });
      try {
        const rows = db.query<{ jid: string }, [string]>(
          "SELECT jid FROM chats WHERE jid LIKE ? COLLATE NOCASE",
        ).all(`%${suffix}@g.us`);
        for (const row of rows) {
          const jid = bareJid(row.jid);
          if (jid.endsWith('@g.us') && jid.slice(0, -'@g.us'.length).toLowerCase().endsWith(suffix)) {
            candidates.add(jid);
          }
        }
      } finally {
        db.close();
      }
    }
    if (candidates.size === 1) return [...candidates][0];
    if (candidates.size > 1) throw new Error('ID de grupo ambiguo. Usa más caracteres o el JID completo.');
    throw new Error('ID de grupo no encontrado. Busca primero con search_groups.');
  }

  const contactMatch = /^#c([a-z0-9-]+)$/i.exec(trimmed);
  if (contactMatch) {
    const suffix = contactMatch[1].toLowerCase();
    const directory = readContactDirectory(dir);
    const candidates = new Set<string>();
    const consider = (raw: string) => {
      const clean = bareJid(raw);
      if (!clean.endsWith('@lid') && !clean.endsWith('@s.whatsapp.net')) return;
      const user = clean.split('@')[0].toLowerCase();
      if (user.endsWith(suffix)) candidates.add(directory.canonical(clean));
    };
    for (const jid of knownContactJids) consider(jid);
    for (const record of directory.records) consider(record.jid);
    for (const [lid] of directory.aliases) consider(lid);
    const historyPath = join(dir, 'messages.db');
    if (existsSync(historyPath)) {
      const db = new Database(historyPath, { readonly: true });
      try {
        const rows = db.query<{ jid: string }, [string, string]>(
          "SELECT jid FROM chats WHERE jid LIKE ? COLLATE NOCASE OR jid LIKE ? COLLATE NOCASE",
        ).all(`%${suffix}@lid`, `%${suffix}@s.whatsapp.net`);
        for (const row of rows) consider(row.jid);
      } finally {
        db.close();
      }
    }
    if (candidates.size === 1) return [...candidates][0];
    if (candidates.size > 1) throw new Error('ID de contacto ambiguo. Usa más caracteres o el JID completo.');
    throw new Error('ID de contacto no encontrado. Busca primero con search_contacts.');
  }

  return value;
}

function matchCandidate(query: string | undefined, names: string[], ids: string[]): MatchInfo {
  const raw = query?.trim() ?? '';
  if (!raw) return { matched: true, tier: 0, exact: false };

  const foldedQuery = fold(raw);
  const foldedNames = names.map(fold).filter(Boolean);
  const lowerIds = ids.map(id => id.toLowerCase()).filter(Boolean);

  if (raw.startsWith('#g') || raw.startsWith('#c') || raw.includes('@')) {
    const needle = raw.toLowerCase();
    const exactId = lowerIds.some(id => id === needle);
    const partialId = exactId || lowerIds.some(id => id.includes(needle) || id.endsWith(needle.replace(/^#[gc]/, '')));
    if (partialId) return { matched: true, tier: 0, exact: exactId };
  }

  const phoneLike = /^[+\d\s\-()]+$/.test(raw);
  const digits = raw.replace(/\D/g, '');
  if (phoneLike && digits.length >= 2) {
    const exactPhone = lowerIds.some(id => id.split('@')[0] === digits);
    const matchPhone = exactPhone || lowerIds.some(id => id.split('@')[0].includes(digits));
    if (matchPhone) return { matched: true, tier: 0, exact: exactPhone };
  }

  const terms = foldedQuery.split(/\s+/).filter(Boolean);
  if (!terms.length) return { matched: true, tier: 0, exact: false };

  const primaryExact = foldedNames.length > 0 && foldedNames[0] === foldedQuery;
  const exact = primaryExact || foldedNames.some(name => name === foldedQuery);
  if (exact) return { matched: true, tier: 0, exact: true, primaryExact };

  // Check if any single name has word-start matches for every term
  for (const name of foldedNames) {
    const words = name.split(/[^a-z0-9]+/).filter(Boolean);
    if (terms.every(term => words.some(word => word.startsWith(term)))) {
      return { matched: true, tier: 0, exact: false };
    }
  }

  // Check across all names + IDs for word-start / exact ID match
  const combinedWords = [
    ...foldedNames.flatMap(name => name.split(/[^a-z0-9]+/).filter(Boolean)),
    ...lowerIds.map(id => id.split('@')[0]),
  ];
  if (terms.every(term => combinedWords.some(word => word.startsWith(term)))) {
    return { matched: true, tier: 0, exact: false };
  }

  // Fallback: substring match across all names + IDs
  const haystack = `${foldedNames.join(' ')} ${lowerIds.join(' ')}`;
  if (terms.every(term => haystack.includes(term))) {
    return { matched: true, tier: 1, exact: false };
  }

  return { matched: false, tier: 2, exact: false };
}

function formatFooter(offset: number, shown: number, total: number): string | null {
  const nextOffset = offset + shown < total ? offset + shown : undefined;
  if (offset === 0 && nextOffset === undefined) return null;
  const range = `${offset + 1}-${offset + shown}/${total}`;
  return nextOffset !== undefined ? `${range} · next_offset=${nextOffset}` : range;
}

async function defaultFetchJoinedGroups(session?: string, dir = defaultStoreDir): Promise<RawJoinedGroup[]> {
  const payload = session
    ? { session, action: 'get_joined_groups', params: {} }
    : { action: 'get_joined_groups', params: {} };
  const result = await bridge('action', payload);
  return cacheJoinedGroups(result.data, Date.now(), dir);
}

type GroupEntry = {
  jid: string;
  name: string;
  lastActive: number;
  lastReply: number;
  raw?: RawJoinedGroup;
};

function buildShortIdMap(jids: Iterable<string>, domain: '@g.us' | '@lid', prefix: '#g' | '#c'): Map<string, string> {
  const users: Array<{ jid: string; user: string; lower: string }> = [];
  for (const raw of jids) {
    const clean = bareJid(raw);
    if (!clean.endsWith(domain)) continue;
    const user = clean.slice(0, -domain.length);
    users.push({ jid: clean, user, lower: user.toLowerCase() });
  }
  const counts = new Map<string, number>();
  for (const item of users) {
    const key = item.lower.slice(-SHORT_ID_MIN_LEN);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const result = new Map<string, string>();
  for (const item of users) {
    const base = item.lower.slice(-SHORT_ID_MIN_LEN);
    if ((counts.get(base) ?? 0) <= 1) {
      result.set(item.jid, `${prefix}${item.user.slice(-SHORT_ID_MIN_LEN)}`);
    } else {
      const peers = users.filter(u => u.lower.endsWith(base)).map(u => u.lower);
      result.set(item.jid, uniqueSuffix(item.user, prefix, peers));
    }
  }
  return result;
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function rankAndSliceGroups(
  entries: GroupEntry[],
  query: string | undefined,
  limit: number,
  offset: number,
) {
  const allGroupJids = entries.map(e => e.jid);
  rememberGroupJids(allGroupJids);
  const shortIds = buildShortIdMap(allGroupJids, '@g.us', '#g');

  const matched = entries
    .map(entry => {
      const id = shortIds.get(entry.jid) ?? compactGroupId(entry.jid);
      const match = matchCandidate(query, [entry.name], [entry.jid, id]);
      return { entry, id, match, sortKey: fold(entry.name || id) };
    })
    .filter(item => item.match.matched)
    .sort((a, b) =>
      a.match.tier - b.match.tier
      || b.entry.lastActive - a.entry.lastActive
      || b.entry.lastReply - a.entry.lastReply
      || Number(b.match.exact) - Number(a.match.exact)
      || compareText(a.sortKey, b.sortKey),
    );

  const total = matched.length;
  const page = matched.slice(offset, offset + limit);
  const nextOffset = offset + page.length < total ? offset + page.length : undefined;
  return { total, page, nextOffset };
}

function renderGroupsCompact(
  page: Array<{ entry: GroupEntry; id: string }>,
  offset: number,
  total: number,
): string {
  if (!page.length) return 'Sin grupos.';
  const lines = page.map(({ entry, id }) => {
    const label = entry.name ? `${entry.name} (${id})` : id;
    return entry.lastActive > 0 ? `${label} · ${localShort(entry.lastActive)}` : label;
  });
  const footer = formatFooter(offset, page.length, total);
  if (footer) lines.push(footer);
  return lines.join('\n');
}

export function formatJoinedGroups(
  rawData: unknown,
  args: { query?: unknown; limit?: unknown; offset?: unknown },
  detail: boolean,
  dir = defaultStoreDir,
) {
  const groups = cacheJoinedGroups(rawData, Date.now(), dir);
  const activity = readLocalActivity(dir);
  const entries: GroupEntry[] = groups.map(group => {
    const local = activity.get(group.jid);
    const name = group.name || local?.name || '';
    return {
      jid: group.jid,
      name,
      lastActive: local?.lastActive ?? 0,
      lastReply: local?.lastReply ?? 0,
      raw: group,
    };
  });

  const query = typeof args.query === 'string' ? args.query : '';
  const limit = Math.min(100, Math.max(1, typeof args.limit === 'number' ? Math.trunc(args.limit) : 10));
  const offset = Math.max(0, typeof args.offset === 'number' ? Math.trunc(args.offset) : 0);

  const { total, page, nextOffset } = rankAndSliceGroups(entries, query, limit, offset);
  if (detail) {
    return {
      groups: page.map(({ entry, id }) => ({
        id,
        ...entry.raw,
        ...(entry.lastActive > 0 ? { last_active: new Date(entry.lastActive * 1000).toISOString() } : {}),
      })),
      total,
      ...(nextOffset !== undefined ? { next_offset: nextOffset } : {}),
    };
  }
  return renderGroupsCompact(page, offset, total);
}

export async function searchGroups(input: SearchGroupsInput, deps: DirectoryDeps = {}) {
  const dir = deps.storeDir ?? defaultStoreDir;
  const now = deps.now ?? Date.now;
  const fetcher = deps.fetchJoinedGroups ?? (() => defaultFetchJoinedGroups(deps.session, dir));
  const query = input.query?.trim() ?? '';
  const limit = Math.min(50, Math.max(1, input.limit ?? 10));
  const offset = Math.max(0, input.offset ?? 0);
  const format = input.format ?? 'compact';
  const includeAll = input.include_all ?? false;

  const activity = readLocalActivity(dir);
  const byJid = new Map<string, GroupEntry>();
  for (const [jid, info] of activity) {
    if (!jid.endsWith('@g.us')) continue;
    const name = info.name && info.name !== jid ? info.name : '';
    byJid.set(jid, { jid, name, lastActive: info.lastActive, lastReply: info.lastReply });
  }

  const mergeRemote = (remote: RawJoinedGroup[]) => {
    for (const group of remote) {
      const existing = byJid.get(group.jid);
      if (existing) {
        if (group.name) existing.name = group.name;
        existing.raw = group;
      } else {
        byJid.set(group.jid, {
          jid: group.jid,
          name: group.name || '',
          lastActive: 0,
          lastReply: 0,
          raw: group,
        });
      }
    }
  };

  const cached = joinedGroupsCacheByDir.get(dir);
  const cacheWarm = Boolean(cached && (now() - cached.fetchedAt) < JOINED_GROUPS_TTL_MS);
  if (cacheWarm) mergeRemote(cached!.groups);

  const localSnapshot = rankAndSliceGroups([...byJid.values()], query, limit, offset);
  const needsRemote = !cacheWarm && (includeAll || byJid.size === 0 || (query.length > 0 && localSnapshot.total === 0));

  if (needsRemote) {
    try {
      const remote = await fetcher();
      cacheJoinedGroups(remote, now(), dir);
      mergeRemote(remote);
    } catch {
      // Bridge offline: fall back gracefully to local messages.db groups
    }
  }

  const { total, page, nextOffset } = needsRemote
    ? rankAndSliceGroups([...byJid.values()], query, limit, offset)
    : localSnapshot;

  if (format === 'json') {
    return {
      groups: page.map(({ entry, id }) => ({
        id,
        jid: entry.jid,
        name: entry.name || id,
        ...(entry.lastActive > 0 ? { last_active: new Date(entry.lastActive * 1000).toISOString() } : {}),
      })),
      total,
      ...(nextOffset !== undefined ? { next_offset: nextOffset } : {}),
    };
  }
  return renderGroupsCompact(page, offset, total);
}

type ContactEntry = {
  jid: string;
  name: string;
  names: string[];
  nameQuality: number;
  lastActive: number;
  lastReply: number;
};

function collectLocalGroups(dir: string): GroupEntry[] {
  const activity = readLocalActivity(dir);
  const byJid = new Map<string, GroupEntry>();
  for (const [jid, info] of activity) {
    if (!jid.endsWith('@g.us')) continue;
    const name = info.name && info.name !== jid ? info.name : '';
    byJid.set(jid, { jid, name, lastActive: info.lastActive, lastReply: info.lastReply });
  }
  const cached = joinedGroupsCacheByDir.get(dir);
  if (cached) {
    for (const group of cached.groups) {
      const existing = byJid.get(group.jid);
      if (existing) {
        if (group.name) existing.name = group.name;
        existing.raw = group;
      } else {
        byJid.set(group.jid, { jid: group.jid, name: group.name || '', lastActive: 0, lastReply: 0, raw: group });
      }
    }
  }
  return [...byJid.values()];
}

function collectContacts(dir: string): ContactEntry[] {
  const directory = readContactDirectory(dir);
  const activity = readLocalActivity(dir);
  const byJid = new Map<string, ContactEntry>();

  for (const record of directory.records) {
    byJid.set(record.jid, {
      jid: record.jid,
      name: record.names[0] ?? '',
      names: [...record.names],
      nameQuality: record.nameQuality,
      lastActive: 0,
      lastReply: 0,
    });
  }

  for (const [rawJid, info] of activity) {
    if (!rawJid.endsWith('@s.whatsapp.net') && !rawJid.endsWith('@lid')) continue;
    const jid = directory.canonical(rawJid);
    const chatName = info.name && info.name !== rawJid && info.name !== jid ? info.name : '';
    const existing = byJid.get(jid);
    if (existing) {
      existing.lastActive = Math.max(existing.lastActive, info.lastActive);
      existing.lastReply = Math.max(existing.lastReply, info.lastReply);
      if (chatName && !existing.names.includes(chatName)) {
        existing.names.push(chatName);
        if (!existing.name) existing.name = chatName;
      }
    } else {
      byJid.set(jid, {
        jid,
        name: chatName,
        names: chatName ? [chatName] : [],
        nameQuality: chatName ? 2 : 3,
        lastActive: info.lastActive,
        lastReply: info.lastReply,
      });
    }
  }
  return [...byJid.values()];
}

export type TargetKind = 'contact' | 'group' | 'any';

/**
 * Resolves a JID, phone number, #g/#c short ID, or unambiguous contact/group name
 * into a WhatsApp JID or normalized phone number in a single step.
 * Refuses safely with a compact candidate list if multiple matches exist.
 */
function resolveTargetLocal(value: string, kind: TargetKind = 'any', dir = defaultStoreDir): { jid: string; exact: boolean } {
  const trimmed = value.trim();
  if (!trimmed) return { jid: trimmed, exact: true };
  if (trimmed.includes('@')) return { jid: trimmed, exact: true };
  if (/^#[gc][a-z0-9-]+$/i.test(trimmed)) return { jid: resolveChatRef(trimmed, dir), exact: true };
  if (/^[+\d\s\-()]+$/.test(trimmed)) {
    const digits = trimmed.replace(/\D/g, '');
    if (digits.length >= 6) return { jid: digits, exact: true };
  }

  type Candidate = { jid: string; id: string; name: string; tier: number; exact: boolean; primaryExact: boolean; lastActive: number; lastReply: number; quality: number };
  const candidates: Candidate[] = [];

  if (kind === 'group' || kind === 'any') {
    const groups = collectLocalGroups(dir);
    const shortIds = buildShortIdMap(groups.map(g => g.jid), '@g.us', '#g');
    rememberGroupJids(groups.map(g => g.jid));
    for (const entry of groups) {
      const id = shortIds.get(entry.jid) ?? compactGroupId(entry.jid);
      const match = matchCandidate(trimmed, [entry.name], [entry.jid, id]);
      if (match.matched) {
        candidates.push({
          jid: entry.jid,
          id,
          name: entry.name || id,
          tier: match.tier,
          exact: match.exact,
          primaryExact: !!match.primaryExact,
          lastActive: entry.lastActive,
          lastReply: entry.lastReply,
          quality: 0,
        });
      }
    }
  }

  if (kind === 'contact' || kind === 'any') {
    const contacts = collectContacts(dir);
    const lidShortIds = buildShortIdMap(contacts.map(c => c.jid), '@lid', '#c');
    rememberContactJids(contacts.map(c => c.jid));
    for (const entry of contacts) {
      const id = lidShortIds.get(entry.jid) ?? compactContactId(entry.jid);
      const match = matchCandidate(trimmed, entry.names, [entry.jid, id]);
      if (match.matched) {
        candidates.push({
          jid: entry.jid,
          id,
          name: entry.name || id,
          tier: match.tier,
          exact: match.exact,
          primaryExact: !!match.primaryExact,
          lastActive: entry.lastActive,
          lastReply: entry.lastReply,
          quality: entry.nameQuality,
        });
      }
    }
  }

  candidates.sort((a, b) =>
    a.tier - b.tier
    || b.lastActive - a.lastActive
    || b.lastReply - a.lastReply
    || Number(b.primaryExact) - Number(a.primaryExact)
    || Number(b.exact) - Number(a.exact)
    || a.quality - b.quality
    || compareText(fold(a.name), fold(b.name)),
  );

  const primaryExact = candidates.filter(c => c.primaryExact);
  if (primaryExact.length === 1) return { jid: primaryExact[0].jid, exact: true };

  const exact = candidates.filter(c => c.exact);
  if (exact.length === 1) return { jid: exact[0].jid, exact: false };

  const tier0 = candidates.filter(c => c.tier === 0);
  if (tier0.length === 1) return { jid: tier0[0].jid, exact: false };

  const label = kind === 'contact' ? 'contactos' : kind === 'group' ? 'grupos' : 'chats';
  const list = (tier0.length ? tier0 : candidates).slice(0, 5)
    .map(c => c.name !== c.id ? `${c.name} (${c.id})` : c.id)
    .join(', ');

  if (tier0.length > 1) {
    throw new Error(`Varios ${label} coinciden con "${trimmed}": ${list}. Indica el ID o teléfono.`);
  }
  if (candidates.length > 0) {
    throw new Error(`Sin coincidencia directa para "${trimmed}". ¿Quisiste decir: ${list}?`);
  }
  const hint = kind === 'contact' ? 'search_contacts' : kind === 'group' ? 'search_groups' : 'search_groups o search_contacts';
  throw new Error(`No se encontró "${trimmed}". Usa ${hint}.`);
}

export function resolveTargetRef(value: string, kind: TargetKind = 'any', dir = defaultStoreDir): string {
  return resolveTargetLocal(value, kind, dir).jid;
}

export async function resolveTargetRefAsync(
  value: string,
  kind: TargetKind = 'any',
  deps: DirectoryDeps = {},
): Promise<string> {
  const dir = deps.storeDir ?? defaultStoreDir;
  const now = deps.now ?? Date.now;
  const refreshRemoteGroups = async () => {
    const cached = joinedGroupsCacheByDir.get(dir);
    const cacheWarm = Boolean(cached && (now() - cached.fetchedAt) < JOINED_GROUPS_TTL_MS);
    if (cacheWarm) return false;
    const fetcher = deps.fetchJoinedGroups ?? (() => defaultFetchJoinedGroups(deps.session, dir));
    try {
      const remote = await fetcher();
      cacheJoinedGroups(remote, now(), dir);
      return true;
    } catch {
      return false;
    }
  };

  try {
    const local = resolveTargetLocal(value, kind, dir);
    if (!local.exact && kind !== 'contact' && await refreshRemoteGroups()) {
      return resolveTargetLocal(value, kind, dir).jid;
    }
    return local.jid;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const notFound = msg.startsWith('No se encontró') || msg.startsWith('ID de grupo no encontrado') || msg.startsWith('Sin coincidencia directa');
    if (!notFound || kind === 'contact') throw err;
    if (!await refreshRemoteGroups()) throw err;
    return resolveTargetLocal(value, kind, dir).jid;
  }
}

export function searchContacts(input: SearchContactsInput, deps: Pick<DirectoryDeps, 'storeDir'> = {}) {
  const dir = deps.storeDir ?? defaultStoreDir;
  const query = input.query?.trim() ?? '';
  const limit = Math.min(50, Math.max(1, input.limit ?? 10));
  const offset = Math.max(0, input.offset ?? 0);
  const format = input.format ?? 'compact';

  const entries = collectContacts(dir);
  const lidShortIds = buildShortIdMap(entries.map(e => e.jid), '@lid', '#c');
  rememberContactJids(entries.map(e => e.jid));

  const matched = entries
    .map(entry => {
      const id = lidShortIds.get(entry.jid) ?? compactContactId(entry.jid);
      const match = matchCandidate(query, entry.names, [entry.jid, id]);
      return { entry, id, match, sortKey: fold(entry.name || id) };
    })
    .filter(item => item.match.matched)
    .sort((a, b) =>
      a.match.tier - b.match.tier
      || b.entry.lastActive - a.entry.lastActive
      || b.entry.lastReply - a.entry.lastReply
      || Number(b.match.exact) - Number(a.match.exact)
      || a.entry.nameQuality - b.entry.nameQuality
      || compareText(a.sortKey, b.sortKey),
    );

  const total = matched.length;
  const page = matched.slice(offset, offset + limit);
  const nextOffset = offset + page.length < total ? offset + page.length : undefined;

  if (format === 'json') {
    return {
      contacts: page.map(({ entry, id }) => ({
        id,
        jid: entry.jid,
        ...(entry.name ? { name: entry.name } : {}),
        ...(entry.lastActive > 0 ? { last_active: new Date(entry.lastActive * 1000).toISOString() } : {}),
      })),
      total,
      ...(nextOffset !== undefined ? { next_offset: nextOffset } : {}),
    };
  }

  if (!page.length) return 'Sin contactos.';
  const lines = page.map(({ entry, id }) => {
    const label = entry.name && entry.name !== id ? `${entry.name} (${id})` : id;
    return entry.lastActive > 0 ? `${label} · ${localShort(entry.lastActive)}` : label;
  });
  const footer = formatFooter(offset, page.length, total);
  if (footer) lines.push(footer);
  return lines.join('\n');
}

export function createDirectoryTools() {
  return {
    search_groups: {
      description: 'Search/list WhatsApp groups prioritized by recent activity. Returns compact name + #g short ID.',
      schema: z.object({
        query: z.string().trim().optional().describe('Filter by group name or ID.'),
        limit: z.number().int().min(1).max(50).default(10),
        offset: z.number().int().min(0).default(0),
        include_all: z.boolean().default(false).describe('Also merge inactive joined groups from WhatsApp.'),
        format: z.enum(['compact', 'json']).default('compact'),
        session: z.string().trim().min(1).optional().describe('Optional WhatsApp session name (defaults to active default session).'),
      }),
      run: (input: SearchGroupsInput & { session?: string }) => {
        const resolved = resolveSessionStoreDir(input.session);
        return searchGroups(input, { storeDir: resolved.dir, session: resolved.session });
      },
    },
    search_contacts: {
      description: 'Search/list WhatsApp contacts prioritized by recent activity. Returns compact name + phone/#c ID.',
      schema: z.object({
        query: z.string().trim().optional().describe('Filter by contact name, phone or ID.'),
        limit: z.number().int().min(1).max(50).default(10),
        offset: z.number().int().min(0).default(0),
        format: z.enum(['compact', 'json']).default('compact'),
        session: z.string().trim().min(1).optional().describe('Optional WhatsApp session name (defaults to active default session).'),
      }),
      run: (input: SearchContactsInput & { session?: string }) => {
        const resolved = resolveSessionStoreDir(input.session);
        return searchContacts(input, { storeDir: resolved.dir });
      },
    },
  };
}

/**
 * Replaces @<Name> tags in message text with @<digits> matching each resolved JID
 * so WhatsApp renders clickable native mention pills alongside ContextInfo.MentionedJID.
 */
export function rewriteMentionTags(message: string, resolved: Array<{ raw: string; jid: string }>): string {
  let out = message;
  for (const { raw, jid } of resolved) {
    const cleanRaw = raw.trim().replace(/^@+/, '');
    const user = jid.split('@')[0]?.split(':')[0] ?? '';
    if (!cleanRaw || !user || cleanRaw === user || cleanRaw === jid) continue;
    const escaped = cleanRaw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`@${escaped}(?=$|[\\s,.;:!?()\\[\\]{}"'])`, 'gi');
    out = out.replace(re, `@${user}`);
  }
  return out;
}
