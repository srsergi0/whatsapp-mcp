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
 * Resolves a session name (or empty/undefined -> active default session) to its isolated
 * store directory inside the shared bridge store root.
 */
export function resolveSessionStoreDir(
  session?: string,
  baseDir = defaultBaseStoreDir,
): { session: string; dir: string } {
  const reg = readSessionsRegistry(baseDir);
  const requested = normalizeSessionRef(session);
  const name = requested || reg.default_session || 'default';
  const entry = reg.sessions[name];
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
