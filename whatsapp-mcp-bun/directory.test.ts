import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  clearDirectoryCache,
  compactContactId,
  compactGroupId,
  formatJoinedGroups,
  resolveChatRef,
  resolveTargetRef,
  searchContacts,
  searchGroups,
} from './directory';

let tempDir: string;

function seedStore(dir: string) {
  const mdb = new Database(join(dir, 'messages.db'));
  mdb.run(`
    CREATE TABLE chats (jid TEXT PRIMARY KEY, name TEXT, last_message_time TIMESTAMP);
    CREATE TABLE messages (
      id TEXT, chat_jid TEXT, sender TEXT, content TEXT, timestamp TIMESTAMP,
      is_from_me BOOLEAN, media_type TEXT, filename TEXT
    );
  `);

  mdb.run("INSERT INTO chats VALUES ('120363000011111111@g.us', 'Familia', '2026-12-01 10:00:00+00:00')");
  mdb.run("INSERT INTO chats VALUES ('120363000022222222@g.us', 'Proyecto Alfa', '2026-12-02 12:00:00+00:00')");
  mdb.run("INSERT INTO chats VALUES ('120363000033333333@g.us', 'Proyecto Antiguo', '2025-01-10 08:00:00+00:00')");
  mdb.run("INSERT INTO chats VALUES ('120363000044444444@g.us', 'Microproyecto', '2026-12-02 12:30:00+00:00')");
  mdb.run("INSERT INTO chats VALUES ('51987654321@s.whatsapp.net', 'Ana García', '2026-12-02 11:00:00+00:00')");
  mdb.run("INSERT INTO chats VALUES ('999000111222333@lid', 'Ana Alias', '2026-12-02 13:00:00+00:00')");
  mdb.run("INSERT INTO chats VALUES ('888000999888777@lid', 'Luis LID', '2026-12-01 09:00:00+00:00')");

  // Recent reply in Proyecto Alfa makes it freshest among word-start matches
  mdb.run("INSERT INTO messages VALUES ('m1', '120363000022222222@g.us', 'me', 'ok', '2026-12-02 12:15:00+00:00', 1, '', '')");
  mdb.run("INSERT INTO messages VALUES ('m2', '999000111222333@lid', '999000111222333@lid', 'hola', '2026-12-02 13:05:00+00:00', 0, '', '')");
  mdb.close();

  const wdb = new Database(join(dir, 'whatsapp.db'));
  wdb.run(`
    CREATE TABLE whatsmeow_lid_map (lid TEXT PRIMARY KEY, pn TEXT UNIQUE NOT NULL);
    CREATE TABLE whatsmeow_contacts (
      our_jid TEXT, their_jid TEXT, first_name TEXT, full_name TEXT,
      push_name TEXT, business_name TEXT, redacted_phone TEXT
    );
  `);
  // Map 999000111222333@lid -> 51987654321@s.whatsapp.net (same person as Ana García)
  wdb.run("INSERT INTO whatsmeow_lid_map VALUES ('999000111222333', '51987654321')");
  wdb.run("INSERT INTO whatsmeow_contacts VALUES ('me', '51987654321@s.whatsapp.net', 'Ana', 'Ana García', 'Anita', '', '')");
  wdb.run("INSERT INTO whatsmeow_contacts VALUES ('me', '999000111222333@lid', '', '', 'Anita', '', '')");
  wdb.run("INSERT INTO whatsmeow_contacts VALUES ('me', '51911111111@s.whatsapp.net', 'Ana', 'Ana López', '', '', '')");
  wdb.run("INSERT INTO whatsmeow_contacts VALUES ('me', '51922222222@s.whatsapp.net', 'Diana', 'Diana Cruz', '', '', '')");
  wdb.run("INSERT INTO whatsmeow_contacts VALUES ('me', '51955141614@s.whatsapp.net', '', 'Tceos Labs', '', 'Tceos Labs', '')");
  wdb.run("INSERT INTO whatsmeow_contacts VALUES ('me', '888000999888777@lid', '', '', 'Luis LID', '', '')");
  wdb.close();
}

beforeEach(() => {
  clearDirectoryCache();
  tempDir = mkdtempSync(join(tmpdir(), 'wa-dir-test-'));
  seedStore(tempDir);
});

afterEach(() => {
  clearDirectoryCache();
  rmSync(tempDir, { recursive: true, force: true });
});

describe('searchGroups', () => {
  test('orders groups by recent activity and respects limit/offset with compact IDs', async () => {
    const out = await searchGroups({ limit: 2 }, { storeDir: tempDir });
    expect(typeof out).toBe('string');
    const lines = String(out).split('\n');
    expect(lines).toHaveLength(3); // 2 items + pagination footer
    expect(lines[0]).toContain('Microproyecto (#g44444444)');
    expect(lines[1]).toContain('Proyecto Alfa (#g22222222)');
    expect(lines[2]).toBe('1-2/4 · next_offset=2');

    const page2 = await searchGroups({ limit: 2, offset: 2 }, { storeDir: tempDir });
    const lines2 = String(page2).split('\n');
    expect(lines2[0]).toContain('Familia (#g11111111)');
    expect(lines2[1]).toContain('Proyecto Antiguo (#g33333333)');
    expect(lines2[2]).toBe('3-4/4');
  });

  test('ranks word-start matches by recency ahead of mid-word substring matches', async () => {
    const res = await searchGroups({ query: 'proyecto', format: 'json' }, { storeDir: tempDir }) as any;
    expect(res.total).toBe(3);
    // Word-start matches sorted by recency first, then mid-word substring ('Microproyecto')
    expect(res.groups.map((g: any) => g.name)).toEqual([
      'Proyecto Alfa',
      'Proyecto Antiguo',
      'Microproyecto',
    ]);
    expect(res.groups[0].id).toBe('#g22222222');
    expect(res.groups[0].jid).toBe('120363000022222222@g.us');
  });

  test('falls back to live joined groups when query has no local match and caches result', async () => {
    let calls = 0;
    const fetchJoinedGroups = async () => {
      calls++;
      return [
        { jid: '120363000099999999@g.us', name: 'Ventas Perú', participant_count: 18 },
        { jid: '120363000022222222@g.us', name: 'Proyecto Alfa', participant_count: 5 },
      ];
    };

    const res = await searchGroups({ query: 'peru' }, { storeDir: tempDir, fetchJoinedGroups });
    expect(calls).toBe(1);
    expect(res).toBe('Ventas Perú (#g99999999)');

    // Second search reuses the warm 60s cache without calling bridge again
    const res2 = await searchGroups({ query: 'ventas' }, { storeDir: tempDir, fetchJoinedGroups });
    expect(calls).toBe(1);
    expect(res2).toBe('Ventas Perú (#g99999999)');

    // Short ID from live-only group resolves via session registry
    expect(resolveChatRef('#g99999999', tempDir)).toBe('120363000099999999@g.us');
  });
});

describe('formatJoinedGroups (get_joined_groups optimization)', () => {
  test('filters, prioritizes recent activity, limits, and outputs compact lines by default', () => {
    const raw = [
      { jid: '120363000033333333@g.us', name: 'Proyecto Antiguo', participant_count: 10, owner_jid: 'x@s.whatsapp.net' },
      { jid: '120363000022222222@g.us', name: 'Proyecto Alfa', participant_count: 5, owner_jid: 'y@s.whatsapp.net' },
      { jid: '120363000055555555@g.us', name: 'Proyecto Nuevo Sin Mensajes', participant_count: 2, owner_jid: 'z@s.whatsapp.net' },
    ];
    const compact = formatJoinedGroups(raw, { query: 'proyecto', limit: 2, offset: 0 }, false, tempDir);
    expect(typeof compact).toBe('string');
    const lines = String(compact).split('\n');
    expect(lines[0]).toContain('Proyecto Alfa (#g22222222)');
    expect(lines[1]).toContain('Proyecto Antiguo (#g33333333)');
    expect(lines[2]).toBe('1-2/3 · next_offset=2');
    expect(String(compact)).not.toContain('owner_jid');

    const detailed = formatJoinedGroups(raw, { query: 'proyecto', limit: 1, offset: 0 }, true, tempDir) as any;
    expect(detailed.total).toBe(3);
    expect(detailed.next_offset).toBe(1);
    expect(detailed.groups).toHaveLength(1);
    expect(detailed.groups[0].id).toBe('#g22222222');
    expect(detailed.groups[0].participant_count).toBe(5);
  });
});

describe('searchContacts', () => {
  test('deduplicates LID + phone, aggregates activity, prioritizes recency, and compacts output', () => {
    const res = searchContacts({ query: 'ana', format: 'json' }, { storeDir: tempDir }) as any;
    expect(res.total).toBe(3); // Ana García (deduped), Ana López, Diana Cruz
    expect(res.contacts.map((c: any) => c.name)).toEqual([
      'Ana García', // active via mapped @lid at 13:05
      'Ana López',  // word-start match, inactive
      'Diana Cruz', // mid-word match
    ]);
    expect(res.contacts[0].id).toBe('51987654321');
    expect(res.contacts[0].jid).toBe('51987654321@s.whatsapp.net');
    expect(res.contacts[0].last_active).toBeDefined();

    // Accent-insensitive and phone matching
    const byAccent = searchContacts({ query: 'garcia' }, { storeDir: tempDir });
    expect(String(byAccent)).toContain('Ana García (51987654321)');

    const byPhone = searchContacts({ query: '+51 987 654 321' }, { storeDir: tempDir });
    expect(String(byPhone)).toContain('Ana García (51987654321)');

    // LID-only contact gets #c short ID and resolves back to @lid
    const lidOut = searchContacts({ query: 'luis' }, { storeDir: tempDir });
    expect(String(lidOut)).toContain('Luis LID (#c99888777)');
    expect(resolveChatRef('#c99888777', tempDir)).toBe('888000999888777@lid');
  });

  test('lists most recently active contacts first when query is omitted', () => {
    const compact = searchContacts({ limit: 2 }, { storeDir: tempDir });
    const lines = String(compact).split('\n');
    expect(lines[0]).toContain('Ana García (51987654321)');
    expect(lines[1]).toContain('Luis LID (#c99888777)');
    expect(lines[2]).toBe('1-2/5 · next_offset=2');
  });
});

describe('resolveTargetRef (direct single-step resolution)', () => {
  test('resolves unique contact/group names directly and refuses ambiguous names safely', () => {
    // Unique word-start match resolves directly in 1 step
    expect(resolveTargetRef('TCEOS', 'contact', tempDir)).toBe('51955141614@s.whatsapp.net');
    expect(resolveTargetRef('Familia', 'group', tempDir)).toBe('120363000011111111@g.us');
    expect(resolveTargetRef('+51 955-141-614', 'contact', tempDir)).toBe('51955141614');

    // Ambiguous contact throws compact ranked candidates sorted by recency
    expect(() => resolveTargetRef('Ana', 'contact', tempDir)).toThrow(/Varios contactos coinciden.*Ana García \(51987654321\).*Ana López \(51911111111\)/);

    // Mid-word substring only (no Tier-0 match) refuses to guess silently
    expect(() => resolveTargetRef('iana', 'contact', tempDir)).toThrow(/Sin coincidencia directa.*Diana Cruz \(51922222222\)/);

    // Non-existent target throws clear hint
    expect(() => resolveTargetRef('NoExisteXYZ', 'contact', tempDir)).toThrow(/search_contacts/);
  });
});

describe('short ID generation and collision safety', () => {
  test('expands suffix automatically on collision and resolves cleanly', () => {
    const jidA = '12036311112345678@g.us';
    const jidB = '12036322222345678@g.us';
    const idA = compactGroupId(jidA, [jidA, jidB]);
    const idB = compactGroupId(jidB, [jidA, jidB]);
    expect(idA).not.toBe(idB);
    expect(idA.startsWith('#g')).toBe(true);
    expect(idB.startsWith('#g')).toBe(true);

    expect(compactContactId('51987654321@s.whatsapp.net')).toBe('51987654321');
    expect(compactContactId('888000999888777@lid')).toBe('#c99888777');
    expect(resolveChatRef('#g22222222', tempDir)).toBe('120363000022222222@g.us');
    expect(() => resolveChatRef('#g00000000', tempDir)).toThrow();
  });
});
