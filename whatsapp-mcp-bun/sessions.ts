import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { storeDir as defaultBaseStoreDir } from './bridge';

export type SessionMeta = {
  name: string;
  dir: string;
  created_at?: string;
};

export type SessionsRegistry = {
  default_session: string;
  sessions: Record<string, SessionMeta>;
};

let cached: { path: string; mtimeMs: number; reg: SessionsRegistry } | null = null;

function fallbackRegistry(): SessionsRegistry {
  return {
    default_session: 'default',
    sessions: {
      default: { name: 'default', dir: '.' },
    },
  };
}

export function clearSessionsRegistryCache() {
  cached = null;
}

export function readSessionsRegistry(baseDir = defaultBaseStoreDir): SessionsRegistry {
  const regPath = join(baseDir, 'sessions.json');
  if (!existsSync(regPath)) return fallbackRegistry();
  try {
    const mtimeMs = statSync(regPath).mtimeMs;
    if (cached && cached.path === regPath && cached.mtimeMs === mtimeMs) return cached.reg;
    const parsed = JSON.parse(readFileSync(regPath, 'utf8')) as Partial<SessionsRegistry>;
    const sessions: Record<string, SessionMeta> = {
      default: { name: 'default', dir: '.' },
      ...(parsed.sessions ?? {}),
    };
    const defaultSession = parsed.default_session && sessions[parsed.default_session]
      ? parsed.default_session
      : 'default';
    const reg: SessionsRegistry = { default_session: defaultSession, sessions };
    cached = { path: regPath, mtimeMs, reg };
    return reg;
  } catch {
    return fallbackRegistry();
  }
}

export function normalizeSessionRef(raw?: string): string {
  return raw?.trim().toLowerCase() ?? '';
}

/**
 * Extra names for existing sessions, from WHATSAPP_SESSION_ALIASES="personal=default,ventas=empresa".
 * A real session always wins over an alias with the same name.
 */
export function canonicalSessionName(raw?: string, baseDir = defaultBaseStoreDir): string {
  const name = normalizeSessionRef(raw);
  if (!name || Object.hasOwn(readSessionsRegistry(baseDir).sessions, name)) return name;
  for (const pair of (process.env.WHATSAPP_SESSION_ALIASES ?? '').split(',')) {
    const [alias, target] = pair.split('=').map(normalizeSessionRef);
    if (alias === name && target) return target;
  }
  return name;
}

/** Name shown to people: the alias when the session has one. */
export function sessionLabel(name: string, baseDir = defaultBaseStoreDir): string {
  const aliases = (process.env.WHATSAPP_SESSION_ALIASES ?? '').split(',').map(pair => normalizeSessionRef(pair.split('=')[0]));
  return aliases.find(alias => alias && alias !== name && canonicalSessionName(alias, baseDir) === name) ?? name;
}

/**
 * Resolves a session name (or empty/undefined -> active default session) to its isolated
 * store directory inside the shared bridge store root.
 */
export function resolveSessionStoreDir(
  session?: string,
  baseDir = defaultBaseStoreDir,
): { session: string; dir: string } {
  const reg = readSessionsRegistry(baseDir);
  const requested = canonicalSessionName(session, baseDir);
  const name = requested || reg.default_session || 'default';
  const entry = Object.hasOwn(reg.sessions, name) ? reg.sessions[name] : undefined;
  if (entry) {
    const dir = !entry.dir || entry.dir === '.' ? baseDir : join(baseDir, entry.dir);
    return { session: name, dir };
  }
  if (name === 'default') return { session: 'default', dir: baseDir };
  // Allow newly created session dir even before registry cache refreshes
  if (/^[a-z0-9][a-z0-9_-]{0,31}$/.test(name)) {
    const candidate = join(baseDir, 'sessions', name);
    if (existsSync(candidate)) return { session: name, dir: candidate };
  }
  const available = Object.keys(reg.sessions).sort().join(', ');
  throw new Error(`Sesión "${session}" no encontrada (disponibles: ${available}). Usa sessions(action="list") o session_pair(session="${name}", phone="...").`);
}
