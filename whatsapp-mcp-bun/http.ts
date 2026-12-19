import { randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  isInitializeRequest,
  WebStandardStreamableHTTPServerTransport,
  type McpServer,
} from '@modelcontextprotocol/server';
import { storeDir } from './bridge';

const MAX_SESSIONS = 256;
const IDLE_MS = 12 * 60 * 60 * 1000;
const MAX_BODY = 1024 * 1024;

type Session = {
  transport: WebStandardStreamableHTTPServerTransport;
  owner: string;
  touchedAt: number;
};

// The local key is new on every start and only valid while this process runs. It is written after the
// port is bound, so a second server that fails to start never replaces the key of the running one.
function publishToken(token: string) {
  mkdirSync(storeDir, { recursive: true, mode: 0o700 });
  const path = join(storeDir, 'mcp-token');
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, token + '\n', { mode: 0o600 });
  renameSync(tmp, path);
}

function rpcError(status: number, message: string) {
  return Response.json({ jsonrpc: '2.0', id: null, error: { code: -32000, message } }, { status });
}

export function portFrom(name: string, fallback: number): number {
  const port = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error(`Invalid ${name}`);
  return port;
}

/** Reads a body up to max bytes; undefined when it is larger. */
export async function readLimited(request: Request, max: number): Promise<string | undefined> {
  if (Number(request.headers.get('content-length') ?? 0) > max) return undefined;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of request.body ?? []) {
    size += chunk.byteLength;
    if (size > max) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** MCP Streamable HTTP sessions. Each one belongs to an owner and is invisible to the others. */
export function createMcpEndpoint() {
  const sessions = new Map<string, Session>();
  const reaper = setInterval(() => {
    const cutoff = Date.now() - IDLE_MS;
    for (const [id, session] of sessions) {
      if (session.touchedAt >= cutoff) continue;
      sessions.delete(id);
      void session.transport.close();
    }
  }, 60_000);
  reaper.unref();

  return async (request: Request, owner: string, createMcpServer: () => McpServer): Promise<Response> => {
    const id = request.headers.get('mcp-session-id');
    if (id) {
      const session = sessions.get(id);
      if (!session || session.owner !== owner) return rpcError(404, 'Session not found');
      session.touchedAt = Date.now();
      return session.transport.handleRequest(request);
    }

    if (request.method !== 'POST') return rpcError(400, 'Session ID required');
    const raw = await readLimited(request, MAX_BODY);
    if (raw === undefined) return rpcError(413, 'Request too large');
    let body: unknown;
    try { body = JSON.parse(raw); } catch {}
    if (!isInitializeRequest(body)) return rpcError(400, 'Initialize the MCP session first');
    if (sessions.size >= MAX_SESSIONS) return rpcError(503, 'Too many MCP sessions');

    const server = createMcpServer();
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => crypto.randomUUID(),
      enableJsonResponse: true,
      maxRequestBodySize: MAX_BODY,
      onsessioninitialized: sessionId => { sessions.set(sessionId, { transport, owner, touchedAt: Date.now() }); },
      onsessionclosed: sessionId => { sessions.delete(sessionId); },
    });
    await server.connect(transport);
    try {
      return await transport.handleRequest(request, { parsedBody: body });
    } finally {
      if (!transport.sessionId) await server.close();
    }
  };
}

export function startHttpServer(createMcpServer: () => McpServer) {
  const port = portFrom('WHATSAPP_MCP_PORT', 3939);
  const token = randomBytes(32).toString('hex');
  const expected = Buffer.from(`Bearer ${token}`);
  const host = `127.0.0.1:${port}`;
  const hosts = new Set([host, `localhost:${port}`]);
  const handle = createMcpEndpoint();
  const http = Bun.serve({
    hostname: '127.0.0.1',
    port,
    idleTimeout: 60,
    maxRequestBodySize: MAX_BODY,
    async fetch(request) {
      if (new URL(request.url).pathname !== '/mcp') return new Response('Not found', { status: 404 });
      if (!hosts.has(request.headers.get('host') ?? '') || request.headers.has('origin')) {
        return new Response('Forbidden', { status: 403 });
      }
      const supplied = Buffer.from(request.headers.get('authorization') ?? '');
      if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
        return new Response('Unauthorized', { status: 401, headers: { 'WWW-Authenticate': 'Bearer' } });
      }
      return handle(request, 'local', createMcpServer);
    },
  });
  publishToken(token);
  console.error(`WhatsApp MCP listening at http://${host}/mcp`);
  return http;
}
