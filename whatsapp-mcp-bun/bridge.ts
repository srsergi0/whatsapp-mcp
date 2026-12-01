import { spawn } from 'node:child_process';
import { closeSync, existsSync, openSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const bridgeDir = fileURLToPath(new URL('../whatsapp-bridge', import.meta.url));
const bridgeBinary = join(bridgeDir, process.platform === 'win32' ? 'whatsapp-bridge.exe' : 'whatsapp-bridge');

export const storeDir = process.env.WHATSAPP_STORE_DIR
  ?? join(bridgeDir, 'store');

const explicitPort = process.env.WHATSAPP_BRIDGE_PORT ? Number(process.env.WHATSAPP_BRIDGE_PORT) : undefined;
if (explicitPort !== undefined && (!Number.isInteger(explicitPort) || explicitPort < 1 || explicitPort > 65535)) {
  throw new Error('WHATSAPP_BRIDGE_PORT must be a port between 1 and 65535');
}

async function resolvePort(): Promise<number> {
  if (explicitPort !== undefined) return explicitPort;
  try {
    const raw = (await readFile(join(storeDir, 'api-port'), 'utf8')).trim();
    const parsed = Number(raw);
    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) return parsed;
  } catch {
    // Fall back to default port when api-port does not exist yet
  }
  return 8080;
}

async function readToken(): Promise<string> {
  return (await readFile(join(storeDir, 'api-token'), 'utf8')).trim();
}

function isBridgeOfflineError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as NodeJS.ErrnoException).code;
  if (code === 'ENOENT' || code === 'ECONNREFUSED' || code === 'ConnectionRefused') return true;
  const msg = error.message.toLowerCase();
  return msg.includes('unable to connect') || msg.includes('connection refused') || msg.includes('fetch failed') || msg.includes('econnrefused');
}

async function isBridgeAlive(): Promise<boolean> {
  try {
    const [port, token] = await Promise.all([resolvePort(), readToken()]);
    const response = await fetch(`http://127.0.0.1:${port}/api/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ action: 'get_session_status' }),
      signal: AbortSignal.timeout(1_500),
    });
    return response.ok;
  } catch {
    return false;
  }
}

let startingBridge: Promise<void> | null = null;

async function ensureBridgeRunning(): Promise<void> {
  if (process.env.WHATSAPP_AUTO_START_BRIDGE === '0') {
    throw new Error('WhatsApp bridge is not running. Start whatsapp-bridge and retry.');
  }
  if (startingBridge) return startingBridge;

  startingBridge = (async () => {
    if (await isBridgeAlive()) return;
    if (!existsSync(bridgeBinary)) {
      throw new Error(`WhatsApp bridge binary not found at ${bridgeBinary}. Run scripts/install.ps1 (Windows) or scripts/install.sh (macOS/Linux).`);
    }

    const logPath = join(bridgeDir, 'bridge.log');
    const logFd = openSync(logPath, 'a');
    try {
      const child = spawn(bridgeBinary, [], {
        cwd: bridgeDir,
        detached: true,
        stdio: ['ignore', logFd, logFd],
        windowsHide: true,
        env: process.env,
      });
      child.unref();
    } finally {
      closeSync(logFd);
    }

    const deadline = Date.now() + 12_000;
    while (Date.now() < deadline) {
      if (await isBridgeAlive()) return;
      await Bun.sleep(250);
    }
    throw new Error(`Started WhatsApp bridge (${bridgeBinary}) but its local API did not respond in time. Check ${logPath}.`);
  })().finally(() => {
    startingBridge = null;
  });

  return startingBridge;
}

async function sendBridgeRequest(route: string, body: unknown) {
  const [port, token] = await Promise.all([resolvePort(), readToken()]);
  const response = await fetch(`http://127.0.0.1:${port}/api/${route}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  const payload = await response.json().catch(() => undefined);
  if (!response.ok || !payload?.success) {
    throw new Error(payload?.message ?? `Bridge returned HTTP ${response.status}`);
  }
  return payload;
}

export async function bridge(route: string, body: unknown) {
  try {
    return await sendBridgeRequest(route, body);
  } catch (error) {
    if (!isBridgeOfflineError(error)) throw error;
    await ensureBridgeRunning();
    return await sendBridgeRequest(route, body);
  }
}
