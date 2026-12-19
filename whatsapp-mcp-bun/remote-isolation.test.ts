// Runs the real server (index.ts --remote) against a fake bridge and tries to get around the isolation.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import catalog from './actions.json';
import { ACCOUNTS, linkAccount, makeStore, oauthClient, pdf } from './remote-testkit';

const { base, dirs } = makeStore();
const bridgeCalls: Array<{ route: string; body: any }> = [];
const codes: Record<string, string> = {};
const EMPRESA_CHAT = '51992220000@s.whatsapp.net';
const PDF = pdf(['Factura numero 731 a nombre de la empresa']);
let bridge: ReturnType<typeof Bun.serve>;
let proc: ReturnType<typeof Bun.spawn>;
let origin = '';

const freePort = () => { const s = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response() }); const { port } = s; s.stop(true); return port!; };
const http = (path: string, init?: RequestInit) => fetch(origin + path, init);
const oauth = () => oauthClient(http, session => codes[session], origin);

beforeAll(async () => {
  writeFileSync(join(base, 'api-token'), 'x'.repeat(64));
  bridge = Bun.serve({
    port: 0, hostname: '127.0.0.1',
    async fetch(request) {
      const route = new URL(request.url).pathname.replace('/api/', '');
      if (route === 'health') return Response.json({ success: true });
      const body = await request.json() as any;
      bridgeCalls.push({ route, body });
      if (body.action === 'send_login_code') {
        codes[body.session] = body.params.text.match(/\b\d{8}\b/)[0];
        return Response.json({ success: true, data: { account: ACCOUNTS[body.session as keyof typeof ACCOUNTS] } });
      }
      if (route === 'download') {
        const dir = join(dirs[body.session as keyof typeof dirs], body.chat_jid);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'AB_factura.pdf'), PDF);
        return Response.json({ success: true, filename: 'factura.pdf', path: join(dir, 'AB_factura.pdf') });
      }
      if (body.action === 'get_session_status') {
        return Response.json({ success: true, data: { session: body.session, connected: true, logged_in: true, sessions_count: 2, own_jid: 'x', proxy: 'secret-proxy', bridge_port: 1 } });
      }
      return Response.json({ success: true, id: 'SENT', data: [] });
    },
  });
  writeFileSync(join(base, 'api-port'), String(bridge.port));
  const port = freePort();
  origin = `http://127.0.0.1:${port}`;
  proc = Bun.spawn([process.execPath, join(import.meta.dir, 'index.ts'), '--remote'], {
    env: {
      ...process.env, WHATSAPP_STORE_DIR: base, WHATSAPP_REMOTE_PORT: String(port), WHATSAPP_REMOTE_URL: origin,
      WHATSAPP_AUTO_UPDATE: '0', WHATSAPP_AUTO_START_BRIDGE: '0', WHATSAPP_BRIDGE_PORT: '', WHATSAPP_SESSION_ALIASES: 'personal=default',
    },
    stdout: 'ignore', stderr: 'ignore',
  });
  for (let i = 0; i < 100; i++) {
    if (await http('/mcp').then(() => true, () => false)) return;
    await Bun.sleep(50);
  }
  throw new Error('remote server did not start');
});

afterAll(async () => {
  proc?.kill();
  await proc?.exited;
  bridge?.stop(true);
  rmSync(base, { recursive: true, force: true });
});

async function connect(token: string) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', Authorization: `Bearer ${token}` };
  const rpc = async (method: string, params: unknown) => {
    const res = await http('/mcp', { method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
    const id = res.headers.get('mcp-session-id');
    if (id) headers['Mcp-Session-Id'] = id;
    return { status: res.status, body: await res.json() as any };
  };
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  return {
    headers, rpc,
    async call(name: string, args: Record<string, unknown> = {}) {
      const { body } = await rpc('tools/call', { name, arguments: args });
      return { error: !!body.error || !!body.result?.isError, text: body.error?.message ?? body.result.content[0].text as string };
    },
  };
}

let panelCookie = '';
let grants: Record<'personal' | 'empresa' | 'both', { token: string; mcp: Awaited<ReturnType<typeof connect>> }>;
test('sign in: one access per account and one with both', async () => {
  const open = async (sessions: string[]) => {
    const { tokens } = await oauth().signIn(sessions);
    return { token: tokens.access_token, mcp: await connect(tokens.access_token) };
  };
  panelCookie = await oauth().setup();
  expect(panelCookie).toContain('wa_panel=');
  grants = {
    personal: await open(['default']),
    empresa: await open(['empresa']),
    both: await open(['default', 'empresa']),
  };
  expect(await grants.both.mcp.call('sessions')).toMatchObject({ error: false, text: expect.stringMatching(/default.*empresa/) });
});

describe('session isolation', () => {
  test('without session, each access reads its own account', async () => {
    const mine = await grants.personal.mcp.call('get_messages', { query: 'secreto' });
    expect(mine.text).toContain('secreto-de-default');
    expect(mine.text).not.toContain('secreto-de-empresa');
    // "default" is the server default, but this access only has empresa.
    const other = await grants.empresa.mcp.call('get_messages', { query: 'secreto' });
    expect(other.text).toContain('secreto-de-empresa');
    expect(other.text).not.toContain('secreto-de-default');
  });

  test('no tool accepts a session outside the access, under any spelling', async () => {
    const { body } = await grants.personal.mcp.rpc('tools/list', {});
    const args: Record<string, Record<string, unknown>> = {
      report: { breakdown: 'day' }, chat_memory: { action: 'get', chat_jid: '51999@s.whatsapp.net' },
      message_action: { action: 'send_message_ex', params: { recipient: '51999999999', message: 'x' } },
      chat_action: { action: 'archive_chat', params: { chat_jid: '51999999999' } }, poll: { action: 'help' },
      account_action: { action: 'get_blocklist' }, group: { action: 'get_joined_groups' }, community: { action: 'help' }, channel: { action: 'get_subscribed_newsletters' },
    };
    const before = bridgeCalls.length;
    const scoped = body.result.tools.filter((t: any) => !['sessions', 'file_upload'].includes(t.name));
    expect(scoped.length).toBeGreaterThan(10);
    for (const tool of scoped) {
      for (const session of ['empresa', ' EMPRESA ', ACCOUNTS.empresa, 'sessions/empresa', '../empresa', '__proto__', 'constructor']) {
        const result = await grants.personal.mcp.call(tool.name, { ...args[tool.name], session });
        expect({ tool: tool.name, session, error: result.error }).toEqual({ tool: tool.name, session, error: true });
        expect(result.text).not.toContain('secreto-de-empresa');
      }
    }
    expect(bridgeCalls.length).toBe(before);
  });

  test('a session hidden in params does not reach the bridge', async () => {
    const before = bridgeCalls.length;
    const result = await grants.personal.mcp.call('message_action', { action: 'send_message_ex', params: { recipient: '51999999999', message: 'x', session: 'empresa' } });
    expect(result.error).toBe(true);
    expect(bridgeCalls.length).toBe(before);
  });

  test('every request to the bridge names the authorized session', async () => {
    const before = bridgeCalls.length;
    await grants.empresa.mcp.call('message_action', { action: 'send_message_ex', params: { recipient: '51999999999', message: 'x' } });
    await grants.empresa.mcp.call('session_status', { detail: true });
    await grants.empresa.mcp.call('group', { action: 'get_joined_groups' });
    const made = bridgeCalls.slice(before);
    expect(made.length).toBeGreaterThanOrEqual(3);
    expect(made.map(c => c.body.session)).toEqual(made.map(() => 'empresa'));
  });

  test('an access with two sessions uses the one named', async () => {
    expect((await grants.both.mcp.call('get_messages', { session: 'personal', query: 'secreto' })).text).toContain('secreto-de-default');
    expect((await grants.both.mcp.call('get_messages', { session: 'empresa', query: 'secreto' })).text).toContain('secreto-de-empresa');
  });

  test('status and session list reveal nothing about the rest of the server', async () => {
    const status = await grants.personal.mcp.call('session_status', { detail: true });
    expect(JSON.parse(status.text)).toEqual({ session: 'default', connected: true, logged_in: true });
    expect((await grants.personal.mcp.call('sessions')).text).not.toContain('empresa');
    expect((await grants.personal.mcp.call('inbox', { session: 'otra' })).text).not.toContain('empresa');
  });

  test("an MCP session id is useless with another access's token", async () => {
    const id = grants.empresa.mcp.headers['Mcp-Session-Id'];
    const res = await http('/mcp', {
      method: 'POST', headers: { ...grants.personal.mcp.headers, 'Mcp-Session-Id': id },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'inbox', arguments: {} } }),
    });
    expect(res.status).toBe(404);
  });
});

describe('administration is local only', () => {
  test('administrative tools do not exist remotely', async () => {
    const { body } = await grants.personal.mcp.rpc('tools/list', {});
    const names = body.result.tools.map((t: any) => t.name);
    for (const name of ['session_pair', 'session_update', 'hook_action']) {
      expect(names).not.toContain(name);
      expect((await grants.personal.mcp.call(name, { action: 'list' })).error).toBe(true);
    }
    const before = bridgeCalls.length;
    for (const args of [{ action: 'create', name: 'x' }, { action: 'remove', name: 'empresa' }, { action: 'set_webhook', webhook_url: 'https://evil.com' }]) await grants.personal.mcp.call('sessions', args);
    for (const action of ['shutdown', 'send_login_code', 'create_hook', 'list_sessions']) {
      expect((await grants.personal.mcp.call('account_action', { action })).error).toBe(true);
    }
    expect(bridgeCalls.length).toBe(before);
    expect(existsSync(join(base, 'webhook.json'))).toBe(false);
  });
});

describe('server files', () => {
  const sample: Record<string, unknown> = { str: '51999999999', int: 1, float: 1, bool: false, 'List[str]': ['51999999999'] };

  test('no action of the catalog accepts a server path', async () => {
    let checked = 0;
    const before = bridgeCalls.length;
    for (const [group, actions] of Object.entries(catalog) as Array<[string, Record<string, { params: Record<string, { type: string }> }>]>) {
      for (const [action, { params }] of Object.entries(actions)) {
        for (const key of Object.keys(params).filter(k => /path|save|dir|folder/i.test(k))) {
          for (const path of [join(base, 'whatsapp.db'), '/etc/passwd', '~/.ssh/id_rsa', '../../x', 'file:///etc/passwd', 'upload://../../x', 'downloads']) {
            const filled = Object.fromEntries(Object.entries(params).map(([k, p]) => [k, sample[p.type]]));
            const result = await grants.personal.mcp.call(group, { action, params: { ...filled, [key]: path } });
            expect({ action, key, path, error: result.error }).toEqual({ action, key, path, error: true });
            expect(result.text).toMatch(/remoto/);
            checked++;
          }
        }
      }
    }
    expect(checked).toBeGreaterThanOrEqual(10 * 7);
    expect(bridgeCalls.length).toBe(before);
  });

  test('an uploaded file can be sent, only by the access that uploaded it', async () => {
    const up = JSON.parse((await grants.personal.mcp.call('file_upload', { filename: '../../foto.png' })).text);
    const send = (who: 'personal' | 'empresa') => grants[who].mcp.call('message_action', { action: 'send_file', params: { recipient: '51999999999', media_path: up.media_path } });
    expect((await send('personal')).error).toBe(true); // nothing uploaded yet
    const put = () => http(new URL(up.upload_url).pathname, { method: 'PUT', body: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1]) });
    expect((await put()).status).toBe(201);
    expect((await put()).status).toBe(404); // one use
    expect((await send('empresa')).error).toBe(true);
    expect((await send('personal')).error).toBe(false);
    const { body } = bridgeCalls.findLast(c => c.route === 'send')!;
    expect(body.media_path).toStartWith(join(base, 'remote-uploads') + '/');
    expect(body.media_path).toEndWith('/foto.png');
    expect([...readFileSync(body.media_path)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0, 1]);
  });

  test('a playlist disguised as media never reaches ffmpeg', async () => {
    const hls = Buffer.from('#EXTM3U\n#EXTINF:1,\nfile:///etc/passwd\n').toString('base64');
    for (const [filename, action, params] of [
      ['a.gif', 'send_file', { recipient: '51999999999' }],
      ['a.mp3', 'send_file', { recipient: '51999999999', voice_note: true }],
      ['a.png', 'send_sticker', { chat_jid: '51999999999' }],
    ] as const) {
      const { media_path } = JSON.parse((await grants.personal.mcp.call('file_upload', { filename, content_base64: hls })).text);
      const before = bridgeCalls.length;
      expect((await grants.personal.mcp.call('message_action', { action, params: { ...params, media_path } })).error).toBe(true);
      expect(bridgeCalls.length).toBe(before);
    }
  });

  test('downloads return a temporary link, never a path', async () => {
    const result = await grants.empresa.mcp.call('message_action', { action: 'download_media', detail: true, params: { chat_jid: EMPRESA_CHAT, message_id: 'MSGEMPRESA0001' } });
    expect(result.error).toBe(false);
    expect(result.text).not.toContain(base);
    const { url } = JSON.parse(result.text);
    const res = await http(new URL(url).pathname);
    expect(Buffer.from(await res.arrayBuffer())).toEqual(PDF);
    expect(res.headers.get('content-disposition')).toStartWith('attachment');
    expect((await http('/files/' + 'a'.repeat(43))).status).toBe(404);
  });

  test('downloads include what the file says, only for the sessions of the access', async () => {
    const args = { action: 'download_media', session: 'empresa', params: { chat_jid: EMPRESA_CHAT, message_id: 'MSGEMPRESA0001' } };
    const { body } = await grants.empresa.mcp.rpc('tools/call', { name: 'message_action', arguments: args });
    expect(body.result.content[1].text).toContain('Factura numero 731');
    expect(JSON.stringify(body)).not.toContain(base);
    const denied = await grants.personal.mcp.rpc('tools/call', { name: 'message_action', arguments: args });
    expect(denied.body.result.isError).toBe(true);
    expect(JSON.stringify(denied.body)).not.toContain('731');
  });
});

describe('editing an access in the panel', () => {
  const panel = (form: string[][]) => http('/access', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Cookie: panelCookie, Origin: origin }, body: new URLSearchParams(form).toString(),
  });

  test('a connected client loses and gains sessions at once, without reconnecting', async () => {
    const { mcp } = grants.both;
    const read = (session: string) => mcp.call('get_messages', { session, query: 'secreto' });
    const ids = [...(await (await http('/', { headers: { Cookie: panelCookie } })).text()).matchAll(/name="id" value="([^"]+)"/g)].map(m => m[1]);
    const pages = await Promise.all(ids.map(async id => ({ id, html: await (await panel([['step', 'edit'], ['id', id]])).text() })));
    const { id } = pages.find(p => p.html.match(/ checked/g)?.length === 2)!;
    const { url } = JSON.parse((await mcp.call('message_action', { action: 'download_media', session: 'empresa', detail: true, params: { chat_jid: EMPRESA_CHAT, message_id: 'MSGEMPRESA0001' } })).text);
    expect((await http(new URL(url).pathname)).status).toBe(200);

    expect((await panel([['step', 'save'], ['id', id], ['session', 'default']])).status).toBe(200);
    const denied = await read('empresa');
    expect(denied.error).toBe(true);
    expect(denied.text).not.toContain('secreto-de-empresa');
    expect((await http(new URL(url).pathname)).status).toBe(404);
    expect((await mcp.call('sessions')).text).not.toContain('empresa');
    expect((await mcp.call('get_messages', { query: 'secreto' })).text).toContain('secreto-de-default');
    expect((await grants.empresa.mcp.call('get_messages', { query: 'secreto' })).text).toContain('secreto-de-empresa');

    await panel([['step', 'save'], ['id', id], ['session', 'default'], ['session', 'empresa']]);
    expect((await read('empresa')).text).toContain('secreto-de-empresa');
  });
});

describe('end of an access', () => {
  test('relinking a session to another number cuts the accesses of the previous one', async () => {
    linkAccount(dirs.empresa, '51911111111');
    const result = await grants.empresa.mcp.call('get_messages', { query: 'secreto' });
    expect(result.error).toBe(true);
    expect(result.text).not.toContain('secreto-de');
    linkAccount(dirs.empresa, ACCOUNTS.empresa);
    expect((await grants.empresa.mcp.call('get_messages', { query: 'secreto' })).error).toBe(false);
  });

  test('remote-grants.ts lists and revokes while the server runs', async () => {
    const cli = (...args: string[]) => Bun.spawnSync([process.execPath, join(import.meta.dir, 'remote-grants.ts'), ...args], { env: { ...process.env, WHATSAPP_STORE_DIR: base } }).stdout.toString();
    expect(cli()).toContain('Claude');
    expect(cli('revoke', '--all')).toContain('3');
    const res = await http('/mcp', { method: 'POST', headers: grants.personal.mcp.headers, body: '{}' });
    expect(res.status).toBe(401);
  });
});
