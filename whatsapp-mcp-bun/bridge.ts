import { fileURLToPath } from 'node:url';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export const storeDir = process.env.WHATSAPP_STORE_DIR
  ?? fileURLToPath(new URL('../whatsapp-bridge/store', import.meta.url));

const port = Number(process.env.WHATSAPP_BRIDGE_PORT ?? 8080);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('WHATSAPP_BRIDGE_PORT must be a port between 1 and 65535');
}

export async function bridge(route: string, body: unknown) {
  const token = await readFile(join(storeDir, 'api-token'), 'utf8')
    .then(value => value.trim())
    .catch(error => {
      if (error.code === 'ENOENT') throw new Error('Arranca el puente Go y termina la vinculación.');
      throw error;
    });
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
