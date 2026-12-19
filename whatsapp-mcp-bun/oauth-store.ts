import { Database } from 'bun:sqlite';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { storeDir } from './bridge';
import type { GrantedSessions } from './remote-access';

export const ACCESS_TTL_S = 60 * 60;
export const REFRESH_TTL_S = 30 * 24 * 60 * 60;
// A client that loses the answer to a refresh repeats it; only later reuse means the token was copied.
const REUSE_GRACE_S = 30;
const MAX_CLIENTS = 500;

export type Client = { id: string; name: string; redirect_uris: string[] };
export type Grant = { id: string; client_id: string; client_name: string; sessions: GrantedSessions; created_at: number; last_used_at: number };
export type Admin = { username: string; password_hash: string };
export type Tokens = { access_token: string; refresh_token: string; expires_in: number };
export type OAuthStore = ReturnType<typeof createOAuthStore>;

export const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

/** Administrator, clients, grants and tokens. Passwords and tokens are stored only as hashes. */
export function createOAuthStore(baseDir = storeDir, now = () => Math.floor(Date.now() / 1000)) {
  mkdirSync(baseDir, { recursive: true, mode: 0o700 });
  const path = join(baseDir, 'oauth.db');
  const db = new Database(path, { create: true });
  chmodSync(path, 0o600); // before WAL: its files copy these permissions
  db.run('PRAGMA journal_mode = WAL');
  db.run('PRAGMA busy_timeout = 5000');
  db.run('PRAGMA foreign_keys = ON');
  db.run('CREATE TABLE IF NOT EXISTS clients (id TEXT PRIMARY KEY, name TEXT NOT NULL, redirect_uris TEXT NOT NULL, created_at INTEGER NOT NULL)');
  db.run(`CREATE TABLE IF NOT EXISTS grants (id TEXT PRIMARY KEY, client_id TEXT NOT NULL REFERENCES clients(id),
    sessions TEXT NOT NULL, created_at INTEGER NOT NULL, last_used_at INTEGER NOT NULL)`);
  db.run(`CREATE TABLE IF NOT EXISTS tokens (hash TEXT PRIMARY KEY, grant_id TEXT NOT NULL REFERENCES grants(id) ON DELETE CASCADE,
    kind TEXT NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER)`);
  db.run('CREATE TABLE IF NOT EXISTS admin (id INTEGER PRIMARY KEY CHECK (id = 1), username TEXT NOT NULL, password_hash TEXT NOT NULL)');

  type TokenRow = { grant_id: string; expires_at: number; used_at: number | null };
  const findToken = (token: string, kind: 'access' | 'refresh') => db.query<TokenRow, [string, string]>(
    'SELECT grant_id, expires_at, used_at FROM tokens WHERE hash = ? AND kind = ?',
  ).get(sha256(token), kind);

  function getGrant(id: string): Grant | undefined {
    const row = db.query<Omit<Grant, 'sessions'> & { sessions: string }, [string]>(
      'SELECT g.*, c.name AS client_name FROM grants g JOIN clients c ON c.id = g.client_id WHERE g.id = ?',
    ).get(id);
    return row ? { ...row, sessions: JSON.parse(row.sessions) } : undefined;
  }

  function issue(grantId: string): Tokens {
    const tokens = { access_token: `wa_at_${randomBytes(32).toString('base64url')}`, refresh_token: `wa_rt_${randomBytes(32).toString('base64url')}` };
    const insert = db.query('INSERT INTO tokens (hash, grant_id, kind, expires_at) VALUES (?, ?, ?, ?)');
    insert.run(sha256(tokens.access_token), grantId, 'access', now() + ACCESS_TTL_S);
    insert.run(sha256(tokens.refresh_token), grantId, 'refresh', now() + REFRESH_TTL_S);
    return { ...tokens, expires_in: ACCESS_TTL_S };
  }

  const revoke = (grantId: string) => db.run('DELETE FROM grants WHERE id = ?', [grantId]).changes > 0;

  function prune() {
    db.run('DELETE FROM tokens WHERE expires_at <= ?', [now()]);
    db.run('DELETE FROM grants WHERE NOT EXISTS (SELECT 1 FROM tokens t WHERE t.grant_id = grants.id)');
  }

  return {
    getAdmin: () => db.query<Admin, []>('SELECT username, password_hash FROM admin').get() ?? undefined,
    /** Creates the only administrator; false when there already is one. */
    createAdmin: (username: string, hash: string) => db.run('INSERT OR IGNORE INTO admin VALUES (1, ?, ?)', [username, hash]).changes > 0,
    replaceAdmin: (username: string, hash: string) => { db.run('INSERT OR REPLACE INTO admin VALUES (1, ?, ?)', [username, hash]); },
    registerClient(name: string, redirectUris: string[]): Client {
      prune();
      // Registration is open, so it is bounded: the oldest clients nobody authorized go first.
      db.run(`DELETE FROM clients WHERE id IN (SELECT id FROM clients c WHERE NOT EXISTS (SELECT 1 FROM grants g WHERE g.client_id = c.id)
        ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET ?)`, [MAX_CLIENTS - 1]);
      const client = { id: randomUUID(), name, redirect_uris: redirectUris };
      db.run('INSERT INTO clients VALUES (?, ?, ?, ?)', [client.id, name, JSON.stringify(redirectUris), now()]);
      return client;
    },
    getClient(id: string): Client | undefined {
      const row = db.query<{ id: string; name: string; redirect_uris: string }, [string]>('SELECT * FROM clients WHERE id = ?').get(id);
      return row ? { id: row.id, name: row.name, redirect_uris: JSON.parse(row.redirect_uris) } : undefined;
    },
    createGrant: db.transaction((clientId: string, sessions: GrantedSessions): { grantId: string; tokens: Tokens } => {
      const grantId = randomUUID();
      db.run('INSERT INTO grants VALUES (?, ?, ?, ?, ?)', [grantId, clientId, JSON.stringify(sessions), now(), now()]);
      return { grantId, tokens: issue(grantId) };
    }),
    /** Open connections notice it on their next call. False when the access no longer exists. */
    setGrantSessions: (id: string, sessions: GrantedSessions) => db.run('UPDATE grants SET sessions = ? WHERE id = ?', [JSON.stringify(sessions), id]).changes > 0,
    verifyAccess(token: string): { grant: Grant; expiresAt: number } | undefined {
      const row = findToken(token, 'access');
      if (!row || row.expires_at <= now()) return undefined;
      const grant = getGrant(row.grant_id);
      if (!grant) return undefined;
      if (now() - grant.last_used_at > 60) db.run('UPDATE grants SET last_used_at = ? WHERE id = ?', [now(), grant.id]);
      return { grant, expiresAt: row.expires_at };
    },
    /** Swaps a refresh token for a new pair. Reusing an old one revokes the whole grant. */
    refresh: db.transaction((token: string, clientId: string): Tokens | undefined => {
      const row = findToken(token, 'refresh');
      if (!row || row.expires_at <= now()) return undefined;
      if (getGrant(row.grant_id)?.client_id !== clientId) return undefined;
      if (row.used_at !== null && now() - row.used_at > REUSE_GRACE_S) {
        revoke(row.grant_id);
        return undefined;
      }
      db.run('UPDATE tokens SET used_at = coalesce(used_at, ?) WHERE hash = ?', [now(), sha256(token)]);
      db.run('UPDATE grants SET last_used_at = ? WHERE id = ?', [now(), row.grant_id]);
      db.run('DELETE FROM tokens WHERE expires_at <= ?', [now()]);
      return issue(row.grant_id);
    }),
    revokeToken(token: string, clientId: string) {
      const row = findToken(token, 'refresh') ?? findToken(token, 'access');
      if (row && getGrant(row.grant_id)?.client_id === clientId) revoke(row.grant_id);
    },
    getGrant,
    revoke,
    listGrants(): Grant[] {
      prune();
      return db.query<{ id: string }, []>('SELECT id FROM grants ORDER BY last_used_at DESC').all().map(row => getGrant(row.id)!);
    },
    close: () => db.close(),
  };
}
