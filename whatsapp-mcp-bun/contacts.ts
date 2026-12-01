import { Database } from 'bun:sqlite';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { storeDir } from './bridge';

type Contact = {
  their_jid: string;
  full_name: string | null;
  first_name: string | null;
  business_name: string | null;
  push_name: string | null;
};

export function fold(value: string | null): string {
  return (value ?? '').normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

export function bareJid(value: string): string {
  return value.replace(/:\d+(?=@)/, '');
}

export function readContacts() {
  const path = join(storeDir, 'whatsapp.db');
  const names = new Map<string, string[]>();
  const aliases = new Map<string, string>();
  const users = new Map<string, Set<string>>();

  if (existsSync(path)) {
    const db = new Database(path, { readonly: true });
    try {
      const tables = new Set(db.query<{ name: string }, []>(
        "SELECT name FROM sqlite_master WHERE name IN ('whatsmeow_contacts', 'whatsmeow_lid_map')",
      ).all().map(row => row.name));
      if (tables.has('whatsmeow_lid_map')) {
        for (const { lid, pn } of db.query<{ lid: string; pn: string }, []>(
          'SELECT lid, pn FROM whatsmeow_lid_map',
        ).all()) {
          aliases.set(`${lid}@lid`, `${pn}@s.whatsapp.net`);
        }
      }
      if (tables.has('whatsmeow_contacts')) {
        const rows = db.query<Contact, []>(
          `SELECT their_jid, full_name, first_name, business_name, push_name FROM whatsmeow_contacts
           ORDER BY CASE WHEN trim(coalesce(full_name, first_name, '')) <> '' THEN 0
                         WHEN trim(coalesce(business_name, '')) <> '' THEN 1 ELSE 2 END, their_jid`,
        ).all();
        for (const row of rows) {
          const jid = bareJid(row.their_jid);
          const id = aliases.get(jid) ?? jid;
          const candidates = [row.full_name, row.first_name, row.business_name, row.push_name];
          const byUser = users.get(jid.split('@')[0]) ?? new Set<string>();
          byUser.add(id);
          users.set(jid.split('@')[0], byUser);
          const known = names.get(id) ?? [];
          for (const candidate of candidates) {
            const name = candidate?.trim();
            if (name && !known.includes(name)) known.push(name);
          }
          names.set(id, known);
        }
      }
    } finally {
      db.close();
    }
  }

  for (const [lid, pn] of aliases) {
    for (const jid of [lid, pn]) {
      const user = jid.split('@')[0];
      const ids = users.get(user) ?? new Set<string>();
      ids.add(pn);
      users.set(user, ids);
    }
  }

  function canonical(value: string): string {
    const jid = bareJid(value);
    if (jid.includes('@')) return aliases.get(jid) ?? jid;
    const known = users.get(jid);
    return known?.size === 1 ? [...known][0] : jid;
  }

  return {
    canonical,
    name: (jid: string) => names.get(canonical(jid))?.[0],
    matches: (jid: string, query: string) => {
      const id = canonical(jid);
      if (query.startsWith('+') || /^\d+$/.test(query)) {
        const number = query.replace(/^\+/, '');
        return jid.split('@')[0] === number || id.split('@')[0] === number;
      }
      if (query.includes('@')) return id === canonical(query);
      return names.get(id)?.some(name => fold(name).includes(fold(query))) ?? false;
    },
  };
}
