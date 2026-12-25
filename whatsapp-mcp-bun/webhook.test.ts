import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import { acquireLock, releaseLock, buildOrcaBody, buildWebhookPayload, chatFilter, collectSince, deliverPending, groupByChat, isServiceMode, loadLocalEnv, newOrcaChatId, notifyAllowed, orcaSubject, readMarks, readOrcaChats, readWebhookState, sessionFilter, webhookEnvKey, webhookRouteFor, writeWebhookState } from './webhook';
import { clearSessionWebhook, DEFAULT_WEBHOOK_OPTIONS, describeWebhook, chatAllowed, maskWebhookUrl, readSessionWebhook, readWebhookOptions, validateWebhookUrl, writeSessionWebhook, writeWebhookOptions } from './session-webhook';

test('buildWebhookPayload maps a messages.db row to the webhook JSON', () => {
  const row = {
    rowid: 7, id: 'ABC123', chat_jid: '120363000000000000@g.us', sender: '51999999999',
    content: 'hola', timestamp: '2026-12-04 10:15:30.123456789-05:00', media_type: null, chat_name: 'Equipo',
  };
  expect(buildWebhookPayload(row, 'Ana', 'empresa')).toEqual({
    chat_jid: '120363000000000000@g.us', chat_name: 'Equipo',
    sender: '51999999999@s.whatsapp.net', sender_name: 'Ana',
    timestamp: '2026-12-04T15:15:30.123Z', text: 'hola', is_group: true, message_id: 'ABC123', session: 'empresa', is_from_me: false,
  });
  const media = buildWebhookPayload({ ...row, chat_jid: '51999999999@s.whatsapp.net', content: '', media_type: 'image', chat_name: null });
  expect(media).toMatchObject({ text: '[image]', is_group: false, chat_name: '', sender_name: '' });
});

test('buildOrcaBody renders one compact line per message', () => {
  const ts = '2026-12-04T15:15:30.000Z';
  const d = new Date(ts);
  const hhmm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  const body = buildOrcaBody([
    { chat_jid: '120363@g.us', chat_name: 'Equipo', sender: '519@s.whatsapp.net', sender_name: 'Ana', timestamp: ts, text: 'hola', is_group: true, message_id: 'A', session: 'empresa', is_from_me: false },
    { chat_jid: '518@s.whatsapp.net', chat_name: '', sender: '518@s.whatsapp.net', sender_name: '', timestamp: ts, text: 'x'.repeat(600), is_group: false, message_id: 'B', session: '', is_from_me: false },
  ]);
  const [first, second] = body.split('\n');
  expect(first).toBe(`[${hhmm}] Equipo / Ana: hola (120363@g.us, session=empresa)`);
  expect(second).toBe(`[${hhmm}] 518: ${'x'.repeat(500)}… (518@s.whatsapp.net)`);
});

test('groupByChat keeps each chat (per session) apart, in first-seen order', () => {
  const ts = '2026-12-04T15:15:30.000Z';
  const msg = (id: string, chat_jid: string, session = 'empresa', chat_name = '') =>
    ({ chat_jid, chat_name, sender: '519@s.whatsapp.net', sender_name: 'Ana', timestamp: ts, text: id, is_group: chat_jid.endsWith('@g.us'), message_id: id, session, is_from_me: false });
  const groups = groupByChat([
    msg('1', 'ana@s.whatsapp.net', 'empresa', 'Ana'),
    msg('2', 'luis@s.whatsapp.net', 'empresa', 'Luis'),
    msg('3', 'ana@s.whatsapp.net', 'empresa', 'Ana'),
    msg('4', 'ana@s.whatsapp.net', 'default', 'Ana'), // same chat, other session: separate handoff
  ]);
  expect(groups.map(g => g.map(p => p.message_id))).toEqual([['1', '3'], ['2'], ['4']]);
  expect(orcaSubject(groups[0])).toBe('WhatsApp: 2 mensajes de Ana');
  expect(orcaSubject(groups[1])).toBe('WhatsApp: 1 mensaje de Luis');
});

test('newOrcaChatId finds the chat a --chat new send opened, and refuses to guess', () => {
  const before = ['a', 'b'];
  expect(newOrcaChatId(before, [{ id: 'a', title: 'x' }, { id: 'b', title: 'y' }, { id: 'c', title: 'WhatsApp: 1 mensaje de Ana' }], 'WhatsApp: 1 mensaje de Ana')).toBe('c');
  // two new chats at once: only the one titled like our subject is ours
  expect(newOrcaChatId(before, [{ id: 'a', title: '' }, { id: 'c', title: 'otra' }, { id: 'd', title: 'WhatsApp: 1 mensaje de Ana' }], 'WhatsApp: 1 mensaje de Ana')).toBe('d');
  // ambiguous: nothing matches the title and two chats are new
  expect(newOrcaChatId(before, [{ id: 'c', title: '' }, { id: 'd', title: '' }], 'WhatsApp: 1 mensaje de Ana')).toBeUndefined();
  expect(newOrcaChatId(before, [{ id: 'a', title: '' }], 'WhatsApp: 1 mensaje de Ana')).toBeUndefined();
});

test('readOrcaChats: missing or broken file means no mappings yet', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orca-chats-'));
  try {
    expect(readOrcaChats(join(dir, 'missing.json'))).toEqual({});
    writeFileSync(join(dir, 'bad.json'), '{not json');
    expect(readOrcaChats(join(dir, 'bad.json'))).toEqual({});
    writeFileSync(join(dir, 'ok.json'), JSON.stringify({ 'empresa|519@s.whatsapp.net': 'chat-1', junk: 3 }));
    expect(readOrcaChats(join(dir, 'ok.json'))).toEqual({ 'empresa|519@s.whatsapp.net': 'chat-1' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('chatFilter matches JIDs or names, case-insensitive; empty means all', () => {
  const p = { chat_jid: '120363@g.us', chat_name: 'Equipo' } as Parameters<ReturnType<typeof chatFilter>>[0];
  expect(chatFilter(undefined)(p)).toBe(true);
  expect(chatFilter('equipo, other')(p)).toBe(true);
  expect(chatFilter('120363@G.US')(p)).toBe(true);
  expect(chatFilter('otro@g.us')(p)).toBe(false);
});

test('sessionFilter keeps only listed sessions, case-insensitive; empty means all', () => {
  expect(sessionFilter(undefined)('default')).toBe(true);
  expect(sessionFilter(' Empresa ')('empresa')).toBe(true);
  expect(sessionFilter('empresa')('default')).toBe(false);
});

test('acquireLock: one holder at a time, stale lock is taken over', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orca-lock-'));
  const path = join(dir, 'orca-notify.lock');
  try {
    expect(acquireLock(path)).toBe(true);
    expect(acquireLock(path)).toBe(true); // re-entrant for the holder
    expect(acquireLock(path, 999_999_001)).toBe(false); // we (alive) hold it
    writeFileSync(path, '999999002'); // dead PID
    expect(acquireLock(path)).toBe(true);
    expect(readFileSync(path, 'utf8')).toBe(String(process.pid));
    releaseLock(path, 999_999_001); // not ours: kept
    expect(acquireLock(path, 999_999_001)).toBe(false);
    releaseLock(path); // ours: released, another process takes over
    expect(acquireLock(path, 999_999_001)).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('loadLocalEnv sets only unset keys', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orca-env-'));
  const path = join(dir, '.env.local');
  writeFileSync(path, '# c\r\nORCA_TEST_A=Tito\r\nORCA_TEST_B="kept?"\r\n');
  process.env.ORCA_TEST_B = 'preset';
  try {
    loadLocalEnv(path);
    expect(process.env.ORCA_TEST_A).toBe('Tito');
    expect(process.env.ORCA_TEST_B).toBe('preset');
  } finally {
    delete process.env.ORCA_TEST_A; delete process.env.ORCA_TEST_B;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('collectSince starts at the newest row, then returns only new incoming rows and advances marks', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orca-marks-'));
  const db = new Database(join(dir, 'messages.db'));
  db.run('CREATE TABLE messages (id TEXT, chat_jid TEXT, sender TEXT, content TEXT, timestamp TEXT, media_type TEXT, is_from_me INTEGER)');
  db.run('CREATE TABLE chats (jid TEXT, name TEXT)');
  const add = (id: string, fromMe = 0, ts = new Date().toISOString()) =>
    db.run('INSERT INTO messages VALUES (?, ?, ?, ?, ?, NULL, ?)', [id, '51@s.whatsapp.net', '51', id, ts, fromMe]);
  try {
    add('old');
    const marks = readMarks(join(dir, 'missing.json'));
    const all = () => true;
    expect(collectSince([['empresa', dir]], marks, all)).toEqual([]); // first sight: no backfill
    expect(marks[dir]).toBe(1);
    add('mine', 1); add('stale', 0, '2020-01-01T00:00:00Z'); add('new');
    const items = collectSince([['empresa', dir]], marks, all);
    expect(items.map(p => [p.message_id, p.session])).toEqual([['new', 'empresa']]);
    expect(marks[dir]).toBe(4);
    // a failed send keeps the old marks, so the next holder gets the same rows again
    expect(collectSince([['empresa', dir]], { [dir]: 1 }, all).map(p => p.message_id)).toEqual(['new']);
    expect(collectSince([['empresa', dir]], { [dir]: 1 }, s => s !== 'empresa')).toEqual([]);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('notifyAllowed: NOTIFY_ONLY_SERVICE keeps chat MCPs quiet, the --service process always sends', () => {
  expect(isServiceMode(['bun', 'index.ts', '--service'])).toBe(true);
  expect(isServiceMode(['bun', 'index.ts'])).toBe(false);
  expect(notifyAllowed({}, false)).toBe(true); // legacy: any process (one at a time via lock)
  expect(notifyAllowed({ NOTIFY_ONLY_SERVICE: '0' }, false)).toBe(true);
  expect(notifyAllowed({ NOTIFY_ONLY_SERVICE: '1' }, false)).toBe(false);
  expect(notifyAllowed({ NOTIFY_ONLY_SERVICE: 'true' }, true)).toBe(true);
});

test('deliverPending resumes from persisted state: no loss on failure, no resend after restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'webhook-state-'));
  const db = new Database(join(dir, 'messages.db'));
  db.run('CREATE TABLE messages (id TEXT, chat_jid TEXT, sender TEXT, content TEXT, timestamp TEXT, media_type TEXT, is_from_me INTEGER)');
  db.run('CREATE TABLE chats (jid TEXT, name TEXT)');
  const add = (id: string, fromMe = 0) =>
    db.run('INSERT INTO messages VALUES (?, ?, ?, ?, ?, NULL, ?)', [id, '51@s.whatsapp.net', '51', id, new Date().toISOString(), fromMe]);
  const statePath = join(dir, 'webhook-state.json');
  const dirs: [string, string][] = [['default', dir]];
  const posted: string[] = [];
  const ok = async (_t: string, p: { message_id: string }) => { posted.push(p.message_id); return true; };
  const route = () => 'WEBHOOK_URL';
  try {
    add('old');
    let state = readWebhookState(statePath);
    expect(await deliverPending(dirs, state, route, ok)).toEqual({ WEBHOOK_URL: true }); // first sight: no backfill
    writeWebhookState(statePath, state);
    expect(posted).toEqual([]);

    add('a'); add('mine', 1); add('b'); add('c');
    state = readWebhookState(statePath);
    // endpoint fails on 'b': 'a' is delivered, mark stops before 'b'
    expect(await deliverPending(dirs, state, route, async (t, p) => p.message_id !== 'b' && ok(t, p))).toEqual({ WEBHOOK_URL: false });
    writeWebhookState(statePath, state);
    expect(posted).toEqual(['a']);
    expect(state.marks[dir]).toBe(2); // row 3 is our own message, not selected

    // "restart": a fresh read of the state retries 'b' and 'c' only
    state = readWebhookState(statePath);
    expect(await deliverPending(dirs, state, route, ok)).toEqual({ WEBHOOK_URL: true });
    writeWebhookState(statePath, state);
    expect(posted).toEqual(['a', 'b', 'c']);

    // an edit re-inserts 'c' with a new rowid: not resent
    db.run("DELETE FROM messages WHERE id = 'c'"); add('c');
    state = readWebhookState(statePath);
    expect(await deliverPending(dirs, state, route, ok)).toEqual({ WEBHOOK_URL: true });
    expect(posted).toEqual(['a', 'b', 'c']);
    expect(readWebhookState(join(dir, 'missing.json'))).toEqual({ marks: {}, sent: [] });
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('session webhook config: stored 600 next to the session, masked when shown, re-read on change', () => {
  const root = mkdtempSync(join(tmpdir(), 'webhook-cfg-'));
  const def = join(root, 'def'), emp = join(root, 'emp'), otra = join(root, 'otra');
  for (const d of [def, emp, otra]) mkdirSync(d);
  const env = { WEBHOOK_URL: 'https://global.example/x/wh_glob/secret', WEBHOOK_URL_OTRA: 'https://legacy.example/k' };
  try {
    expect(readSessionWebhook(def)).toBeUndefined();
    expect(webhookRouteFor('default', def, env)).toEqual({ url: env.WEBHOOK_URL, source: 'global' });
    expect(webhookRouteFor('otra', otra, env)).toEqual({ url: env.WEBHOOK_URL_OTRA, source: 'env_session' }); // deprecated fallback
    expect(webhookRouteFor('empresa', emp, {})).toBeUndefined();

    writeSessionWebhook(def, ' https://hooks.example.com/hooks/wh_abc123/s3cr3tKey ');
    expect(statSync(join(def, 'webhook.json')).mode & 0o777).toBe(0o600);
    expect(webhookRouteFor('default', def, env)).toEqual({ url: 'https://hooks.example.com/hooks/wh_abc123/s3cr3tKey', source: 'session' });
    const shown = describeWebhook('default', def, env);
    expect(shown).toEqual({ configured: true, url: 'https://hooks.example.com/…/wh_abc123/…', source: 'session', options: DEFAULT_WEBHOOK_OPTIONS });
    expect(JSON.stringify(shown)).not.toContain('s3cr3t');

    // a change is picked up without restart (mtime/size cache)
    writeSessionWebhook(def, 'https://other.example.com/wh_zz9');
    expect(readSessionWebhook(def)).toBe('https://other.example.com/wh_zz9');
    expect(clearSessionWebhook(def)).toBe(true);
    expect(clearSessionWebhook(def)).toBe(false);
    expect(webhookRouteFor('default', def, env)?.source).toBe('global');
    expect(describeWebhook('empresa', emp, {})).toEqual({ configured: false, options: DEFAULT_WEBHOOK_OPTIONS });

    writeFileSync(join(emp, 'webhook.json'), 'not json');
    expect(readSessionWebhook(emp)).toBeUndefined();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('validateWebhookUrl / maskWebhookUrl never echo secrets', () => {
  expect(() => validateWebhookUrl('ftp://x/secret')).toThrow(/https/);
  expect(() => validateWebhookUrl('nope secret')).toThrow(/no es una URL/);
  try { validateWebhookUrl('nope secret'); } catch (e) { expect(String(e)).not.toContain('secret'); }
  expect(maskWebhookUrl('https://h.example/a/b/c?token=secret')).toBe('https://h.example/…?…');
  expect(maskWebhookUrl('https://user:pw@h.example/wh_1')).toBe('https://h.example/wh_1');
  expect(maskWebhookUrl('https://h.example')).toBe('https://h.example');
  expect(maskWebhookUrl('WEBHOOK_URL')).toBe('(URL no válida)');
  expect(webhookEnvKey('mi-cuenta')).toBe('WEBHOOK_URL_MI_CUENTA');
});

test('deliverPending: per-session URLs, a down endpoint does not block the other, no loss or resend', async () => {
  const root = mkdtempSync(join(tmpdir(), 'webhook-multi-'));
  const mk = (name: string) => {
    const dir = join(root, name);
    mkdirSync(dir);
    const db = new Database(join(dir, 'messages.db'));
    db.run('CREATE TABLE messages (id TEXT, chat_jid TEXT, sender TEXT, content TEXT, timestamp TEXT, media_type TEXT, is_from_me INTEGER)');
    db.run('CREATE TABLE chats (jid TEXT, name TEXT)');
    const add = (id: string) => db.run('INSERT INTO messages VALUES (?, ?, ?, ?, ?, NULL, 0)', [id, '51@s.whatsapp.net', '51', id, new Date().toISOString()]);
    return { dir, db, add };
  };
  const def = mk('default'), emp = mk('empresa'), otra = mk('otra');
  const dirs: [string, string][] = [['default', def.dir], ['empresa', emp.dir], ['otra', otra.dir]];
  const OWN = 'https://own/wh_1/k', SHARED = 'https://shared/';
  writeSessionWebhook(def.dir, OWN);
  const env = { WEBHOOK_URL: SHARED };
  const dirOf = Object.fromEntries(dirs);
  const route = (s: string) => webhookRouteFor(s, dirOf[s], env)?.url;
  const statePath = join(root, 'webhook-state.json');
  const posted: string[] = [];
  let down = new Set<string>();
  const post = async (t: string, p: { message_id: string; session: string }) => {
    if (down.has(t)) return false;
    posted.push(`${t === OWN ? 'OWN' : 'SHARED'}:${p.session}:${p.message_id}`);
    return true;
  };
  const tick = async (r: (s: string) => string | undefined = route) => {
    const state = readWebhookState(statePath);
    const res = await deliverPending(dirs, state, r, post);
    writeWebhookState(statePath, state);
    return res;
  };
  try {
    def.add('d0'); emp.add('e0'); otra.add('o0');
    await tick(); // first sight: no backfill
    def.add('d1'); emp.add('e1'); otra.add('o1');
    down = new Set([OWN]);
    expect(await tick()).toEqual({ [OWN]: false, [SHARED]: true });
    expect(posted).toEqual(['SHARED:empresa:e1', 'SHARED:otra:o1']);

    // the default endpoint is backing off (route skips it): the shared one keeps delivering
    emp.add('e2');
    expect(await tick(s => (s === 'default' ? undefined : route(s)))).toEqual({ [SHARED]: true });
    expect(posted.at(-1)).toBe('SHARED:empresa:e2');

    // shared endpoint now down, default back: default gets its backlog, shared keeps its own
    def.add('d2'); emp.add('e3');
    down = new Set([SHARED]);
    expect(await tick()).toEqual({ [OWN]: true, [SHARED]: false });
    expect(posted.slice(-2)).toEqual(['OWN:default:d1', 'OWN:default:d2']);

    down = new Set();
    expect(await tick()).toEqual({ [OWN]: true, [SHARED]: true });
    expect(posted.slice(-1)).toEqual(['SHARED:empresa:e3']);
    expect(await tick()).toEqual({ [OWN]: true, [SHARED]: true });
    // each message exactly once, to the URL of its session
    expect([...posted].sort()).toEqual([
      'OWN:default:d1', 'OWN:default:d2',
      'SHARED:empresa:e1', 'SHARED:empresa:e2', 'SHARED:empresa:e3', 'SHARED:otra:o1',
    ]);
  } finally {
    for (const x of [def, emp, otra]) x.db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('webhook options: stored with the session, kept across URL changes, validated', () => {
  const dir = mkdtempSync(join(tmpdir(), 'webhook-opts-'));
  try {
    expect(readWebhookOptions(dir)).toEqual(DEFAULT_WEBHOOK_OPTIONS);
    writeSessionWebhook(dir, 'https://h.example/wh_1');
    expect(writeWebhookOptions(dir, { include_from_me: true, ignore_groups: true, allow_groups: [' 120363432459273334@G.US '] }))
      .toEqual({ include_from_me: true, ignore_groups: true, allow_groups: ['120363432459273334@g.us'] });
    writeSessionWebhook(dir, 'https://h.example/wh_2'); // URL change keeps options
    expect(readWebhookOptions(dir).include_from_me).toBe(true);
    expect(readSessionWebhook(dir)).toBe('https://h.example/wh_2');
    expect(writeWebhookOptions(dir, { ignore_groups: false }).allow_groups).toEqual(['120363432459273334@g.us']); // partial patch
    expect(statSync(join(dir, 'webhook.json')).mode & 0o777).toBe(0o600);
    expect(() => writeWebhookOptions(dir, { allow_groups: ['51999@s.whatsapp.net'] })).toThrow(/@g.us/);
    expect(clearSessionWebhook(dir)).toBe(true); // URL gone, options stay
    expect(readSessionWebhook(dir)).toBeUndefined();
    expect(readWebhookOptions(dir).include_from_me).toBe(true);
    writeWebhookOptions(dir, { include_from_me: false, allow_groups: [] }); // back to defaults: file removed
    expect(readWebhookOptions(dir)).toEqual(DEFAULT_WEBHOOK_OPTIONS);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('chatAllowed: ignore_groups drops groups except allow_groups; direct chats always pass', () => {
  const opts = { include_from_me: false, ignore_groups: true, allow_groups: ['120363432459273334@g.us'] };
  expect(chatAllowed(DEFAULT_WEBHOOK_OPTIONS, '1@g.us')).toBe(true);
  expect(chatAllowed(opts, '1@g.us')).toBe(false);
  expect(chatAllowed(opts, '120363432459273334@g.us')).toBe(true);
  expect(chatAllowed(opts, '51999@s.whatsapp.net')).toBe(true);
  expect(chatAllowed(opts, '99999@lid')).toBe(true);
});

test('deliverPending: channels, statuses and broadcast lists never reach the webhook of any session', async () => {
  const base = mkdtempSync(join(tmpdir(), 'webhook-noise-'));
  const dirs = ['default', 'empresa'].map(name => [name, join(base, name)] as [string, string]);
  const dbs = dirs.map(([, dir]) => {
    mkdirSync(dir);
    const db = new Database(join(dir, 'messages.db'));
    db.run('CREATE TABLE messages (id TEXT, chat_jid TEXT, sender TEXT, content TEXT, timestamp TEXT, media_type TEXT, is_from_me INTEGER)');
    db.run('CREATE TABLE chats (jid TEXT, name TEXT)');
    return db;
  });
  const add = (id: string, chat: string, fromMe = 0) => {
    for (const db of dbs) db.run('INSERT INTO messages VALUES (?, ?, ?, ?, ?, NULL, ?)', [id, chat, '51', id, new Date().toISOString(), fromMe]);
  };
  const posted: string[] = [];
  const state = readWebhookState(join(base, 'state.json'));
  const run = () => deliverPending(dirs, state, session => session, async (target, p) => { posted.push(`${target}:${p.message_id}`); return true; },
    Date.now(), () => ({ include_from_me: true, ignore_groups: true, allow_groups: ['7@g.us'] }));
  try {
    add('seed', '51@s.whatsapp.net'); await run();
    add('canal', '1@newsletter'); add('estado', 'status@broadcast'); add('mi-estado', 'status@broadcast', 1); add('difusion', '2@broadcast');
    add('directo', '51@s.whatsapp.net'); add('lid', '9@lid'); add('grupo', '7@g.us'); add('otro-grupo', '8@g.us');
    add('canal2', '1@newsletter');
    await run(); await run();
    expect(posted.sort()).toEqual(['default', 'empresa'].flatMap(s => ['directo', 'grupo', 'lid'].map(id => `${s}:${id}`)));
    for (const [, dir] of dirs) expect(state.marks[dir]).toBe(10); // skipped ones are not looked at again
  } finally {
    for (const db of dbs) db.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test('deliverPending: include_from_me sends the owner\'s messages (is_from_me) but never the bridge\'s; group filter', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'webhook-fromme-'));
  const db = new Database(join(dir, 'messages.db'));
  db.run('CREATE TABLE messages (id TEXT, chat_jid TEXT, sender TEXT, content TEXT, timestamp TEXT, media_type TEXT, is_from_me INTEGER)');
  db.run('CREATE TABLE chats (jid TEXT, name TEXT)');
  const add = (id: string, fromMe = 0, chat = '51@s.whatsapp.net') =>
    db.run('INSERT INTO messages VALUES (?, ?, ?, ?, ?, NULL, ?)', [id, chat, '51', id, new Date().toISOString(), fromMe]);
  const dirs: [string, string][] = [['default', dir]];
  const posted: { message_id: string; is_from_me: boolean }[] = [];
  const post = async (_t: string, p: { message_id: string; is_from_me: boolean }) => { posted.push({ message_id: p.message_id, is_from_me: p.is_from_me }); return true; };
  const state = readWebhookState(join(dir, 'state.json'));
  let options = { ...DEFAULT_WEBHOOK_OPTIONS };
  const run = () => deliverPending(dirs, state, () => 'U', post, Date.now(), () => options);
  try {
    add('seed'); await run();
    // default: own messages are not delivered
    add('in1'); add('phone1', 1);
    await run();
    expect(posted).toEqual([{ message_id: 'in1', is_from_me: false }]);

    // old bridge without api_sent: own messages all come through
    options = { ...options, include_from_me: true };
    add('phone2', 1);
    await run();
    expect(posted.at(-1)).toEqual({ message_id: 'phone2', is_from_me: true });

    // bridge marks what it sent through its API: those are excluded, the owner's phone messages are not
    db.run('CREATE TABLE api_sent (id TEXT, chat_jid TEXT, sent_at TEXT, PRIMARY KEY (id, chat_jid))');
    db.run("INSERT INTO api_sent VALUES ('bot1', '51@s.whatsapp.net', '')");
    add('bot1', 1); add('phone3', 1); add('in2');
    await run();
    expect(posted.slice(-2).map(p => p.message_id)).toEqual(['phone3', 'in2']);

    // ignore_groups with an allowed group
    options = { ...options, ignore_groups: true, allow_groups: ['120363432459273334@g.us'] };
    add('g1', 0, '1203630000@g.us'); add('g2', 0, '120363432459273334@g.us'); add('dm', 0);
    await run();
    expect(posted.slice(-2).map(p => p.message_id)).toEqual(['g2', 'dm']);
    expect(state.marks[dir]).toBe(maxRow(db)); // filtered rows are skipped, not retried
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

function maxRow(db: Database) {
  return db.query<{ m: number }, []>('SELECT MAX(rowid) AS m FROM messages').get()!.m;
}
