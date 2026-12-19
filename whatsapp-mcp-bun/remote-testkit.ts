// Shared by the remote tests: a store with two accounts and an OAuth client.
import { Database } from 'bun:sqlite';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const ACCOUNTS = { default: '51900000111', empresa: '51900000222' };
export const ADMIN = { username: 'admin', password: 'una-clave-larga' };
export const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';

export function linkAccount(dir: string, account: string) {
  const db = new Database(join(dir, 'whatsapp.db'), { create: true });
  db.run('CREATE TABLE IF NOT EXISTS whatsmeow_device (jid TEXT PRIMARY KEY)');
  db.run('DELETE FROM whatsmeow_device');
  db.run('INSERT INTO whatsmeow_device VALUES (?)', [`${account}:7@s.whatsapp.net`]);
  db.close();
}

export function makeStore() {
  const base = mkdtempSync(join(tmpdir(), 'wa-remote-'));
  const dirs = { default: base, empresa: join(base, 'sessions', 'empresa') };
  mkdirSync(dirs.empresa, { recursive: true });
  writeFileSync(join(base, 'sessions.json'), JSON.stringify({
    default_session: 'default',
    sessions: { default: { name: 'default', dir: '.' }, empresa: { name: 'empresa', dir: 'sessions/empresa' } },
  }));
  for (const [name, dir] of Object.entries(dirs) as Array<[keyof typeof dirs, string]>) {
    linkAccount(dir, ACCOUNTS[name]);
    const db = new Database(join(dir, 'messages.db'), { create: true });
    db.run('CREATE TABLE chats (jid TEXT PRIMARY KEY, name TEXT, last_message_time TIMESTAMP)');
    db.run(`CREATE TABLE messages (id TEXT, chat_jid TEXT, sender TEXT, content TEXT, timestamp TIMESTAMP, is_from_me BOOLEAN, media_type TEXT,
      filename TEXT, url TEXT, media_key BLOB, file_sha256 BLOB, file_enc_sha256 BLOB, file_length INTEGER, PRIMARY KEY (id, chat_jid))`);
    const chat = `5199${ACCOUNTS[name].slice(-3)}0000@s.whatsapp.net`;
    db.run('INSERT INTO chats VALUES (?, ?, ?)', [chat, `Contacto ${name}`, new Date().toISOString()]);
    db.run('INSERT INTO messages (id, chat_jid, sender, content, timestamp, is_from_me) VALUES (?, ?, ?, ?, ?, 0)',
      [`MSG${name.toUpperCase()}0001`, chat, chat, `secreto-de-${name}`, new Date().toISOString()]);
    db.close();
  }
  return { base, dirs };
}

export const pkce = () => {
  const verifier = randomBytes(32).toString('base64url');
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
};

type Fetch = (path: string, init?: RequestInit) => Promise<Response>;

/** Drives the sign-in like a browser. codeFor returns the last code WhatsApp received for a session. */
export function oauthClient(fetch: Fetch, codeFor: (session: string) => string | undefined, origin: string) {
  const self = {
    async register(redirect = REDIRECT, name = 'Claude') {
      const res = await fetch('/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ client_name: name, redirect_uris: [redirect] }) });
      return (await res.json() as { client_id: string }).client_id;
    },
    async open(clientId: string, challenge: string, extra: Record<string, string> = {}) {
      const q = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256', state: 'st', resource: `${origin}/mcp`, ...extra });
      const res = await fetch(`/authorize?${q}`, { redirect: 'manual' });
      const html = await res.text();
      const login = html.match(/name="login" value="([a-f0-9]+)"/)?.[1] ?? '';
      const cookie = (res.headers.get('set-cookie') ?? '').split(';')[0];
      const post = (form: Record<string, string> | string[][], headers: Record<string, string> = {}) => fetch('/authorize', {
        method: 'POST', redirect: 'manual',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie, Origin: origin, ...headers },
        body: new URLSearchParams([['login', login], ...(Array.isArray(form) ? form : Object.entries(form))]).toString(),
      });
      return { res, html, login, cookie, post };
    },
    /** First setup of a store that already has accounts: opens it as a browser. */
    async openSetup() {
      const res = await fetch('/setup', { redirect: 'manual' });
      const html = await res.text();
      const login = html.match(/name="login" value="([a-f0-9]+)"/)?.[1] ?? '';
      const cookie = (res.headers.get('set-cookie') ?? '').split(';')[0];
      const post = (form: Record<string, string>, headers: Record<string, string> = {}) => fetch('/setup', {
        method: 'POST', redirect: 'manual',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: cookie, Origin: origin, ...headers },
        body: new URLSearchParams({ login, ...form }).toString(),
      });
      return { res, html, login, cookie, post };
    },
    async code(page: Pick<Awaited<ReturnType<typeof self.openSetup>>, 'post'>, typed: string, session = typed) {
      await page.post({ step: 'request', session: typed });
      for (let i = 0; i < 100 && !codeFor(session); i++) await Bun.sleep(10);
      await Bun.sleep(20);
      return codeFor(session) ?? '';
    },
    /** Creates the administrator with a code and returns the panel cookie. */
    async setup(session = 'empresa') {
      const page = await self.openSetup();
      await page.post({ step: 'verify', code: await self.code(page, session) });
      const res = await page.post({ step: 'create', ...ADMIN, repeated: ADMIN.password });
      return (res.headers.get('set-cookie') ?? '').split(';')[0];
    },
    token: (form: Record<string, string>) => fetch('/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form).toString() }),
    /** Full sign-in that grants the given sessions; the administrator must exist. */
    async signIn(sessions: string[]) {
      const { verifier, challenge } = pkce();
      const clientId = await self.register();
      const page = await self.open(clientId, challenge);
      await page.post({ step: 'signin', ...ADMIN });
      const approved = await page.post([['step', 'approve'], ...sessions.map(name => ['session', name])]);
      const code = new URL(approved.headers.get('location')!).searchParams.get('code')!;
      const exchange = { grant_type: 'authorization_code', code, code_verifier: verifier, client_id: clientId, redirect_uri: REDIRECT };
      const res = await self.token(exchange);
      return { clientId, exchange, tokens: await res.json() as { access_token: string; refresh_token: string; expires_in: number } };
    },
  };
  return self;
}

/** 1×1 PNG. */
export const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');

/** PDF with one page per text; an empty text draws a rectangle instead, like a scan. */
export function pdf(pages: string[]): Buffer {
  const objects = ['<</Type/Catalog/Pages 2 0 R>>', `<</Type/Pages/Count ${pages.length}/Kids[${pages.map((_, i) => `${4 + i * 2} 0 R`).join(' ')}]>>`, '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>'];
  for (const [i, text] of pages.entries()) {
    const lines = text.match(/.{1,90}/g) ?? [];
    const stream = lines.length ? `BT /F1 8 Tf 9 TL 20 780 Td ${lines.map(line => `(${line}) Tj T*`).join(' ')} ET` : '0.2 0.4 0.8 rg 100 100 300 300 re f';
    objects.push(`<</Type/Page/Parent 2 0 R/MediaBox[0 0 595 842]/Resources<</Font<</F1 3 0 R>>>>/Contents ${5 + i * 2} 0 R>>`, `<</Length ${stream.length}>>stream\n${stream}\nendstream`);
  }
  let out = '%PDF-1.4\n';
  const offsets = objects.map((body, i) => { const at = out.length; out += `${i + 1} 0 obj${body}endobj\n`; return at; });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map(at => `${String(at).padStart(10, '0')} 00000 n \n`).join('')}trailer<</Size ${objects.length + 1}/Root 1 0 R>>\nstartxref\n${xref}\n%%EOF`;
  return Buffer.from(out, 'latin1');
}
