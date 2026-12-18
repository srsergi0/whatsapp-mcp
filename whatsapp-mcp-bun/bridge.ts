import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const repoDir = fileURLToPath(new URL('..', import.meta.url));
export const bridgeDir = join(repoDir, 'whatsapp-bridge');
export const bridgeBinary = join(bridgeDir, process.platform === 'win32' ? 'whatsapp-bridge.exe' : 'whatsapp-bridge');
export const proxyBinary = join(bridgeDir, process.platform === 'win32' ? 'whatsapp-mcp-proxy.exe' : 'whatsapp-mcp-proxy');

export const storeDir = process.env.WHATSAPP_STORE_DIR
  ?? join(bridgeDir, 'store');

// Exit code returned by whatsapp-bridge when another instance already holds store/bridge.lock.
export const BRIDGE_ALREADY_RUNNING_EXIT_CODE = 42;

const DEFAULT_PROBE_TIMEOUT_MS = 5_000;
const DEFAULT_START_TIMEOUT_MS = 20_000;
const DEFAULT_POLL_INTERVAL_MS = 250;

export interface BridgeLockInfo {
  pid: number;
  port?: number;
  started_at?: string;
}

export interface BridgeOptions {
  storeDir?: string;
  bridgeDir?: string;
  bridgeBinary?: string;
  explicitPort?: number;
  probeTimeoutMs?: number;
  startTimeoutMs?: number;
  pollIntervalMs?: number;
  env?: NodeJS.ProcessEnv;
}

export type BridgeProbeResult =
  | { status: 'alive'; port: number }
  | { status: 'timeout' }
  | { status: 'offline' };

function parseValidPort(raw: string | number | undefined): number | undefined {
  if (raw === undefined || raw === '') return undefined;
  const parsed = typeof raw === 'number' ? raw : Number(raw.trim());
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error('WHATSAPP_BRIDGE_PORT must be a port between 1 and 65535');
  }
  return parsed;
}

// Validate upfront if set at startup, matching previous behavior.
parseValidPort(process.env.WHATSAPP_BRIDGE_PORT);

function resolveExplicitPort(opts?: BridgeOptions): number | undefined {
  if (opts?.explicitPort !== undefined) return parseValidPort(opts.explicitPort);
  const env = opts?.env ?? process.env;
  return parseValidPort(env.WHATSAPP_BRIDGE_PORT);
}

let updateBarrier: Promise<unknown> | null = null;
export function setUpdateBarrier(promise: Promise<unknown> | null) {
  updateBarrier = promise;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function isLinuxZombie(pid: number): boolean {
  if (process.platform !== 'linux') return false;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const closeParen = stat.lastIndexOf(')');
    if (closeParen >= 0 && closeParen + 2 < stat.length) {
      const state = stat[closeParen + 2];
      return state === 'Z' || state === 'X' || state === 'x';
    }
  } catch {
    // Process exited or /proc is unavailable
  }
  return false;
}

export function readBridgeLockInfo(dir = storeDir): BridgeLockInfo | null {
  try {
    const raw = readFileSync(join(dir, 'bridge.lock'), 'utf8').trim();
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<BridgeLockInfo>;
    if (typeof parsed.pid !== 'number' || !Number.isInteger(parsed.pid) || parsed.pid <= 0) {
      return null;
    }
    const info: BridgeLockInfo = { pid: parsed.pid };
    if (typeof parsed.port === 'number' && Number.isInteger(parsed.port) && parsed.port >= 1 && parsed.port <= 65535) {
      info.port = parsed.port;
    }
    if (typeof parsed.started_at === 'string' && parsed.started_at) {
      info.started_at = parsed.started_at;
    }
    return info;
  } catch {
    return null;
  }
}

export function isBridgeProcessAlive(info: BridgeLockInfo | null, expectedBinary = bridgeBinary): boolean {
  if (!info || !isPidAlive(info.pid)) return false;
  if (process.platform === 'linux') {
    if (isLinuxZombie(info.pid)) return false;
    try {
      const cmdline = readFileSync(`/proc/${info.pid}/cmdline`, 'utf8');
      if (cmdline) {
        const expectedName = basename(expectedBinary).toLowerCase();
        const normalizedCmdline = cmdline.toLowerCase();
        if (expectedName && !normalizedCmdline.includes(expectedName)) {
          return false;
        }
      }
    } catch {
      // Fall back to kill(pid, 0) when /proc/<pid>/cmdline cannot be inspected
    }
  }
  return true;
}

async function readPortFile(dir: string): Promise<number | undefined> {
  try {
    const raw = (await readFile(join(dir, 'api-port'), 'utf8')).trim();
    const parsed = Number(raw);
    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) return parsed;
  } catch {
    // Missing or unreadable api-port
  }
  return undefined;
}

async function resolveKnownPort(opts?: BridgeOptions): Promise<number | undefined> {
  const explicit = resolveExplicitPort(opts);
  if (explicit !== undefined) return explicit;

  const dir = opts?.storeDir ?? storeDir;
  const binary = opts?.bridgeBinary ?? bridgeBinary;
  const lockInfo = readBridgeLockInfo(dir);
  if (lockInfo?.port && isBridgeProcessAlive(lockInfo, binary)) {
    return lockInfo.port;
  }

  const filePort = await readPortFile(dir);
  if (filePort !== undefined) return filePort;
  if (lockInfo?.port) return lockInfo.port;
  return undefined;
}

export async function resolvePort(opts?: BridgeOptions): Promise<number> {
  return (await resolveKnownPort(opts)) ?? 8080;
}

async function readToken(dir = storeDir): Promise<string> {
  return (await readFile(join(dir, 'api-token'), 'utf8')).trim();
}

function isTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const name = error.name.toLowerCase();
  const msg = error.message.toLowerCase();
  return name === 'timeouterror' || name === 'aborterror' || msg.includes('timed out') || msg.includes('timeout') || msg.includes('aborted');
}

function isBridgeOfflineError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (isTimeoutError(error)) return false;
  const code = (error as NodeJS.ErrnoException).code;
  if (code === 'ENOENT' || code === 'ECONNREFUSED' || code === 'ConnectionRefused' || code === 'EBRIDGE_UNAUTHORIZED') return true;
  const msg = error.message.toLowerCase();
  return msg.includes('unable to connect') || msg.includes('connection refused') || msg.includes('fetch failed') || msg.includes('econnrefused');
}

async function candidateProbePorts(opts?: BridgeOptions): Promise<{ ports: number[]; isFallback: boolean }> {
  const explicit = resolveExplicitPort(opts);
  if (explicit !== undefined) return { ports: [explicit], isFallback: false };

  const dir = opts?.storeDir ?? storeDir;
  const binary = opts?.bridgeBinary ?? bridgeBinary;
  const ports: number[] = [];
  const add = (port: number | undefined) => {
    if (port !== undefined && !ports.includes(port)) ports.push(port);
  };

  const lockInfo = readBridgeLockInfo(dir);
  if (lockInfo?.port && isBridgeProcessAlive(lockInfo, binary)) {
    add(lockInfo.port);
  }
  add(await readPortFile(dir));
  add(lockInfo?.port);
  if (ports.length === 0) return { ports: [8080], isFallback: true };
  return { ports, isFallback: false };
}

export async function probeBridge(opts?: BridgeOptions): Promise<BridgeProbeResult> {
  const dir = opts?.storeDir ?? storeDir;
  let token: string;
  try {
    token = await readToken(dir);
  } catch {
    return { status: 'offline' };
  }
  if (!token) return { status: 'offline' };

  const timeoutMs = opts?.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const { ports, isFallback } = await candidateProbePorts(opts);
  let sawTimeout = false;

  for (const port of ports) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/health`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.ok) {
        return { status: 'alive', port };
      }
      // Backwards compatibility with older whatsapp-bridge binaries lacking /api/health.
      if (response.status === 404) {
        const legacy = await fetch(`http://127.0.0.1:${port}/api/action`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ action: 'get_session_status' }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (legacy.ok) {
          return { status: 'alive', port };
        }
      }
    } catch (error) {
      if (!isFallback && isTimeoutError(error)) {
        sawTimeout = true;
      }
    }
  }

  return sawTimeout ? { status: 'timeout' } : { status: 'offline' };
}

export async function isBridgeAlive(opts?: BridgeOptions): Promise<boolean> {
  return (await probeBridge(opts)).status === 'alive';
}

export async function stopBridgeGracefully(timeoutMs = 5_000, opts?: BridgeOptions): Promise<boolean> {
  const dir = opts?.storeDir ?? storeDir;
  const binary = opts?.bridgeBinary ?? bridgeBinary;
  const lockInfo = readBridgeLockInfo(dir);
  const probe = await probeBridge(opts);
  if (probe.status !== 'alive' && !isBridgeProcessAlive(lockInfo, binary)) {
    return true;
  }

  try {
    const port = probe.status === 'alive' ? probe.port : await resolvePort(opts);
    const token = await readToken(dir);
    await fetch(`http://127.0.0.1:${port}/api/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ action: 'shutdown' }),
      signal: AbortSignal.timeout(2_000),
    }).catch(() => undefined);
  } catch {
    return false;
  }

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const stillHttpAlive = await isBridgeAlive({ ...opts, probeTimeoutMs: Math.min(opts?.probeTimeoutMs ?? 1_500, 1_500) });
    const stillProcessAlive = isBridgeProcessAlive(lockInfo, binary);
    if (!stillHttpAlive && !stillProcessAlive) {
      await Bun.sleep(100);
      return true;
    }
    await Bun.sleep(200);
  }
  const finalHttpAlive = await isBridgeAlive({ ...opts, probeTimeoutMs: Math.min(opts?.probeTimeoutMs ?? 1_500, 1_500) });
  return !finalHttpAlive && !isBridgeProcessAlive(lockInfo, binary);
}

interface StartLockHandle {
  path: string;
  token: string;
  onExit: () => void;
}

function unlinkStartLockIfOwned(path: string, token: string) {
  try {
    const raw = readFileSync(path, 'utf8');
    const parsed = JSON.parse(raw) as { token?: string };
    if (parsed.token === token) {
      unlinkSync(path);
    }
  } catch {
    // Already removed or replaced
  }
}

function acquireStartLock(path: string, staleMs: number): StartLockHandle | null {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const token = randomUUID();
  const payload = JSON.stringify({ pid: process.pid, ts: Date.now(), token }) + '\n';

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(path, payload, { flag: 'wx', mode: 0o600 });
      const onExit = () => unlinkStartLockIfOwned(path, token);
      process.once('exit', onExit);
      return { path, token, onExit };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return null;
      let stale = false;
      try {
        const parsed = JSON.parse(readFileSync(path, 'utf8')) as { pid?: number; ts?: number };
        const holderPid = typeof parsed.pid === 'number' ? parsed.pid : 0;
        const holderTs = typeof parsed.ts === 'number' ? parsed.ts : 0;
        const holderAlive = holderPid > 0 && isPidAlive(holderPid) && !isLinuxZombie(holderPid);
        const expired = holderTs <= 0 || Date.now() - holderTs > staleMs;
        stale = !holderAlive || expired;
      } catch {
        stale = true;
      }
      if (!stale) return null;
      try {
        unlinkSync(path);
      } catch {
        // Another process cleaned it up first
      }
    }
  }
  return null;
}

function releaseStartLock(handle: StartLockHandle | null) {
  if (!handle) return;
  process.removeListener('exit', handle.onExit);
  unlinkStartLockIfOwned(handle.path, handle.token);
}

const startingBridges = new Map<string, Promise<void>>();

export async function ensureBridgeRunning(opts?: BridgeOptions): Promise<void> {
  const dir = opts?.storeDir ?? storeDir;
  const key = resolve(dir);
  const existing = startingBridges.get(key);
  if (existing) return existing;

  const task = ensureBridgeRunningOnce(opts).finally(() => {
    if (startingBridges.get(key) === task) {
      startingBridges.delete(key);
    }
  });
  startingBridges.set(key, task);
  return task;
}

async function ensureBridgeRunningOnce(opts?: BridgeOptions): Promise<void> {
  const dir = opts?.storeDir ?? storeDir;
  const cwd = opts?.bridgeDir ?? bridgeDir;
  const binary = opts?.bridgeBinary ?? bridgeBinary;
  const env = opts?.env ?? process.env;
  const startTimeoutMs = opts?.startTimeoutMs ?? DEFAULT_START_TIMEOUT_MS;
  const pollIntervalMs = opts?.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const logPath = join(cwd, 'bridge.log');

  const initialProbe = await probeBridge(opts);
  if (initialProbe.status === 'alive') return;

  if (env.WHATSAPP_AUTO_START_BRIDGE === '0') {
    throw new Error('WhatsApp bridge is not running. Start whatsapp-bridge and retry.');
  }

  const probeTimeoutMs = opts?.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const deadline = Date.now() + startTimeoutMs;
  const startLockPath = join(dir, 'bridge-start.lock');
  const startLockStaleMs = Math.max(startTimeoutMs + 10_000, 30_000);
  const explicit = resolveExplicitPort(opts);
  const boundedProbe = () => {
    const remaining = deadline - Date.now();
    return probeBridge({ ...opts, probeTimeoutMs: Math.min(probeTimeoutMs, Math.max(200, remaining)) });
  };

  let probe: BridgeProbeResult | null = initialProbe;
  while (Date.now() < deadline) {
    const currentProbe = probe ?? await boundedProbe();
    probe = null;
    if (currentProbe.status === 'alive') return;

    // Never spawn a second bridge when bridge.lock points to an already-running process
    // (still initializing or temporarily slow under load).
    const lockInfo = readBridgeLockInfo(dir);
    if (isBridgeProcessAlive(lockInfo, binary) || currentProbe.status === 'timeout') {
      await Bun.sleep(pollIntervalMs);
      continue;
    }

    const startLock = acquireStartLock(startLockPath, startLockStaleMs);
    if (!startLock) {
      // Another MCP process is already starting the bridge; wait for it to become ready.
      await Bun.sleep(pollIntervalMs);
      continue;
    }

    try {
      const recheck = await boundedProbe();
      if (recheck.status === 'alive') return;
      if (recheck.status === 'timeout' || isBridgeProcessAlive(readBridgeLockInfo(dir), binary)) {
        await Bun.sleep(pollIntervalMs);
        continue;
      }

      if (!existsSync(binary)) {
        throw new Error(`WhatsApp bridge binary not found at ${binary}. Run scripts/install.ps1 (Windows) or scripts/install.sh (macOS/Linux).`);
      }

      mkdirSync(dir, { recursive: true, mode: 0o700 });
      mkdirSync(cwd, { recursive: true });
      const childEnv: NodeJS.ProcessEnv = { ...env };
      if (opts?.storeDir) childEnv.WHATSAPP_STORE_DIR = opts.storeDir;
      if (explicit !== undefined) childEnv.WHATSAPP_BRIDGE_PORT = String(explicit);

      let childExited: { code: number | null; signal: NodeJS.Signals | null } | null = null;
      let childError: Error | null = null;

      const logFd = openSync(logPath, 'a');
      try {
        const child = spawn(binary, [], {
          cwd,
          detached: true,
          stdio: ['ignore', logFd, logFd],
          windowsHide: true,
          env: childEnv,
        });
        child.once('error', err => {
          childError = err;
        });
        child.once('exit', (code, signal) => {
          childExited = { code, signal };
        });
        child.unref();
      } finally {
        closeSync(logFd);
      }

      while (Date.now() < deadline) {
        const ready = await boundedProbe();
        if (ready.status === 'alive') return;
        if (childError) {
          throw new Error(`Failed to start WhatsApp bridge (${binary}): ${childError.message}`);
        }
        if (childExited) {
          // If another instance won the OS lock (exit 42) or is alive, keep waiting for it.
          const afterExit = await boundedProbe();
          if (afterExit.status === 'alive') return;
          if (
            childExited.code === BRIDGE_ALREADY_RUNNING_EXIT_CODE
            || isBridgeProcessAlive(readBridgeLockInfo(dir), binary)
          ) {
            await Bun.sleep(pollIntervalMs);
            continue;
          }
          throw new Error(
            `WhatsApp bridge (${binary}) exited unexpectedly (code=${childExited.code}, signal=${childExited.signal}). Check ${logPath}.`,
          );
        }
        await Bun.sleep(pollIntervalMs);
      }
    } finally {
      releaseStartLock(startLock);
    }
  }

  if ((await probeBridge(opts)).status === 'alive') return;
  const finalLock = readBridgeLockInfo(dir);
  if (isBridgeProcessAlive(finalLock, binary)) {
    throw new Error(
      `WhatsApp bridge (pid ${finalLock!.pid}) is already running but did not respond in time. Refusing to start a duplicate bridge. Check ${logPath}.`,
    );
  }
  throw new Error(`Started WhatsApp bridge (${binary}) but its local API did not respond in time. Check ${logPath}.`);
}

async function sendBridgeRequest(route: string, body: unknown, opts?: BridgeOptions, allowDefaultPort = false) {
  const dir = opts?.storeDir ?? storeDir;
  const [knownPort, token] = await Promise.all([resolveKnownPort(opts), readToken(dir)]);
  const port = knownPort ?? (allowDefaultPort ? 8080 : undefined);
  if (port === undefined) {
    throw Object.assign(new Error('WhatsApp bridge port file not available yet'), { code: 'ENOENT' });
  }
  const response = await fetch(`http://127.0.0.1:${port}/api/${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  if (response.status === 401) {
    throw Object.assign(new Error('Bridge returned HTTP 401'), { code: 'EBRIDGE_UNAUTHORIZED' });
  }
  const payload = await response.json().catch(() => undefined);
  if (!response.ok || !payload?.success) {
    throw new Error(payload?.message ?? `Bridge returned HTTP ${response.status}`);
  }
  return payload;
}

export async function bridge(route: string, body: unknown, opts?: BridgeOptions) {
  if (updateBarrier) {
    await updateBarrier.catch(() => undefined);
  }
  try {
    return await sendBridgeRequest(route, body, opts, false);
  } catch (error) {
    if (!isBridgeOfflineError(error)) throw error;
    await ensureBridgeRunning(opts);
    return await sendBridgeRequest(route, body, opts, true);
  }
}
