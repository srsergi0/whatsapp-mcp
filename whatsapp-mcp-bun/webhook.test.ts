import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Database } from 'bun:sqlite';
import { acquireLock, releaseLock, buildOrcaBody, buildWebhookPayload, chatFilter, collectSince, deliverPending, isServiceMode, loadLocalEnv, notifyAllowed, readMarks, readWebhookState, sessionFilter, writeWebhookState } from './webhook';

test('buildWebhookPayload maps a messages.db row to the webhook JSON', () => {
  const row = {
    rowid: 7, id: 'ABC123', chat_jid: '120363000000000000@g.us', sender: '51999999999',
    content: 'hola', timestamp: '2026-12-04 10:15:30.123456789-05:00', media_type: null, chat_name: 'Equipo',
  };
  expect(buildWebhookPayload(row, 'Ana', 'empresa')).toEqual({
    chat_jid: '120363000000000000@g.us', chat_name: 'Equipo',
    sender: '51999999999@s.whatsapp.net', sender_name: 'Ana',
    timestamp: '2026-12-04T15:15:30.123Z', text: 'hola', is_group: true, message_id: 'ABC123', session: 'empresa',
  });
  const media = buildWebhookPayload({ ...row, chat_jid: '51999999999@s.whatsapp.net', content: '', media_type: 'image', chat_name: null });
  expect(media).toMatchObject({ text: '[image]', is_group: false, chat_name: '', sender_name: '' });
});

test('buildOrcaBody renders one compact line per message', () => {
  const ts = '2026-12-04T15:15:30.000Z';
  const d = new Date(ts);
  const hhmm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  const body = buildOrcaBody([
    { chat_jid: '120363@g.us', chat_name: 'Equipo', sender: '519@s.whatsapp.net', sender_name: 'Ana', timestamp: ts, text: 'hola', is_group: true, message_id: 'A', session: 'empresa' },
    { chat_jid: '518@s.whatsapp.net', chat_name: '', sender: '518@s.whatsapp.net', sender_name: '', timestamp: ts, text: 'x'.repeat(600), is_group: false, message_id: 'B', session: '' },
  ]);
  const [first, second] = body.split('\n');
  expect(first).toBe(`[${hhmm}] Equipo / Ana: hola (120363@g.us, session=empresa)`);
  expect(second).toBe(`[${hhmm}] 518: ${'x'.repeat(500)}… (518@s.whatsapp.net)`);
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
  const ok = async (p: { message_id: string }) => { posted.push(p.message_id); return true; };
  try {
    add('old');
    let state = readWebhookState(statePath);
    expect(await deliverPending(dirs, state, ok)).toBe(true); // first sight: no backfill
    writeWebhookState(statePath, state);
    expect(posted).toEqual([]);

    add('a'); add('mine', 1); add('b'); add('c');
    state = readWebhookState(statePath);
    // endpoint fails on 'b': 'a' is delivered, mark stops before 'b'
    expect(await deliverPending(dirs, state, async p => p.message_id !== 'b' && ok(p))).toBe(false);
    writeWebhookState(statePath, state);
    expect(posted).toEqual(['a']);
    expect(state.marks[dir]).toBe(2); // row 3 is our own message, not selected

    // "restart": a fresh read of the state retries 'b' and 'c' only
    state = readWebhookState(statePath);
    expect(await deliverPending(dirs, state, ok)).toBe(true);
    writeWebhookState(statePath, state);
    expect(posted).toEqual(['a', 'b', 'c']);

    // an edit re-inserts 'c' with a new rowid: not resent
    db.run("DELETE FROM messages WHERE id = 'c'"); add('c');
    state = readWebhookState(statePath);
    expect(await deliverPending(dirs, state, ok)).toBe(true);
    expect(posted).toEqual(['a', 'b', 'c']);
    expect(readWebhookState(join(dir, 'missing.json'))).toEqual({ marks: {}, sent: [] });
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
