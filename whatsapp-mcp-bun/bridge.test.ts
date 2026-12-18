import { afterEach, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BRIDGE_ALREADY_RUNNING_EXIT_CODE,
  bridge,
  ensureBridgeRunning,
  isBridgeAlive,
  isBridgeProcessAlive,
  probeBridge,
  readBridgeLockInfo,
  resolvePort,
  stopBridgeGracefully,
  type BridgeOptions,
} from './bridge';

const tempDirs: string[] = [];
const spawnsLogs: string[] = [];
const activePids = new Set<number>();

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function getFreePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(err => (err ? reject(err) : resolve(port)));
    });
  });
}

function trackBridgePidFromLock(storeDir: string) {
  const info = readBridgeLockInfo(storeDir);
  if (info?.pid) activePids.add(info.pid);
}

/**
 * Creates an executable fake whatsapp-bridge script (run by Bun) that records every spawn
 * attempt into `spawns.log`, enforces a single-instance lock file (mirroring Go's flock
 * behavior and exit code 42), exposes /api/health and /api/action, and supports optional
 * startup/health delays via env vars.
 */
function createFakeBridge(rootDir: string, options: {
  scriptName?: string;
  startupDelayMs?: number;
  healthDelayFile?: string;
  forceExitCode?: number;
} = {}) {
  const bridgeDir = join(rootDir, 'bridge');
  const storeDir = join(rootDir, 'store');
  const spawnsLog = join(rootDir, 'spawns.log');
  spawnsLogs.push(spawnsLog);
  const binaryPath = join(bridgeDir, options.scriptName ?? 'fake-whatsapp-bridge.ts');
  const bunPath = process.execPath;

  const script = `#!${bunPath}
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';

const storeDir = process.env.WHATSAPP_STORE_DIR!;
const spawnsLog = ${JSON.stringify(spawnsLog)};
const startupDelayMs = ${options.startupDelayMs ?? 0};
const healthDelayFile = ${JSON.stringify(options.healthDelayFile ?? '')};
const forceExitCode = ${options.forceExitCode ?? 'null'};

mkdirSync(storeDir, { recursive: true });
appendFileSync(spawnsLog, JSON.stringify({ pid: process.pid, ts: Date.now() }) + '\\n');

if (forceExitCode !== null) {
  process.exit(forceExitCode);
}

const lockPath = join(storeDir, 'bridge.lock');
const guardPath = join(storeDir, 'bridge.lock.guard');

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

// Acquire single-instance guard (mirrors OS flock in Go whatsapp-bridge).
let acquired = false;
for (let i = 0; i < 2; i++) {
  try {
    writeFileSync(guardPath, String(process.pid), { flag: 'wx', mode: 0o600 });
    acquired = true;
    break;
  } catch (err: any) {
    if (err?.code !== 'EEXIST') throw err;
    const holder = Number(readFileSync(guardPath, 'utf8').trim()) || 0;
    if (holder && holder !== process.pid && pidAlive(holder)) {
      process.exit(${BRIDGE_ALREADY_RUNNING_EXIT_CODE});
    }
    try { unlinkSync(guardPath); } catch {}
  }
}
if (!acquired) {
  process.exit(${BRIDGE_ALREADY_RUNNING_EXIT_CODE});
}

const startedAt = new Date().toISOString();
writeFileSync(lockPath, JSON.stringify({ pid: process.pid, started_at: startedAt }) + '\\n', { mode: 0o600 });

const cleanup = () => {
  try { writeFileSync(lockPath, ''); } catch {}
  try {
    if (readFileSync(guardPath, 'utf8').trim() === String(process.pid)) unlinkSync(guardPath);
  } catch {}
};

const tokenPath = join(storeDir, 'api-token');
let token = '';
if (existsSync(tokenPath)) {
  token = readFileSync(tokenPath, 'utf8').trim();
} else {
  token = 'a'.repeat(64);
  writeFileSync(tokenPath, token + '\\n', { mode: 0o600 });
}

if (startupDelayMs > 0) {
  await Bun.sleep(startupDelayMs);
}

const explicitPort = process.env.WHATSAPP_BRIDGE_PORT ? Number(process.env.WHATSAPP_BRIDGE_PORT) : 0;
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: explicitPort,
  async fetch(req) {
    if (req.headers.get('authorization') !== 'Bearer ' + token) {
      return new Response('Unauthorized', { status: 401 });
    }
    const url = new URL(req.url);
    if (url.pathname === '/api/health') {
      if (healthDelayFile && existsSync(healthDelayFile)) {
        const ms = Number(readFileSync(healthDelayFile, 'utf8').trim()) || 0;
        if (ms > 0) await Bun.sleep(ms);
      }
      return Response.json({ success: true, status: 'ok', pid: process.pid, port: server.port, version: 'test' });
    }
    if (url.pathname === '/api/action') {
      const body = await req.json() as { action?: string };
      if (body.action === 'shutdown') {
        setTimeout(() => {
          server.stop(true);
          try { unlinkSync(join(storeDir, 'api-port')); } catch {}
          cleanup();
          process.exit(0);
        }, 50);
        return Response.json({ success: true, message: 'shutting down', data: { pid: process.pid } });
      }
      return Response.json({
        success: true,
        message: 'ok',
        data: {
          session: 'default',
          connected: true,
          logged_in: true,
          bridge_pid: process.pid,
          bridge_port: server.port,
        },
      });
    }
    return new Response('Not found', { status: 404 });
  },
});

const portTmp = join(storeDir, 'api-port.' + process.pid + '.tmp');
writeFileSync(portTmp, String(server.port) + '\\n', { mode: 0o600 });
renameSync(portTmp, join(storeDir, 'api-port'));
writeFileSync(lockPath, JSON.stringify({ pid: process.pid, port: server.port, started_at: startedAt }) + '\\n', { mode: 0o600 });

for (const sig of ['SIGTERM', 'SIGINT'] as const) {
  process.once(sig, () => {
    server.stop(true);
    cleanup();
    process.exit(0);
  });
}
`;

  rmSync(bridgeDir, { recursive: true, force: true });
  Bun.spawnSync(['mkdir', '-p', bridgeDir, storeDir]);
  writeFileSync(binaryPath, script, 'utf8');
  chmodSync(binaryPath, 0o755);

  const opts: BridgeOptions = {
    storeDir,
    bridgeDir,
    bridgeBinary: binaryPath,
    probeTimeoutMs: 1_500,
    startTimeoutMs: 8_000,
    pollIntervalMs: 50,
    env: { ...process.env, WHATSAPP_BRIDGE_PORT: '', WHATSAPP_AUTO_START_BRIDGE: '1' },
  };
  return { bridgeDir, storeDir, spawnsLog, binaryPath, opts };
}

function readSpawns(spawnsLog: string): Array<{ pid: number; ts: number }> {
  if (!existsSync(spawnsLog)) return [];
  return readFileSync(spawnsLog, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(line => JSON.parse(line));
}

afterEach(() => {
  while (spawnsLogs.length) {
    for (const entry of readSpawns(spawnsLogs.pop()!)) {
      activePids.add(entry.pid);
    }
  }
  for (const pid of activePids) {
    try { process.kill(pid, 'SIGKILL'); } catch {}
  }
  activePids.clear();
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('single-bridge lifecycle and cross-process reuse', () => {
  test('concurrent in-process ensureBridgeRunning calls spawn strictly one bridge', async () => {
    const root = makeTempDir('wa-bridge-inproc-');
    const { storeDir, spawnsLog, opts } = createFakeBridge(root, { startupDelayMs: 200 });

    await Promise.all(Array.from({ length: 8 }, () => ensureBridgeRunning(opts)));
    trackBridgePidFromLock(storeDir);

    const spawns = readSpawns(spawnsLog);
    expect(spawns).toHaveLength(1);

    const responses = await Promise.all(
      Array.from({ length: 4 }, () => bridge('action', { action: 'get_session_status' }, opts)),
    );
    const pids = new Set(responses.map(r => r.data.bridge_pid));
    expect(pids.size).toBe(1);
    expect([...pids][0]).toBe(spawns[0].pid);

    expect(await stopBridgeGracefully(4_000, opts)).toBe(true);
    expect(await isBridgeAlive(opts)).toBe(false);
  });

  test('concurrent multi-process MCP clients spawn strictly one bridge and all reuse it', async () => {
    const root = makeTempDir('wa-bridge-multiproc-');
    const { storeDir, bridgeDir, binaryPath, spawnsLog, opts } = createFakeBridge(root, { startupDelayMs: 250 });

    const workerScript = join(root, 'worker.ts');
    writeFileSync(
      workerScript,
      `import { bridge } from ${JSON.stringify(join(import.meta.dir, 'bridge.ts'))};
const opts = {
  storeDir: ${JSON.stringify(storeDir)},
  bridgeDir: ${JSON.stringify(bridgeDir)},
  bridgeBinary: ${JSON.stringify(binaryPath)},
  probeTimeoutMs: 1500,
  startTimeoutMs: 10000,
  pollIntervalMs: 50,
  env: { ...process.env, WHATSAPP_BRIDGE_PORT: '', WHATSAPP_AUTO_START_BRIDGE: '1' },
};
const res = await bridge('action', { action: 'get_session_status' }, opts);
console.log(JSON.stringify(res.data));
`,
      'utf8',
    );

    // Launch 5 independent OS processes simultaneously against the cold store.
    const procs = Array.from({ length: 5 }, () =>
      Bun.spawn([process.execPath, workerScript], { stdout: 'pipe', stderr: 'pipe' }),
    );
    const results = await Promise.all(
      procs.map(async p => {
        const [code, stdout, stderr] = await Promise.all([
          p.exited,
          new Response(p.stdout).text(),
          new Response(p.stderr).text(),
        ]);
        return { code, stdout: stdout.trim(), stderr: stderr.trim() };
      }),
    );
    trackBridgePidFromLock(storeDir);

    for (const r of results) {
      expect(r.code).toBe(0);
    }
    const parsed = results.map(r => JSON.parse(r.stdout));
    const seenPids = new Set(parsed.map(d => d.bridge_pid));
    const seenPorts = new Set(parsed.map(d => d.bridge_port));
    expect(seenPids.size).toBe(1);
    expect(seenPorts.size).toBe(1);

    // Strictly ONE bridge process was ever spawned across all 5 racing clients.
    const spawns = readSpawns(spawnsLog);
    expect(spawns).toHaveLength(1);
    expect([...seenPids][0]).toBe(spawns[0].pid);

    expect(await stopBridgeGracefully(4_000, opts)).toBe(true);
  });

  test('slow/stalled live bridge NEVER causes a duplicate bridge spawn (Dec 15 regression)', async () => {
    const root = makeTempDir('wa-bridge-slow-');
    const healthDelayFile = join(root, 'health-delay-ms');
    const { storeDir, spawnsLog, opts } = createFakeBridge(root, { healthDelayFile });

    await ensureBridgeRunning(opts);
    trackBridgePidFromLock(storeDir);
    const initialSpawns = readSpawns(spawnsLog);
    expect(initialSpawns).toHaveLength(1);
    const originalPid = initialSpawns[0].pid;

    // Simulate a heavy CPU/IO stall where /api/health takes longer than probeTimeoutMs.
    writeFileSync(healthDelayFile, '900', 'utf8');
    const shortProbeOpts: BridgeOptions = {
      ...opts,
      probeTimeoutMs: 150,
      startTimeoutMs: 600,
      pollIntervalMs: 50,
    };

    const probe = await probeBridge(shortProbeOpts);
    expect(probe.status).toBe('timeout');

    // Calling ensureBridgeRunning during the stall MUST refuse to spawn a duplicate!
    await expect(ensureBridgeRunning(shortProbeOpts)).rejects.toThrow(/already running|Refusing to start a duplicate/i);
    expect(readSpawns(spawnsLog)).toHaveLength(1);

    // Once the stall clears, the original single bridge is reused seamlessly.
    rmSync(healthDelayFile, { force: true });
    await ensureBridgeRunning(opts);
    const res = await bridge('action', { action: 'get_session_status' }, opts);
    expect(res.data.bridge_pid).toBe(originalPid);
    expect(readSpawns(spawnsLog)).toHaveLength(1);

    expect(await stopBridgeGracefully(4_000, opts)).toBe(true);
  });

  test('recovers cleanly from stale bridge.lock (dead PID) and stale api-port', async () => {
    const root = makeTempDir('wa-bridge-stale-');
    const { storeDir, spawnsLog, binaryPath, opts } = createFakeBridge(root);

    const deadPort = await getFreePort();
    writeFileSync(join(storeDir, 'api-port'), `${deadPort}\n`, 'utf8');
    writeFileSync(
      join(storeDir, 'bridge.lock'),
      JSON.stringify({ pid: 99999999, port: deadPort, started_at: new Date(0).toISOString() }) + '\n',
      'utf8',
    );
    expect(isBridgeProcessAlive(readBridgeLockInfo(storeDir), binaryPath)).toBe(false);

    await ensureBridgeRunning(opts);
    trackBridgePidFromLock(storeDir);

    const spawns = readSpawns(spawnsLog);
    expect(spawns).toHaveLength(1);
    const port = await resolvePort(opts);
    const res = await bridge('action', { action: 'get_session_status' }, opts);
    expect(res.data.bridge_pid).toBe(spawns[0].pid);
    expect(res.data.bridge_port).toBe(port);

    expect(await stopBridgeGracefully(4_000, opts)).toBe(true);
  });

  test('reuses existing bridge when a racing spawn exits with code 42 (already running)', async () => {
    const root = makeTempDir('wa-bridge-exit42-');
    const { storeDir, opts: primaryOpts } = createFakeBridge(root, {
      scriptName: 'primary-bridge.ts',
      startupDelayMs: 350,
    });
    const { binaryPath: exit42Binary } = createFakeBridge(join(root, 'alt'), {
      scriptName: 'exit42-bridge.ts',
      forceExitCode: BRIDGE_ALREADY_RUNNING_EXIT_CODE,
    });

    // Start the real bridge in the background (it takes 350ms to bind its port),
    // and concurrently run ensureBridgeRunning with a binary that exits with code 42.
    const primaryStart = ensureBridgeRunning(primaryOpts);
    await Bun.sleep(50);
    const racingStart = ensureBridgeRunning({
      ...primaryOpts,
      bridgeBinary: exit42Binary,
      startTimeoutMs: 6_000,
    });

    await Promise.all([primaryStart, racingStart]);
    trackBridgePidFromLock(storeDir);

    expect(await isBridgeAlive(primaryOpts)).toBe(true);
    expect(await stopBridgeGracefully(4_000, primaryOpts)).toBe(true);
  });

  test('shared HTTP MCP server reuses the single bridge across multiple concurrent client sessions', async () => {
    const root = makeTempDir('wa-bridge-http-proxy-');
    const { storeDir, bridgeDir, binaryPath, spawnsLog, opts } = createFakeBridge(root, { startupDelayMs: 100 });
    const mcpPort = await getFreePort();

    // Start an isolated HTTP MCP server process pointing at the temp storeDir & fake bridge.
    const serverScript = join(root, 'http-mcp-server.ts');
    writeFileSync(
      serverScript,
      `import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { startHttpServer } from ${JSON.stringify(join(import.meta.dir, 'http.ts'))};
import { bridge } from ${JSON.stringify(join(import.meta.dir, 'bridge.ts'))};

const bridgeOpts = {
  storeDir: ${JSON.stringify(storeDir)},
  bridgeDir: ${JSON.stringify(bridgeDir)},
  bridgeBinary: ${JSON.stringify(binaryPath)},
  probeTimeoutMs: 1500,
  startTimeoutMs: 8000,
  pollIntervalMs: 50,
  env: { ...process.env, WHATSAPP_BRIDGE_PORT: '', WHATSAPP_AUTO_START_BRIDGE: '1' },
};

const http = startHttpServer(() => {
  const server = new McpServer({ name: 'test-whatsapp', version: '0.0.1' });
  server.registerTool('session_status', { description: 'status', inputSchema: z.object({}) }, async () => {
    const res = await bridge('action', { action: 'get_session_status' }, bridgeOpts);
    return { content: [{ type: 'text', text: JSON.stringify(res.data) }] };
  });
  return server;
});
process.once('SIGTERM', () => { http.stop(true); process.exit(0); });
`,
      'utf8',
    );

    const mcpProc = Bun.spawn([process.execPath, serverScript], {
      env: { ...process.env, WHATSAPP_STORE_DIR: storeDir, WHATSAPP_MCP_PORT: String(mcpPort) },
      stdout: 'pipe',
      stderr: 'pipe',
    });
    activePids.add(mcpProc.pid);

    try {
      // Wait for mcp-token and HTTP server to be ready.
      const tokenPath = join(storeDir, 'mcp-token');
      let mcpToken = '';
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        if (existsSync(tokenPath)) {
          mcpToken = readFileSync(tokenPath, 'utf8').trim();
          if (mcpToken.length === 64) break;
        }
        await Bun.sleep(50);
      }
      expect(mcpToken).toHaveLength(64);

      const url = `http://127.0.0.1:${mcpPort}/mcp`;
      const runMcpSession = async () => {
        const initRes = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            Authorization: `Bearer ${mcpToken}`,
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'proxy-client', version: '1.0' } },
          }),
        });
        expect(initRes.status).toBe(200);
        const sessionId = initRes.headers.get('mcp-session-id');
        expect(sessionId).toBeTruthy();

        const callRes = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
            Authorization: `Bearer ${mcpToken}`,
            'Mcp-Session-Id': sessionId!,
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: { name: 'session_status', arguments: {} },
          }),
        });
        expect(callRes.status).toBe(200);
        const payload = await callRes.json() as { result: { content: Array<{ text: string }> } };
        return JSON.parse(payload.result.content[0].text) as { bridge_pid: number; bridge_port: number };
      };

      // 4 concurrent HTTP MCP clients + 2 direct stdio-style bridge() callers all hit the same bridge.
      const [httpResults, directResults] = await Promise.all([
        Promise.all(Array.from({ length: 4 }, () => runMcpSession())),
        Promise.all(Array.from({ length: 2 }, () => bridge('action', { action: 'get_session_status' }, opts))),
      ]);
      trackBridgePidFromLock(storeDir);

      const allPids = new Set([
        ...httpResults.map(r => r.bridge_pid),
        ...directResults.map(r => r.data.bridge_pid),
      ]);
      expect(allPids.size).toBe(1);
      expect(readSpawns(spawnsLog)).toHaveLength(1);
    } finally {
      try { mcpProc.kill('SIGTERM'); } catch {}
      await mcpProc.exited;
      await stopBridgeGracefully(4_000, opts);
    }
  });
});
