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

// Per-session delivery options, stored in the same webhook.json. Defaults keep the original behaviour:
// only messages from others, groups included.
export type WebhookOptions = {
  include_from_me: boolean; // also deliver what the owner sends from their phone (never what the bridge/MCP sent)
  ignore_groups: boolean; // drop group messages...
  allow_groups: string[]; // ...except these group JIDs
};
export const DEFAULT_WEBHOOK_OPTIONS: WebhookOptions = { include_from_me: false, ignore_groups: false, allow_groups: [] };
type SessionWebhookConfig = WebhookOptions & { url?: string };

export function normalizeGroupJids(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  const out = new Set<string>();
  for (const raw of list) {
    const jid = String(raw).trim().toLowerCase();
    if (!/^[0-9-]+@g\.us$/.test(jid)) throw new Error(`allow_groups: "${jid}" no es un JID de grupo (…@g.us).`);
    out.add(jid);
  }
  return [...out];
}

function parseOptions(raw: Record<string, unknown>): WebhookOptions {
  let allow: string[] = [];
  try { allow = normalizeGroupJids(raw.allow_groups); } catch {}
  return { include_from_me: raw.include_from_me === true, ignore_groups: raw.ignore_groups === true, allow_groups: allow };
}

const cache = new Map<string, { stamp: string; config: SessionWebhookConfig }>();

// Reads <dir>/webhook.json; cached by mtime+size, so polling hundreds of sessions costs one stat each.
export function readSessionWebhookConfig(dir: string): SessionWebhookConfig {
  const path = join(dir, WEBHOOK_FILE);
  let stamp: string;
  try {
    const st = statSync(path);
    stamp = `${st.mtimeMs}:${st.size}`;
  } catch {
    cache.delete(path);
    return { ...DEFAULT_WEBHOOK_OPTIONS };
  }
  const hit = cache.get(path);
  if (hit?.stamp === stamp) return hit.config;
  let config: SessionWebhookConfig = { ...DEFAULT_WEBHOOK_OPTIONS };
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    config = parseOptions(raw);
    if (typeof raw.url === 'string' && raw.url.trim()) config.url = validateWebhookUrl(raw.url);
  } catch {
    console.error(`Webhook config ignorada: ${path} no es válido`);
  }
  cache.set(path, { stamp, config });
  return config;
}

export function readSessionWebhook(dir: string): string | undefined {
  return readSessionWebhookConfig(dir).url;
}

export function readWebhookOptions(dir: string): WebhookOptions {
  const { url: _url, ...options } = readSessionWebhookConfig(dir);
  return options;
}

function writeConfig(dir: string, config: SessionWebhookConfig) {
  const path = join(dir, WEBHOOK_FILE);
  const isDefault = !config.url && !config.include_from_me && !config.ignore_groups && !config.allow_groups.length;
  cache.delete(path);
  if (isDefault) { try { unlinkSync(path); } catch {} return; }
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ ...config, updated_at: new Date().toISOString() })}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600); // umask-proof
  renameSync(tmp, path); // atomic: the service never reads a half-written file
  const st = statSync(path);
  cache.set(path, { stamp: `${st.mtimeMs}:${st.size}`, config }); // same-ms rewrite of equal size must not serve stale
}

// Sets the URL and keeps the session's options.
export function writeSessionWebhook(dir: string, rawUrl: string): string {
  const url = validateWebhookUrl(rawUrl);
  writeConfig(dir, { ...readWebhookOptions(dir), url });
  return url;
}

// Changes only the given options; the URL (and the other options) stay.
export function writeWebhookOptions(dir: string, patch: Partial<WebhookOptions>): WebhookOptions {
  const current = readSessionWebhookConfig(dir);
  const next: SessionWebhookConfig = { ...current };
  if (patch.include_from_me !== undefined) next.include_from_me = patch.include_from_me;
  if (patch.ignore_groups !== undefined) next.ignore_groups = patch.ignore_groups;
  if (patch.allow_groups !== undefined) next.allow_groups = normalizeGroupJids(patch.allow_groups);
  writeConfig(dir, next);
  const { url: _url, ...options } = next;
  return options;
}

// Removes the URL; options that differ from the defaults are kept (they also apply to a fallback URL).
export function clearSessionWebhook(dir: string): boolean {
  const current = readSessionWebhookConfig(dir);
  if (!current.url) return false;
  writeConfig(dir, { ...current, url: undefined });
  return true;
}

// Whether a chat reaches the webhook: direct chats, and groups by the session's filter. Never channels,
// statuses or broadcast lists.
export function chatAllowed(options: WebhookOptions, chatJid: string): boolean {
  if (/@(newsletter|broadcast)$/i.test(chatJid)) return false;
  if (!options.ignore_groups || !chatJid.endsWith('@g.us')) return true;
  return options.allow_groups.includes(chatJid.toLowerCase());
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
  const options = readWebhookOptions(dir);
  if (!route) return { configured: false, options };
  return { configured: true, url: maskWebhookUrl(route.url), source: route.source, options };
}
