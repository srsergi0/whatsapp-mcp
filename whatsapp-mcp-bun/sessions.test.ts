import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { clearDirectoryCache, searchGroups } from './directory';
import { clearSessionsRegistryCache, resolveSessionStoreDir } from './sessions';

const tempDirs: string[] = [];

afterEach(() => {
  clearDirectoryCache();
  clearSessionsRegistryCache();
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('multi-session store resolution & isolation', () => {
  test('resolves default and named sessions from sessions.json with clean fallback', () => {
    const base = mkdtempSync(join(tmpdir(), 'wa-sess-test-'));
    tempDirs.push(base);

    // Without sessions.json -> defaults cleanly to base dir
    expect(resolveSessionStoreDir(undefined, base)).toEqual({ session: 'default', dir: base });

    // With multi-session registry
    const workDir = join(base, 'sessions', 'trabajo');
    mkdirSync(workDir, { recursive: true });
    writeFileSync(join(base, 'sessions.json'), JSON.stringify({
      default_session: 'trabajo',
      sessions: {
        default: { name: 'default', dir: '.' },
        trabajo: { name: 'trabajo', dir: 'sessions/trabajo' },
      },
    }));
    clearSessionsRegistryCache();

    expect(resolveSessionStoreDir(undefined, base)).toEqual({ session: 'trabajo', dir: workDir });
    expect(resolveSessionStoreDir('default', base)).toEqual({ session: 'default', dir: base });
    expect(resolveSessionStoreDir('Trabajo', base)).toEqual({ session: 'trabajo', dir: workDir });
    expect(() => resolveSessionStoreDir('inexistente', base)).toThrow(/no encontrada/i);
  });

  test('keeps remote joinedGroupsCache isolated per session store directory', async () => {
    const base = mkdtempSync(join(tmpdir(), 'wa-sess-cache-'));
    tempDirs.push(base);
    const dirA = join(base, 'a');
    const dirB = join(base, 'b');
    mkdirSync(dirA, { recursive: true });
    mkdirSync(dirB, { recursive: true });

    const outA = await searchGroups({ query: 'alpha' }, {
      storeDir: dirA,
      fetchJoinedGroups: async () => [{ jid: '120363000011111111@g.us', name: 'Alpha Personal' }],
    });
    const outB = await searchGroups({ query: 'alpha' }, {
      storeDir: dirB,
      fetchJoinedGroups: async () => [{ jid: '120363000022222222@g.us', name: 'Alpha Trabajo' }],
    });

    expect(String(outA)).toContain('Alpha Personal');
    expect(String(outA)).not.toContain('Alpha Trabajo');
    expect(String(outB)).toContain('Alpha Trabajo');
    expect(String(outB)).not.toContain('Alpha Personal');
  });
});
