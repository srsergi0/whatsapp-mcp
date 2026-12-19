import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/server';
import { clientIp, createRemoteHandler, redirectMatches, validRedirectUri, visitorKey } from './remote';
import { cleanName } from './remote-login';
import { readSessionWebhook, readWebhookOptions } from './session-webhook';
import { clearSessionsRegistryCache } from './sessions';
import { ACCOUNTS, ADMIN, linkAccount, makeStore, oauthClient, pkce, REDIRECT } from './remote-testkit';

const ORIGIN = 'https://wa.example.com';
const created: string[] = [];
let clock = 0;
let sent: Array<{ session: string; text: string; code: string }> = [];
let calls: Array<{ action: string; params: any; session?: string }> = [];
let extra: object[] = [];
let logs: string[] = [];
let store: ReturnType<typeof makeStore>;
let remote: ReturnType<typeof createRemoteHandler>;
let ip = '1.1.1.1';
const call = (path: string, init?: RequestInit) => {
  const request = new Request(ORIGIN + path, init);
  if (!request.headers.has('host')) request.headers.set('host', 'wa.example.com');
  return remote.handle(request, ip);
};
const client = oauthClient(call, session => sent.findLast(s => s.session === session)?.code, ORIGIN);

beforeEach(() => {
  process.env.WHATSAPP_SESSION_ALIASES = 'personal=default';
  clearSessionsRegistryCache();
  store = makeStore();
  created.push(store.base);
  clock = Date.now();
  sent = [];
  logs = [];
  calls = [];
  extra = [];
  ip = '1.1.1.1';
  remote = createRemoteHandler({
    publicUrl: ORIGIN, baseDir: store.base, now: () => clock, log: m => logs.push(m),
    createMcpServer: () => new McpServer({ name: 't', version: '1' }),
    callBridge: async (action, params, session) => bridge(action, params as any, session!),
  });
});
async function bridge(action: string, params: any, session: string): Promise<any> {
  calls.push({ action, params, session });
  if (action === 'send_login_code') sent.push({ session, text: params.text, code: params.text.match(/\b\d{8}\b/)![0] });
  if (action === 'start_pairing') return { pairing_code: 'ABCD-1234' };
  if (action === 'list_sessions') {
    return { sessions: [{ session: 'default', own_number: ACCOUNTS.default, logged_in: true }, { session: 'empresa', own_number: ACCOUNTS.empresa, logged_in: false }, ...extra] };
  }
}
afterAll(() => {
  delete process.env.WHATSAPP_SESSION_ALIASES;
  clearSessionsRegistryCache();
  for (const dir of created) rmSync(dir, { recursive: true, force: true });
});

describe('discovery', () => {
  test('an unauthenticated client finds the sign-in from the 401', async () => {
    const res = await call('/mcp', { method: 'POST' });
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toContain(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`);
    const resource = await (await call('/.well-known/oauth-protected-resource/mcp')).json() as any;
    expect(resource).toMatchObject({ resource: `${ORIGIN}/mcp`, authorization_servers: [expect.stringContaining(ORIGIN)] });
    const server = await (await call('/.well-known/oauth-authorization-server')).json() as any;
    expect(server).toMatchObject({ issuer: ORIGIN, code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'] });
  });

  test('other hosts and insecure public URLs are refused', async () => {
    expect((await call('/authorize', { headers: { host: 'evil.com' } })).status).toBe(403);
    const createMcpServer = () => new McpServer({ name: 't', version: '1' });
    expect(() => createRemoteHandler({ publicUrl: 'http://wa.example.com', baseDir: store.base, createMcpServer })).toThrow();
  });
});

describe('clients', () => {
  beforeEach(() => client.setup());

  test('redirect addresses', () => {
    for (const ok of [REDIRECT, 'http://localhost:3118/callback', 'http://127.0.0.1/cb', 'cursor://anysphere.cursor-mcp/oauth/callback']) expect(validRedirectUri(ok)).toBe(true);
    for (const bad of ['http://evil.com/cb', 'javascript://x', 'data:text/html,x', 'https://a.com/#x', 'https://u:p@a.com/', '', 5]) expect(validRedirectUri(bad)).toBe(false);
    expect(redirectMatches('http://localhost:1/callback', 'http://localhost:999/callback')).toBe(true);
    expect(redirectMatches('http://localhost:1/callback', 'http://localhost:999/other')).toBe(false);
    expect(redirectMatches('http://localhost:1/callback', 'http://localhost.evil.com:1/callback')).toBe(false);
    expect(redirectMatches('https://a.com/cb', 'https://a.com:444/cb')).toBe(false);
  });

  test('names cannot add lines or hidden characters', () => {
    expect(cleanName('Claude\n\nCódigo\u202e')).toBe('Claude Código');
    expect(cleanName(undefined)).toBe('Aplicación sin nombre');
  });

  test('an unregistered redirect never redirects', async () => {
    const id = await client.register();
    const { res } = await client.open(id, pkce().challenge, { redirect_uri: 'https://evil.com/cb' });
    expect(res.status).toBe(400);
    expect(res.headers.get('location')).toBeNull();
  });

  test('PKCE S256 and this server as resource are mandatory', async () => {
    const id = await client.register();
    const plain = await client.open(id, pkce().challenge, { code_challenge_method: 'plain' });
    expect(plain.res.headers.get('location')).toContain('error=invalid_request');
    const other = await client.open(id, pkce().challenge, { resource: 'https://other.com/mcp' });
    expect(other.res.headers.get('location')).toContain('error=invalid_target');
  });

  test('the client name is escaped in the page', async () => {
    const id = await client.register(REDIRECT, '<img src=x>');
    const { html, res } = await client.open(id, pkce().challenge);
    expect(html).not.toContain('<img');
    expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
  });
});

describe('setup codes of a server that already has accounts', () => {
  const start = () => client.openSetup();

  test('the code goes to the requested session and then asks for the new user', async () => {
    const page = await start();
    await client.code(page, 'Personal', 'default');
    expect(sent).toHaveLength(1);
    expect(sent[0].session).toBe('default');
    expect(sent[0].text).toContain('wa.example.com');
    const html = await (await page.post({ step: 'verify', code: `${sent[0].code.slice(0, 4)} ${sent[0].code.slice(4)}` })).text();
    expect(html).toContain('name="repeated"');
  });

  test('a code works once, for five tries and for five minutes', async () => {
    const page = await start();
    const code = await client.code(page, 'empresa');
    const wrong = code === '00000000' ? '00000001' : '00000000';
    for (let i = 0; i < 5; i++) await page.post({ step: 'verify', code: wrong });
    expect(await (await page.post({ step: 'verify', code })).text()).toContain('Pide un código primero');

    const second = await client.code(page, 'empresa');
    clock += 5 * 60_000 + 1;
    expect(await (await page.post({ step: 'verify', code: second })).text()).toContain('venció');

    const third = await client.code(page, 'empresa');
    expect(await (await page.post({ step: 'verify', code: third })).text()).toContain('Crear administrador');
    expect(await (await (await start()).post({ step: 'verify', code: third })).text()).toContain('Pide un código primero');
  });

  test('a new code cancels the previous one', async () => {
    const page = await start();
    const first = await client.code(page, 'empresa');
    await page.post({ step: 'request', session: 'empresa' });
    expect(sent).toHaveLength(2);
    if (first !== sent[1].code) expect(await (await page.post({ step: 'verify', code: first })).text()).toContain('incorrecto');
  });

  test('a code from one sign-in is useless in another', async () => {
    const [mine, other] = [await start(), await start()];
    const code = await client.code(mine, 'empresa');
    await other.post({ step: 'request', session: 'nadie' });
    expect(await (await other.post({ step: 'verify', code })).text()).toContain('incorrecto');
  });

  test('only the browser that started it can continue', async () => {
    const page = await start();
    const code = await client.code(page, 'empresa');
    expect((await page.post({ step: 'verify', code }, { Cookie: '' })).headers.get('location')).toBe('/setup');
    expect((await page.post({ step: 'verify', code }, { Cookie: (await start()).cookie })).headers.get('location')).toBe('/setup');
    expect((await page.post({ step: 'verify', code }, { Origin: 'https://evil.com' })).status).toBe(403);
  });

  test('the address behind a proxy is the one the proxy wrote', () => {
    const request = new Request(ORIGIN, { headers: { 'x-forwarded-for': '6.6.6.6, 9.9.9.9' } });
    expect(clientIp(request, '10.0.0.1', 'x-forwarded-for')).toBe('9.9.9.9');
    expect(clientIp(request, '10.0.0.1', 'cf-connecting-ip')).toBe('10.0.0.1');
    expect(clientIp(request, '10.0.0.1', undefined)).toBe('10.0.0.1');
  });

  test('three sends per session every 15 minutes, from any address and by any of its names', async () => {
    const page = await start();
    await page.post({ step: 'request', session: 'personal' });
    ip = '2.2.2.2';
    await page.post({ step: 'request', session: 'default' });
    await page.post({ step: 'request', session: 'PERSONAL' });
    ip = '3.3.3.3';
    expect(await (await page.post({ step: 'request', session: 'personal' })).text()).toContain('demasiados códigos');
    expect(sent).toHaveLength(3);
  });

  test('an unknown session looks exactly like a real one', async () => {
    const normalize = async (session: string) => {
      const page = await start();
      const html = async (form: Record<string, string>) => (await (await page.post(form)).text()).replaceAll(session, 'X').replaceAll(page.login, 'L').replace(/nonce="[^"]+"/, '');
      const asked = await html({ step: 'request', session });
      const tries = [];
      for (let i = 0; i < 5; i++) tries.push(await html({ step: 'verify', code: '0000000' + (sent.at(-1)?.code === '00000000' ? 1 : 0) }));
      return [asked, ...tries];
    };
    expect(await normalize('empresa')).toEqual(await normalize('fantasma'));
    expect(sent).toHaveLength(1);
  });

  test('no administrator without a verified code', async () => {
    const page = await start();
    await client.code(page, 'empresa');
    const res = await page.post({ step: 'create', ...ADMIN, repeated: ADMIN.password });
    expect(await res.text()).toContain('Confirma primero');
    expect(remote.store.getAdmin()).toBeUndefined();
  });

  test('a sign-in opened by an application cannot be used for the setup', async () => {
    const admin = remote.store;
    admin.createAdmin('x', 'x');
    const page = await client.open(await client.register(), pkce().challenge);
    new Database(join(store.base, 'oauth.db')).run('DELETE FROM admin');
    const res = await call('/setup', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: page.cookie, Origin: ORIGIN }, body: new URLSearchParams({ login: page.login, step: 'create', ...ADMIN, repeated: ADMIN.password }).toString() });
    expect(res.headers.get('location')).toBe('/setup');
    expect(admin.getAdmin()).toBeUndefined();
  });

  test('a failed send is logged without the code', async () => {
    remote = createRemoteHandler({
      publicUrl: ORIGIN, baseDir: store.base, now: () => clock, log: m => logs.push(m),
      createMcpServer: () => new McpServer({ name: 't', version: '1' }),
      callBridge: async () => { throw new Error('unknown action: send_login_code'); },
    });
    const page = await start();
    await page.post({ step: 'request', session: 'empresa' });
    await Bun.sleep(5);
    expect(logs).toEqual(['Remote setup: code not sent to session empresa: unknown action: send_login_code']);
  });
});

describe('setup of an empty server', () => {
  const post = (path: string, form: Record<string, string>, headers: Record<string, string> = {}) => call(path, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: ORIGIN, ...headers }, body: new URLSearchParams(form).toString(),
  });
  const fresh = (prepare = (_: string) => {}) => {
    const base = mkdtempSync(join(tmpdir(), 'wa-empty-'));
    created.push(base);
    prepare(base);
    remote = createRemoteHandler({ publicUrl: ORIGIN, baseDir: base, now: () => clock, createMcpServer: () => new McpServer({ name: 't', version: '1' }), callBridge: async () => ({ sessions: [{ session: 'default' }] }) });
  };
  const create = { ...ADMIN, repeated: ADMIN.password };

  test('only the first visitor creates the user, without any code', async () => {
    fresh();
    expect((await call('/')).headers.get('location')).toBe('/setup');
    expect(await (await call('/setup')).text()).not.toContain('Código');
    expect(await (await post('/setup', { ...create, repeated: 'otra-distinta' })).text()).toContain('no coinciden');
    expect(await (await post('/setup', { ...create, password: 'corta', repeated: 'corta' })).text()).toContain('al menos 10');
    const both = await Promise.all([post('/setup', create), post('/setup', { ...create, username: 'intruso' })]);
    expect(both.filter(r => r.headers.get('set-cookie')).length).toBe(1);
    expect(remote.store.getAdmin()!.username).toBe('admin');
    expect(remote.store.getAdmin()!.password_hash).toStartWith('$argon2id$');
    expect((await call('/setup')).headers.get('location')).toBe('/');
    expect((await post('/setup', { ...create, username: 'intruso' })).headers.get('set-cookie')).toBeNull();
  });

  test('it closes after an hour, and never opens over an old history', async () => {
    fresh();
    clock += 60 * 60_000 + 1;
    expect((await post('/setup', create)).status).toBe(403);
    fresh(base => {
      const db = new Database(join(base, 'messages.db'), { create: true });
      db.run('CREATE TABLE chats (jid TEXT)');
      db.run("INSERT INTO chats VALUES ('x')");
      db.close();
    });
    expect((await post('/setup', create)).status).toBe(403);
    expect(remote.store.getAdmin()).toBeUndefined();
  });

  test('applications cannot ask for access before there is an administrator', async () => {
    fresh();
    const { res } = await client.open(await client.register(), pkce().challenge);
    expect(res.status).toBe(403);
  });
});

describe('administrator', () => {
  let cookie = '';
  beforeEach(async () => { cookie = await client.setup(); calls = []; });
  const post = (path: string, form: Record<string, string> = {}, headers: Record<string, string> = {}) => call(path, {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: ORIGIN, Cookie: cookie, ...headers }, body: new URLSearchParams(form).toString(),
  });
  const home = async (headers: Record<string, string> = { Cookie: cookie }) => (await call('/', { headers })).text();

  test('the address asks for user and password, and the panel needs them', async () => {
    expect(cookie).toStartWith('__Host-wa_panel=');
    expect(await home({})).toContain('Iniciar sesión');
    expect(await home({})).not.toContain('empresa');
    expect((await call('/mcp', { headers: { accept: 'text/html' } })).headers.get('location')).toBe('/');
    expect(await (await post('/login', { ...ADMIN, password: 'otra-clave-larga' }, { Cookie: '' })).text()).toContain('incorrectos');
    expect(await (await post('/login', { ...ADMIN, username: 'nadie' }, { Cookie: '' })).text()).toContain('incorrectos');
    cookie = (await post('/login', ADMIN, { Cookie: '' })).headers.get('set-cookie')!.split(';')[0];
    expect(await home()).toContain('personal');
    expect(await home()).toContain('+51900000222');
    clock += 12 * 3600_000 + 1;
    expect(await home()).toContain('Iniciar sesión');
  });

  test('without the panel cookie, or from another site, nothing is done', async () => {
    const actions: Array<[string, Record<string, string>]> = [
      ['/sessions', { step: 'link', name: 'nueva', phone: '51900000999' }], ['/sessions', { step: 'remove-confirmed', name: 'empresa' }],
      ['/password', { current: ADMIN.password, password: 'nueva-clave-larga', repeated: 'nueva-clave-larga' }],
    ];
    const before = remote.store.getAdmin();
    for (const [path, form] of actions) {
      expect((await post(path, form, { Cookie: '' })).headers.get('location')).toBe('/');
      expect((await post(path, form, { Origin: 'https://evil.com' })).status).toBe(403);
      expect((await post(path, form, { Origin: 'null' })).status).toBe(403);
    }
    expect(calls).toEqual([]);
    expect(remote.store.getAdmin()).toEqual(before);
  });

  test('ten password tries every 15 minutes, shared by the panel and the applications', async () => {
    const page = await client.open(await client.register(), pkce().challenge);
    for (let i = 0; i < 5; i++) {
      await post('/login', { ...ADMIN, password: 'x' });
      await page.post({ step: 'signin', ...ADMIN, password: 'x' });
    }
    expect(await (await post('/login', ADMIN)).text()).toContain('Demasiados intentos');
    expect(await (await page.post({ step: 'signin', ...ADMIN })).text()).toContain('Demasiados intentos');
    ip = '2.2.2.2';
    expect((await post('/login', ADMIN)).status).toBe(303);
  });

  test('an IPv6 visitor is its whole network', () => {
    expect(visitorKey('2001:db8:0:1::5')).toBe(visitorKey('2001:0db8:0000:0001:aaaa:bbbb:cccc:dddd'));
    expect(visitorKey('2001:db8:0:2::5')).not.toBe(visitorKey('2001:db8:0:1::5'));
    expect(visitorKey('1.2.3.4')).toBe('1.2.3.4');
  });

  test('a session is linked with a pairing code', async () => {
    const res = await post('/sessions', { step: 'link', name: 'Ventas Lima', phone: '+51 900 000 999' });
    expect(calls).toEqual([{ action: 'start_pairing', params: { phone: '51900000999' }, session: 'ventas-lima' }]);
    const url = res.headers.get('location')!;
    const page = async () => (await call(url, { headers: { Cookie: cookie } })).text();
    expect(await page()).toContain('ABCD-1234');
    expect(await (await call(url)).text()).not.toContain('ABCD-1234');
    clock += 3 * 60_000;
    expect(await page()).toContain('El código venció');
    extra = [{ session: 'ventas-lima', own_number: '51900000999', logged_in: true }];
    expect(await page()).toContain('quedó enlazada');
  });

  test('bad names and numbers never reach the bridge', async () => {
    for (const name of ['../x', '', 'ñandú', '<b>']) await post('/sessions', { step: 'link', name, phone: '51900000999' });
    await post('/sessions', { step: 'link', name: 'ok', phone: '123' });
    expect(calls.filter(c => c.action !== 'list_sessions')).toEqual([]);
  });

  test('removing asks first and keeps the data', async () => {
    expect(await (await post('/sessions', { step: 'remove', name: 'empresa' })).text()).toContain('¿Quitar empresa?');
    expect(calls).toEqual([]);
    await post('/sessions', { step: 'remove-confirmed', name: 'empresa' });
    expect(calls[0]).toMatchObject({ action: 'remove_session', params: { name: 'empresa' } });
    expect(calls[0].params.delete_data).toBeUndefined();
  });

  test('accesses are listed and revoked', async () => {
    const { tokens } = await client.signIn(['default']);
    const { grant } = remote.store.verifyAccess(tokens.access_token)!;
    expect(await home()).toContain(grant.id);
    await post('/access', { step: 'revoke', id: grant.id });
    expect(remote.store.verifyAccess(tokens.access_token)).toBeUndefined();
  });

  test('the sessions of one access change without touching the others', async () => {
    const [first, second] = [await client.signIn(['default', 'empresa']), await client.signIn(['default', 'empresa'])];
    const grantOf = (a: typeof first) => remote.store.verifyAccess(a.tokens.access_token)!.grant;
    const edit = await (await post('/access', { step: 'edit', id: grantOf(first).id })).text();
    expect(edit.match(/ checked/g)).toHaveLength(2);
    expect(await (await post('/access', { step: 'save', id: grantOf(first).id, session: 'default' })).text()).toContain('solo a: personal');
    await post('/access', { step: 'save', id: grantOf(second).id, session: 'empresa' });
    expect(grantOf(first).sessions).toEqual({ default: ACCOUNTS.default });
    expect(grantOf(second).sessions).toEqual({ empresa: ACCOUNTS.empresa });
    // Renewing the token keeps the change.
    const renewed = await (await client.token({ grant_type: 'refresh_token', refresh_token: first.tokens.refresh_token, client_id: first.clientId })).json() as any;
    expect(remote.store.verifyAccess(renewed.access_token)!.grant.sessions).toEqual({ default: ACCOUNTS.default });
  });

  test('an edit needs the panel and at least one real session', async () => {
    const { tokens } = await client.signIn(['default']);
    const grant = () => remote.store.verifyAccess(tokens.access_token)!.grant;
    const id = grant().id;
    await post('/access', { step: 'save', id, session: 'empresa' }, { Cookie: '' });
    expect((await post('/access', { step: 'save', id, session: 'empresa' }, { Origin: 'https://evil.com' })).status).toBe(403);
    for (const form of [{}, { session: 'fantasma' }, { session: '__proto__' }]) {
      expect(await (await post('/access', { step: 'save', id, ...form })).text()).toContain('Marca al menos una');
    }
    expect(grant().sessions).toEqual({ default: ACCOUNTS.default });
    expect(await (await post('/access', { step: 'save', id: 'otro', session: 'empresa' })).text()).toContain('ya no existe');
  });

  test('a session linked to another number is not marked until the administrator does it', async () => {
    const { tokens } = await client.signIn(['empresa']);
    const grant = () => remote.store.verifyAccess(tokens.access_token)!.grant;
    linkAccount(store.dirs.empresa, '51900000333');
    expect(await (await post('/access', { step: 'edit', id: grant().id })).text()).not.toContain(' checked');
    await post('/access', { step: 'save', id: grant().id, session: 'empresa' });
    expect(grant().sessions).toEqual({ empresa: '51900000333' });
  });

  describe('webhooks', () => {
    const SECRET = 'https://hooks.example.com/in/wh_ab12/clave-secreta?k=otra';
    const GROUP = '120363000000000001@g.us';
    const save = (form: Record<string, string> = {}, headers = {}) => post('/webhooks', { step: 'save', name: 'empresa', ...form }, headers);

    test('created, seen only masked, edited and removed, the same one the MCP uses', async () => {
      const { empresa } = store.dirs;
      expect(await (await save({ url: SECRET, include_from_me: '1' })).text()).toContain('Webhook de empresa guardado');
      expect(readSessionWebhook(empresa)).toBe(SECRET);
      expect(readWebhookOptions(empresa)).toEqual({ include_from_me: true, ignore_groups: false, allow_groups: [] });
      expect(statSync(join(empresa, 'webhook.json')).mode & 0o077).toBe(0);
      expect(readSessionWebhook(store.dirs.default)).toBeUndefined();

      const pages = await home() + await (await post('/webhooks', { step: 'edit', name: 'empresa' })).text() + await (await post('/webhooks', { step: 'remove', name: 'empresa' })).text();
      expect(pages).toContain('hooks.example.com/…/wh_ab12/…');
      expect(pages).not.toContain('clave-secreta');
      expect(pages).not.toContain('k=otra');

      await save({ url: '', ignore_groups: '1', group: GROUP }); // empty: the address stays
      expect(readSessionWebhook(empresa)).toBe(SECRET);
      expect(readWebhookOptions(empresa)).toEqual({ include_from_me: false, ignore_groups: true, allow_groups: [GROUP] });
      await save({ url: 'https://otro.example.com/x' });
      expect(readSessionWebhook(empresa)).toBe('https://otro.example.com/x');

      await post('/webhooks', { step: 'remove', name: 'empresa' });
      expect(readSessionWebhook(empresa)).toBeDefined(); // asks first
      await post('/webhooks', { step: 'remove-confirmed', name: 'empresa' });
      expect(readSessionWebhook(empresa)).toBeUndefined();
    });

    test('a wrong form changes nothing', async () => {
      const { empresa } = store.dirs;
      await save({ url: SECRET });
      for (const form of [{ url: 'javascript:alert(1)' }, { url: 'hola' }, { url: 'https://a.com', group: '519@s.whatsapp.net' }]) {
        expect((await (await save({ ...form, ignore_groups: '1' })).text())).toContain('role="alert"');
      }
      expect(readSessionWebhook(empresa)).toBe(SECRET);
      expect(readWebhookOptions(empresa).ignore_groups).toBe(false);
      expect(await (await post('/webhooks', { step: 'save', name: 'default' })).text()).toContain('Escribe la dirección');
      for (const name of ['../empresa', 'fantasma', '__proto__', '']) {
        expect(await (await save({ name, url: SECRET })).text()).toContain('no existe');
      }
    });

    test('only the signed-in administrator', async () => {
      const { tokens } = await client.signIn(['empresa']);
      const attempts: Array<Record<string, string>> = [{ Cookie: '' }, { Cookie: '', Authorization: `Bearer ${tokens.access_token}` }, { Origin: 'https://evil.com' }];
      for (const step of ['edit', 'save', 'remove-confirmed']) {
        for (const headers of attempts) {
          const res = await save({ step, url: SECRET }, headers);
          expect([303, 403]).toContain(res.status);
          expect(await res.text()).not.toContain('Webhook de');
        }
      }
      expect(readSessionWebhook(store.dirs.empresa)).toBeUndefined();
    });

    test('groups are offered by name', async () => {
      const db = new Database(join(store.dirs.empresa, 'messages.db'));
      db.run('INSERT INTO chats VALUES (?, ?, ?)', [GROUP, 'Equipo <b>', '2026-01-01']);
      db.close();
      const html = await (await post('/webhooks', { step: 'edit', name: 'empresa' })).text();
      expect(html).toContain('Equipo &#60;b&#62;');
      expect(html).toContain(GROUP);
    });
  });

  test('a new password signs out the other browsers', async () => {
    const other = (await post('/login', ADMIN)).headers.get('set-cookie')!.split(';')[0];
    const next = { password: 'nueva-clave-larga', repeated: 'nueva-clave-larga' };
    expect(await (await post('/password', { current: 'mala', ...next })).text()).toContain('incorrectos');
    cookie = (await post('/password', { current: ADMIN.password, ...next })).headers.get('set-cookie')!.split(';')[0];
    expect(await home()).toContain('Sesiones de WhatsApp');
    expect(await home({ Cookie: other })).toContain('Iniciar sesión');
    await post('/logout');
    expect(await home()).toContain('Iniciar sesión');
  });
});

describe('what an application gets', () => {
  beforeEach(() => client.setup());
  const start = async () => client.open(await client.register(), pkce().challenge);

  test('the sessions appear only after the password, none marked', async () => {
    const page = await start();
    expect(page.html).not.toContain('empresa');
    expect(await (await page.post({ step: 'signin', ...ADMIN, password: 'mala' })).text()).not.toContain('empresa');
    const html = await (await page.post({ step: 'signin', ...ADMIN })).text();
    expect(html).toContain('personal');
    expect(html).toContain('termina en 222');
    expect(html).not.toContain(' checked');
  });

  test('nothing is granted without the password, without a choice or for an unknown session', async () => {
    const page = await start();
    expect(await (await page.post([['step', 'approve'], ['session', 'empresa']])).text()).toContain('Inicia sesión primero');
    await page.post({ step: 'signin', ...ADMIN });
    expect(await (await page.post({ step: 'approve' })).text()).toContain('Marca al menos una');
    expect(await (await page.post([['step', 'approve'], ['session', 'fantasma'], ['session', '__proto__']])).text()).toContain('Marca al menos una');
  });

  test('only the marked sessions are granted', async () => {
    const pc = await client.signIn(['default']);
    const server = await client.signIn(['empresa']);
    expect(remote.store.verifyAccess(pc.tokens.access_token)!.grant.sessions).toEqual({ default: ACCOUNTS.default });
    expect(remote.store.verifyAccess(server.tokens.access_token)!.grant.sessions).toEqual({ empresa: ACCOUNTS.empresa });
  });

  test('only the browser that started it can continue', async () => {
    const page = await start();
    await page.post({ step: 'signin', ...ADMIN });
    const approve = [['step', 'approve'], ['session', 'empresa']];
    expect((await page.post(approve, { Cookie: (await start()).cookie })).status).toBe(400);
    expect((await page.post(approve, { Origin: 'https://evil.com' })).status).toBe(403);
    expect((await page.post(approve)).headers.get('location')).toContain('code=');
    expect((await page.post(approve)).status).toBe(400);
  });
});

describe('tokens', () => {
  beforeEach(() => client.setup());

  test('one access can hold several sessions', async () => {
    const { tokens } = await client.signIn(['default', 'empresa']);
    expect(remote.store.verifyAccess(tokens.access_token)!.grant.sessions).toEqual(ACCOUNTS);
    expect(tokens.expires_in).toBe(3600);
  });

  test('tokens are stored hashed in a private file', async () => {
    const { tokens } = await client.signIn(['empresa']);
    const path = join(store.base, 'oauth.db');
    for (const file of [path, path + '-wal', path + '-shm']) expect(statSync(file).mode & 0o077).toBe(0);
    const db = new Database(path, { readonly: true });
    const dump = JSON.stringify(db.query('SELECT * FROM tokens').all());
    db.close();
    expect(dump).not.toContain(tokens.access_token);
    expect(dump).not.toContain(tokens.refresh_token);
  });

  test('the code needs the right verifier and a second use revokes the access', async () => {
    const { exchange, tokens } = await client.signIn(['empresa']);
    expect((await client.token({ ...exchange, code_verifier: pkce().verifier })).status).toBe(400);
    expect(remote.store.verifyAccess(tokens.access_token)).toBeDefined();
    expect((await client.token(exchange)).status).toBe(400);
    expect(remote.store.verifyAccess(tokens.access_token)).toBeUndefined();
  });

  test('access lasts one hour and refresh rotates', async () => {
    const { clientId, tokens } = await client.signIn(['empresa']);
    clock += 3601_000;
    expect((await call('/mcp', { method: 'POST', headers: { Authorization: `Bearer ${tokens.access_token}` } })).status).toBe(401);
    const form = { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId };
    const next = await (await client.token(form)).json() as typeof tokens;
    expect(next.refresh_token).not.toBe(tokens.refresh_token);
    expect(remote.store.verifyAccess(next.access_token)!.grant.sessions).toEqual({ empresa: ACCOUNTS.empresa });

    clock += 10_000; // the client lost the answer and repeats it
    expect((await client.token(form)).status).toBe(200);
    clock += 60_000; // reuse later: the token was copied
    expect(await (await client.token(form)).json()).toMatchObject({ error: 'invalid_grant' });
    expect(remote.store.verifyAccess(next.access_token)).toBeUndefined();
  });

  test('a refresh token is bound to its client and dies after 30 idle days', async () => {
    const { clientId, tokens } = await client.signIn(['empresa']);
    const form = { grant_type: 'refresh_token', refresh_token: tokens.refresh_token };
    expect((await client.token({ ...form, client_id: await client.register() })).status).toBe(400);
    clock += 30 * 24 * 3600_000 + 1000;
    expect((await client.token({ ...form, client_id: clientId })).status).toBe(400);
  });

  test('revocation ends everything at once', async () => {
    const { clientId, tokens } = await client.signIn(['empresa']);
    await call('/revoke', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token: tokens.refresh_token, client_id: clientId }).toString() });
    expect(remote.store.verifyAccess(tokens.access_token)).toBeUndefined();
    expect(remote.store.listGrants()).toEqual([]);
  });
});
