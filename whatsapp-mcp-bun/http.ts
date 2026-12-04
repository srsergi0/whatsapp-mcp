import { randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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
  touchedAt: number;
};

function loadToken(): Buffer {
  mkdirSync(storeDir, { recursive: true, mode: 0o700 });
  const path = join(storeDir, 'mcp-token');
  try {
    writeFileSync(path, randomBytes(32).toString('hex') + '\n', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const token = readFileSync(path, 'utf8').trim();
  if (!/^[a-f0-9]{64}$/.test(token)) throw new Error('Invalid MCP token file');
  return Buffer.from(`Bearer ${token}`);
}

function rpcError(status: number, message: string) {
  return Response.json({ jsonrpc: '2.0', id: null, error: { code: -32000, message } }, { status });
}

export function startHttpServer(createMcpServer: () => McpServer) {
  const port = Number(process.env.WHATSAPP_MCP_PORT ?? 3939);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid WHATSAPP_MCP_PORT');

  const token = loadToken();
  const sessions = new Map<string, Session>();
  const host = `127.0.0.1:${port}`;
  const hosts = new Set([host, `localhost:${port}`]);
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
      if (supplied.length !== token.length || !timingSafeEqual(supplied, token)) {
        return new Response('Unauthorized', { status: 401, headers: { 'WWW-Authenticate': 'Bearer' } });
      }

      const id = request.headers.get('mcp-session-id');
      if (id) {
        const session = sessions.get(id);
        if (!session) return rpcError(404, 'Session not found');
        session.touchedAt = Date.now();
        return session.transport.handleRequest(request);
      }

      if (request.method !== 'POST') return rpcError(400, 'Session ID required');
      const body = await request.json().catch(() => undefined);
      if (!isInitializeRequest(body)) return rpcError(400, 'Initialize the MCP session first');
      if (sessions.size >= MAX_SESSIONS) return rpcError(503, 'Too many MCP sessions');

      const server = createMcpServer();
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: () => crypto.randomUUID(),
        enableJsonResponse: true,
        maxRequestBodySize: MAX_BODY,
        onsessioninitialized: sessionId => { sessions.set(sessionId, { transport, touchedAt: Date.now() }); },
        onsessionclosed: sessionId => { sessions.delete(sessionId); },
      });
      await server.connect(transport);
      try {
        return await transport.handleRequest(request, { parsedBody: body });
      } finally {
        if (!transport.sessionId) await server.close();
      }
    },
  });

  const reaper = setInterval(() => {
    const cutoff = Date.now() - IDLE_MS;
    for (const [id, session] of sessions) {
      if (session.touchedAt >= cutoff) continue;
      sessions.delete(id);
      void session.transport.close();
    }
  }, 60_000);
  reaper.unref();
  console.error(`WhatsApp MCP listening at http://${host}/mcp`);
  return http;
}
