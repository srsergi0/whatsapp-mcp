import { createHash, randomBytes } from 'node:crypto';
import {
  getOAuthProtectedResourceMetadataUrl, oauthMetadataResponse, OAuthError, OAuthErrorCode, requireBearerAuth, type McpServer,
} from '@modelcontextprotocol/server';
import { bridge, storeDir } from './bridge';
import { createMcpEndpoint, portFrom, readLimited } from './http';
import { createOAuthStore, sha256 } from './oauth-store';
import { createRemoteAccess, type GrantedSessions, type RemoteAccess } from './remote-access';
import { createRemoteFiles } from './remote-files';
import { createAdmin } from './remote-admin';
import { cleanName, createCookies, createLogins, LOGIN_TTL_MS } from './remote-login';
import { authorizePage, errorPage } from './remote-page';
import { type CallBridge, createPanel, linkedSessions } from './remote-panel';
import { canonicalSessionName, readSessionsRegistry } from './sessions';

const SCOPE = 'whatsapp';
const CODE_TTL_MS = 60_000;
const MAX_FORM = 16 * 1024;
const MAX_FILE = 64 * 1024 * 1024;
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
const BROWSER_ORIGINS = new Set(['https://claude.ai', 'https://claude.com']);

type Code = {
  clientId: string; redirectUri: string; challenge: string; sessions: GrantedSessions; expires: number; grantId?: string;
};

const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store', Pragma: 'no-cache' } });
const oauthError = (error: string, description: string, status = 400) => json({ error, error_description: description }, status);

function parseUrl(value: unknown): URL | undefined {
  try { return typeof value === 'string' ? new URL(value) : undefined; } catch { return undefined; }
}

/** https anywhere, http only on the client's own machine, or an app scheme such as cursor:// */
export function validRedirectUri(value: unknown): value is string {
  const url = parseUrl(value);
  if (!url || url.hash || url.username || url.password || (value as string).length > 500) return false;
  if (url.protocol === 'https:') return true;
  if (url.protocol === 'http:') return LOOPBACK.has(url.hostname);
  return (value as string).includes('://') && !/^(javascript|data|file|blob|vbscript|about|wss?|ftp|view-source):$/.test(url.protocol);
}

/** Exact match, except that native apps listen on a different loopback port each time (RFC 8252). */
export function redirectMatches(registered: string, requested: string): boolean {
  if (registered === requested) return true;
  const [a, b] = [parseUrl(registered), parseUrl(requested)];
  if (!a || !b || a.protocol !== 'http:' || !LOOPBACK.has(a.hostname) || !validRedirectUri(requested)) return false;
  a.port = b.port = '';
  return a.href === b.href;
}

export type RemoteOptions = {
  publicUrl: string;
  createMcpServer: (access: RemoteAccess) => McpServer;
  baseDir?: string;
  callBridge?: CallBridge;
  now?: () => number;
  log?: (message: string) => void;
};

const callRealBridge: CallBridge = async (action, params = {}, session) => (await bridge('action', { session, action, params })).data;

/** One visitor per address; with IPv6 a visitor has a whole /64. */
export function visitorKey(ip: string): string {
  if (!ip.includes(':') || ip.includes('.')) return ip;
  const [head, tail = ''] = ip.split('::');
  const start = head.split(':').filter(Boolean);
  const end = tail.split(':').filter(Boolean);
  const groups = ip.includes('::') ? [...start, ...Array(Math.max(0, 8 - start.length - end.length)).fill('0'), ...end] : start;
  return groups.slice(0, 4).map(group => group.replace(/^0+(?=.)/, '').toLowerCase()).join(':');
}

/** The whole remote server as a fetch handler: OAuth, administrator's panel, temporary files and /mcp. */
export function createRemoteHandler(options: RemoteOptions) {
  const { createMcpServer, baseDir = storeDir, callBridge = callRealBridge, now = Date.now, log } = options;
  const base = new URL(options.publicUrl);
  const local = base.protocol === 'http:' && LOOPBACK.has(base.hostname);
  if ((base.protocol !== 'https:' && !local) || base.pathname !== '/' || base.search || base.hash) {
    throw new Error('WHATSAPP_REMOTE_URL must be https://your-domain, without a path');
  }
  const origin = base.origin;
  const resource = new URL('/mcp', base);
  const store = createOAuthStore(baseDir, () => Math.floor(now() / 1000));
  const files = createRemoteFiles({ publicUrl: origin, isGrantActive: (id, session) => {
    const grant = store.getGrant(id);
    return !!grant && (session === undefined || Object.hasOwn(grant.sessions, session));
  }, baseDir, now });
  const codes = new Map<string, Code>();
  const handleMcp = createMcpEndpoint();
  const cookies = createCookies(local);
  const logins = createLogins({
    host: base.host,
    findSession: typed => {
      const name = canonicalSessionName(typed, baseDir);
      return Object.hasOwn(readSessionsRegistry(baseDir).sessions, name) ? name : undefined;
    },
    sendCode: (session, text) => callBridge('send_login_code', { text }, session),
    now, log,
  });
  const admin = createAdmin(store, logins.allow, now);
  const panel = createPanel({ origin, store, admin, logins, cookies, callBridge, readForm, baseDir, now });

  const metadata = {
    oauthMetadata: {
      issuer: origin,
      authorization_endpoint: `${origin}/authorize`,
      token_endpoint: `${origin}/token`,
      registration_endpoint: `${origin}/register`,
      revocation_endpoint: `${origin}/revoke`,
      response_types_supported: ['code'],
      response_modes_supported: ['query'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      revocation_endpoint_auth_methods_supported: ['none'],
      scopes_supported: [SCOPE],
      authorization_response_iss_parameter_supported: true,
    },
    resourceServerUrl: resource,
    scopesSupported: [SCOPE],
    resourceName: 'WhatsApp MCP',
    dangerouslyAllowInsecureIssuerUrl: local,
  };

  const gate = requireBearerAuth({
    requiredScopes: [SCOPE],
    expectedResource: resource,
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resource),
    verifier: {
      async verifyAccessToken(token) {
        const found = store.verifyAccess(token);
        if (!found) throw new OAuthError(OAuthErrorCode.InvalidToken, 'Token not valid or expired');
        return { token, clientId: found.grant.client_id, scopes: [SCOPE], expiresAt: found.expiresAt, resource, extra: { grantId: found.grant.id } };
      },
    },
  });

  function redirect(uri: string, params: Record<string, string | undefined>, headers: Record<string, string> = {}): Response {
    const url = new URL(uri);
    for (const [key, value] of Object.entries({ ...params, iss: origin })) if (value !== undefined) url.searchParams.set(key, value);
    return new Response(null, { status: 302, headers: { ...headers, Location: url.href, 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' } });
  }

  async function register(request: Request, ip: string): Promise<Response> {
    if (!logins.allow(`register:${ip}`, 60)) return oauthError('temporarily_unavailable', 'Too many registrations', 429);
    const raw = await readLimited(request, MAX_FORM);
    let body: any;
    try { body = JSON.parse(raw ?? ''); } catch {}
    if (!body || typeof body !== 'object') return oauthError('invalid_client_metadata', 'A JSON body is required');
    const uris = body.redirect_uris;
    if (!Array.isArray(uris) || !uris.length || uris.length > 10 || !uris.every(validRedirectUri)) {
      return oauthError('invalid_redirect_uri', 'redirect_uris must be https, loopback http or an app scheme');
    }
    const client = store.registerClient(cleanName(body.client_name), uris);
    return json({
      client_id: client.id,
      client_id_issued_at: Math.floor(now() / 1000),
      client_name: client.name,
      redirect_uris: uris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      scope: SCOPE,
    }, 201);
  }

  function authorize(url: URL, ip: string): Response {
    if (!logins.allow(`authorize:${ip}`, 60)) return errorPage('Demasiados intentos. Espera 15 minutos.', 429);
    const q = url.searchParams;
    const client = store.getClient(q.get('client_id') ?? '');
    const redirectUri = q.get('redirect_uri') ?? (client?.redirect_uris.length === 1 ? client.redirect_uris[0] : '');
    // Never redirect to an address that was not registered.
    if (!client || !client.redirect_uris.some(uri => redirectMatches(uri, redirectUri))) {
      return errorPage('La aplicación no está registrada aquí. Vuelve a conectarla desde el principio.');
    }
    const state = q.get('state') ?? undefined;
    const fail = (error: string, error_description: string) => redirect(redirectUri, { error, error_description, state });
    if (q.get('response_type') !== 'code') return fail('unsupported_response_type', 'Only code is supported');
    const codeChallenge = q.get('code_challenge') ?? '';
    if (q.get('code_challenge_method') !== 'S256' || !/^[\w-]{43}$/.test(codeChallenge)) return fail('invalid_request', 'PKCE with S256 is required');
    if (!validResource(q.getAll('resource'))) return fail('invalid_target', 'Unknown resource');
    if (!store.getAdmin()) return errorPage(`Este servidor todavía no tiene administrador. Créalo en ${origin}/setup y vuelve a conectar.`, 403);
    const authorizeRequest = { clientId: client.id, clientName: client.name, redirectUri, state, codeChallenge };
    const { login, secret } = logins.start(authorizeRequest);
    const page = authorizePage(login, authorizeRequest, []);
    // One cookie per login, so two sign-ins open at once do not cancel each other.
    page.headers.append('Set-Cookie', cookies.set(`login_${login.id}`, secret, LOGIN_TTL_MS / 1000));
    return page;
  }

  function validResource(values: string[]): boolean {
    return values.every(value => [resource.href, origin, origin + '/', resource.href + '/'].includes(value));
  }

  async function readForm(request: Request): Promise<URLSearchParams | undefined> {
    if (!(request.headers.get('content-type') ?? '').startsWith('application/x-www-form-urlencoded')) return undefined;
    const raw = await readLimited(request, MAX_FORM);
    return raw === undefined ? undefined : new URLSearchParams(raw);
  }

  async function signIn(request: Request, ip: string): Promise<Response> {
    const from = request.headers.get('origin');
    if (from && from !== origin) return errorPage('Solicitud no válida.', 403);
    const form = await readForm(request);
    const id = form?.get('login') ?? '';
    const login = /^[a-f0-9]{32}$/.test(id) ? logins.get(id, cookies.read(request, `login_${id}`)) : undefined;
    const asked = login?.request;
    if (!form || !login || !asked) return errorPage('Este inicio de sesión venció. Vuelve a conectar desde tu aplicación.');
    const page = (error?: string) => authorizePage(login, asked, login.verified ? linkedSessions(baseDir) : [], error);
    const leave = (params: Record<string, string | undefined>) => {
      logins.finish(login);
      return redirect(asked.redirectUri, { ...params, state: asked.state }, { 'Set-Cookie': cookies.set(`login_${login.id}`, '', 0) });
    };
    switch (form.get('step')) {
      case 'cancel': return leave({ error: 'access_denied' });
      case 'signin': {
        const error = await admin.checkPassword(form.get('username') ?? '', form.get('password') ?? '', ip);
        if (!error) login.verified = true;
        return page(error);
      }
      case 'approve': {
        if (!login.verified) return page('Inicia sesión primero.');
        const chosen = form.getAll('session');
        const sessions: GrantedSessions = Object.fromEntries(linkedSessions(baseDir).filter(s => chosen.includes(s.name)).map(s => [s.name, s.account]));
        if (!Object.keys(sessions).length) return page('Marca al menos una sesión.');
        const code = randomBytes(32).toString('base64url');
        for (const [key, value] of codes) if (value.expires <= now() - 10 * 60_000) codes.delete(key);
        codes.set(sha256(code), {
          clientId: asked.clientId, redirectUri: asked.redirectUri, challenge: asked.codeChallenge, sessions, expires: now() + CODE_TTL_MS,
        });
        return leave({ code });
      }
      default: return page();
    }
  }

  async function token(request: Request, ip: string): Promise<Response> {
    if (!logins.allow(`token:${ip}`, 600)) return oauthError('temporarily_unavailable', 'Too many requests', 429);
    const form = await readForm(request);
    if (!form) return oauthError('invalid_request', 'A form body is required');
    const clientId = form.get('client_id') ?? '';
    if (!store.getClient(clientId)) return oauthError('invalid_client', 'Unknown client', 401);
    if (!validResource(form.getAll('resource'))) return oauthError('invalid_target', 'Unknown resource');
    const success = (tokens: object) => json({ token_type: 'Bearer', scope: SCOPE, ...tokens });

    if (form.get('grant_type') === 'refresh_token') {
      const tokens = store.refresh(form.get('refresh_token') ?? '', clientId);
      return tokens ? success(tokens) : oauthError('invalid_grant', 'Refresh token not valid');
    }
    if (form.get('grant_type') !== 'authorization_code') return oauthError('unsupported_grant_type', 'Use authorization_code or refresh_token');

    const code = codes.get(sha256(form.get('code') ?? ''));
    const verifier = form.get('code_verifier') ?? '';
    if (!code || code.clientId !== clientId || code.redirectUri !== form.get('redirect_uri')
      || !/^[\w.~-]{43,128}$/.test(verifier) || createHash('sha256').update(verifier).digest('base64url') !== code.challenge) {
      return oauthError('invalid_grant', 'Authorization code not valid');
    }
    if (code.grantId) { // second use of a code: someone else has it
      store.revoke(code.grantId);
      return oauthError('invalid_grant', 'Authorization code already used');
    }
    if (code.expires <= now()) return oauthError('invalid_grant', 'Authorization code expired');
    const { grantId, tokens } = store.createGrant(clientId, code.sessions);
    code.grantId = grantId;
    return success(tokens);
  }

  async function handle(request: Request, address: string): Promise<Response> {
    const ip = visitorKey(address);
    const url = new URL(request.url);
    if (request.headers.get('host') !== base.host) return new Response('Forbidden', { status: 403 });
    const wellKnown = oauthMetadataResponse(request, metadata);
    if (wellKnown) return wellKnown;

    const route = `${request.method} ${url.pathname}`;
    if (route === 'GET /authorize') return authorize(url, ip);
    if (route === 'POST /authorize') return signIn(request, ip);
    if (route === 'POST /token') return token(request, ip);
    if (route === 'POST /register') return register(request, ip);
    if (route === 'POST /revoke') {
      const form = await readForm(request);
      if (form) store.revokeToken(form.get('token') ?? '', form.get('client_id') ?? '');
      return new Response(null, { status: 200 });
    }
    if (url.pathname === '/mcp') {
      // A person opening the address in a browser wants the panel.
      if (request.method === 'GET' && !request.headers.has('authorization') && request.headers.get('accept')?.includes('text/html')) {
        return new Response(null, { status: 302, headers: { Location: '/' } });
      }
      const from = request.headers.get('origin');
      if (from && from !== origin && !BROWSER_ORIGINS.has(from)) return new Response('Forbidden', { status: 403 });
      const auth = await gate(request);
      if (auth instanceof Response) return auth;
      const grant = store.getGrant(String(auth.extra?.grantId));
      if (!grant) return new Response('Unauthorized', { status: 401 });
      return handleMcp(request, grant.id, () => createMcpServer(createRemoteAccess(grant.id, () => store.getGrant(grant.id)?.sessions ?? {}, files, baseDir)));
    }
    return await panel.handle(request, ip) ?? await files.handle(request) ?? new Response('Not found', { status: 404 });
  }

  return { handle, store, trustsProxy: !local };
}

/**
 * Client address for the rate limits. Behind a proxy it comes from a header; with a list, such as
 * X-Forwarded-For, only the last entry was written by our own proxy.
 */
export function clientIp(request: Request, direct: string | undefined, header: string | undefined): string {
  const forwarded = header ? request.headers.get(header)?.split(',').at(-1)?.trim() : undefined;
  return (forwarded || direct || 'unknown').slice(0, 64);
}

export function startRemoteServer(createMcpServer: RemoteOptions['createMcpServer']) {
  const port = portFrom('WHATSAPP_REMOTE_PORT', 3940);
  const publicUrl = process.env.WHATSAPP_REMOTE_URL?.trim() || `http://127.0.0.1:${port}`;
  const hostname = process.env.WHATSAPP_REMOTE_HOST?.trim() || '127.0.0.1';
  const ipHeader = process.env.WHATSAPP_REMOTE_IP_HEADER?.trim() || 'cf-connecting-ip';
  const remote = createRemoteHandler({ publicUrl, createMcpServer });
  const server = Bun.serve({
    hostname, // loopback by default: only a tunnel or proxy on this machine reaches it
    port,
    idleTimeout: 120,
    maxRequestBodySize: MAX_FILE,
    async fetch(request, server) {
      const ip = clientIp(request, server.requestIP(request)?.address, remote.trustsProxy ? ipHeader : undefined);
      try {
        return await remote.handle(request, ip);
      } catch (error) {
        console.error(`Remote MCP error: ${error instanceof Error ? error.message : error}`);
        return new Response('Internal error', { status: 500 });
      }
    },
  });
  console.error(`WhatsApp remote MCP for ${publicUrl}/mcp listening on ${hostname}:${port}`);
  return server;
}
