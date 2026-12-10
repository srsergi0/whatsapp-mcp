import { chmodSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// A session's webhook lives next to its data: <session dir>/webhook.json (mode 600), so it scales to any
// number of sessions and is managed from the MCP (`sessions` tool), not from environment variables.
export const WEBHOOK_FILE = 'webhook.json';

type Env = Record<string, string | undefined>;
export type WebhookSource = 'session' | 'env_session' | 'global';
export type WebhookRoute = { url: string; source: WebhookSource };

// Validates and normalizes a webhook URL. Errors never echo the URL (it may embed a secret).
export function validateWebhookUrl(raw: string): string {
  const value = raw.trim();
  let url: URL;
  try { url = new URL(value); } catch { throw new Error('webhook_url no es una URL válida (usa https://…).'); }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('webhook_url debe empezar por https:// o http://.');
  return url.toString();
}

// Safe to show and log: scheme + host and, if present, the `wh_…` id; the rest of the path, the query
// and any credentials are hidden. E.g. https://hooks.example.com/…/wh_ab12/…
export function maskWebhookUrl(raw: string): string {
  let url: URL;
  try { url = new URL(raw); } catch { return '(URL no válida)'; }
  const segments = url.pathname.split('/').filter(Boolean);
  const i = segments.findIndex(s => /^wh_[A-Za-z0-9]+$/.test(s));
  const shown = i < 0 ? (segments.length ? ['…'] : []) : [...(i > 0 ? ['…'] : []), segments[i], ...(i < segments.length - 1 ? ['…'] : [])];
  const path = shown.map(s => `/${s}`).join('');
  return `${url.protocol}//${url.host}${path}${url.search ? '?…' : ''}`;
}

const cache = new Map<string, { stamp: string; url?: string }>();

// Reads <dir>/webhook.json; cached by mtime+size, so polling hundreds of sessions costs one stat each.
export function readSessionWebhook(dir: string): string | undefined {
  const path = join(dir, WEBHOOK_FILE);
  let stamp: string;
  try {
    const st = statSync(path);
    stamp = `${st.mtimeMs}:${st.size}`;
  } catch {
    cache.delete(path);
    return undefined;
  }
  const hit = cache.get(path);
  if (hit?.stamp === stamp) return hit.url;
  let url: string | undefined;
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as { url?: unknown };
    url = typeof raw.url === 'string' && raw.url.trim() ? validateWebhookUrl(raw.url) : undefined;
  } catch {
    console.error(`Webhook config ignorada: ${path} no es válido`);
  }
  cache.set(path, { stamp, url });
  return url;
}

export function writeSessionWebhook(dir: string, rawUrl: string): string {
  const url = validateWebhookUrl(rawUrl);
  const path = join(dir, WEBHOOK_FILE);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ url, updated_at: new Date().toISOString() })}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600); // umask-proof
  renameSync(tmp, path); // atomic: the service never reads a half-written file
  return url;
}

export function clearSessionWebhook(dir: string): boolean {
  try { unlinkSync(join(dir, WEBHOOK_FILE)); return true; } catch { return false; }
}

// Deprecated: WEBHOOK_URL_<SESSION> from .env.local still works as a fallback below the session's own config.
export function webhookEnvKey(session: string) {
  return `WEBHOOK_URL_${session.toUpperCase().replace(/[^A-Z0-9]/g, '_')}`;
}

// Session config wins, then the deprecated WEBHOOK_URL_<SESSION>, then the global WEBHOOK_URL.
export function webhookRouteFor(session: string, dir: string, env: Env = process.env): WebhookRoute | undefined {
  const own = readSessionWebhook(dir);
  if (own) return { url: own, source: 'session' };
  const legacy = env[webhookEnvKey(session)]?.trim();
  if (legacy) return { url: legacy, source: 'env_session' };
  const global = env.WEBHOOK_URL?.trim();
  return global ? { url: global, source: 'global' } : undefined;
}

// What the MCP shows for a session: masked URL and where it comes from, never the URL itself.
export function describeWebhook(session: string, dir: string, env: Env = process.env) {
  const route = webhookRouteFor(session, dir, env);
  if (!route) return { configured: false };
  return { configured: true, url: maskWebhookUrl(route.url), source: route.source };
}
