import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  bridgeBinary,
  bridgeDir,
  ensureBridgeRunning,
  isBridgeAlive,
  proxyBinary,
  repoDir,
  setUpdateBarrier,
  stopBridgeGracefully,
  storeDir,
} from './bridge';

const REPO_SLUG = process.env.WHATSAPP_MCP_REPO ?? 'srsergi0/whatsapp-mcp-whatsmeow';
const CHECK_INTERVAL_MS = Math.max(1, Number(process.env.WHATSAPP_UPDATE_INTERVAL_HOURS ?? 6)) * 3_600_000;
const VERSION_FILE = join(storeDir, 'installed-version');
const STATE_FILE = join(storeDir, 'update-state.json');

export interface UpdateState {
  last_check?: string;
  last_update?: string;
  installed_version?: string;
  latest_version?: string;
  last_error?: string;
}

export interface UpdateResult {
  updated: boolean;
  update_available: boolean;
  current_version: string;
  latest_version: string;
  previous_version?: string;
  code_updated?: boolean;
  binary_updated?: boolean;
  release_url?: string;
  note?: string;
}

export function compareSemver(a: string, b: string): number {
  const parse = (v: string) => {
    const m = v.trim().replace(/^v/i, '').match(/^(\d+)\.(\d+)\.(\d+)/);
    return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
  };
  const pa = parse(a);
  const pb = parse(b);
  if (!pa && !pb) return 0;
  if (!pa) return -1;
  if (!pb) return 1;
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

export function resolveAssetName(platform = process.platform, arch = process.arch): string | null {
  const osMap: Record<string, string> = { win32: 'windows', darwin: 'darwin', linux: 'linux' };
  const archMap: Record<string, string> = { x64: 'amd64', arm64: 'arm64' };
  const os = osMap[platform];
  const cpu = archMap[arch];
  if (!os || !cpu) return null;
  if (os === 'windows' && cpu !== 'amd64') return null;
  return os === 'windows'
    ? `whatsapp-mcp-bridge-${os}-${cpu}.zip`
    : `whatsapp-mcp-bridge-${os}-${cpu}.tar.gz`;
}

export function parseChecksum(checksumsText: string, assetName: string): string | null {
  for (const line of checksumsText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = trimmed.match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/);
    if (match && match[2].trim() === assetName) {
      return match[1].toLowerCase();
    }
  }
  return null;
}

export function verifySha256(bytes: Uint8Array, expectedHex: string): boolean {
  const hasher = new Bun.CryptoHasher('sha256');
  hasher.update(bytes);
  return hasher.digest('hex').toLowerCase() === expectedHex.toLowerCase();
}

export function readInstalledVersion(): string {
  try {
    const raw = readFileSync(VERSION_FILE, 'utf8').trim();
    if (raw) return raw;
  } catch {}
  try {
    const pkg = JSON.parse(readFileSync(join(repoDir, 'whatsapp-mcp-bun', 'package.json'), 'utf8'));
    if (typeof pkg.version === 'string' && pkg.version) return `v${pkg.version}`;
  } catch {}
  return 'v0.0.0';
}

export function readUpdateState(): UpdateState {
  try {
    return JSON.parse(readFileSync(STATE_FILE, 'utf8')) as UpdateState;
  } catch {
    return {};
  }
}

function writeUpdateState(patch: Partial<UpdateState>) {
  try {
    mkdirSync(storeDir, { recursive: true });
    const next = { ...readUpdateState(), ...patch };
    writeFileSync(STATE_FILE, JSON.stringify(next, null, 2) + '\n', 'utf8');
  } catch {}
}

function writeInstalledVersion(version: string) {
  mkdirSync(storeDir, { recursive: true });
  writeFileSync(VERSION_FILE, version.trim() + '\n', 'utf8');
}

interface ReleaseInfo {
  tagName: string;
  htmlUrl: string;
  assets: Array<{ name: string; browser_download_url: string }>;
}

async function fetchLatestRelease(): Promise<ReleaseInfo> {
  const response = await fetch(`https://api.github.com/repos/${REPO_SLUG}/releases/latest`, {
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'whatsapp-mcp-whatsmeow-updater',
    },
    signal: AbortSignal.timeout(8_000),
  });
  if (!response.ok) {
    throw new Error(`GitHub Releases API returned HTTP ${response.status}`);
  }
  const data = await response.json() as {
    tag_name?: string;
    html_url?: string;
    assets?: Array<{ name: string; browser_download_url: string }>;
  };
  if (!data.tag_name) throw new Error('Latest release has no tag_name');
  return {
    tagName: data.tag_name,
    htmlUrl: data.html_url ?? `https://github.com/${REPO_SLUG}/releases/tag/${data.tag_name}`,
    assets: data.assets ?? [],
  };
}

function updateGitRepoIfClean(): boolean {
  if (!existsSync(join(repoDir, '.git'))) return false;
  const status = spawnSync('git', ['-C', repoDir, 'status', '--porcelain'], { encoding: 'utf8' });
  if (status.status !== 0 || status.stdout.trim() !== '') {
    return false;
  }
  const beforeHead = spawnSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
  const pull = spawnSync('git', ['-C', repoDir, 'pull', '--ff-only', 'origin', 'main'], { encoding: 'utf8' });
  if (pull.status !== 0) return false;
  const afterHead = spawnSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();
  if (beforeHead !== afterHead) {
    spawnSync(process.execPath, ['install', '--frozen-lockfile'], {
      cwd: join(repoDir, 'whatsapp-mcp-bun'),
      stdio: 'ignore',
    });
    return true;
  }
  return false;
}

function extractArchive(archivePath: string, destDir: string) {
  if (archivePath.endsWith('.zip')) {
    const escapedArchive = archivePath.replace(/'/g, "''");
    const escapedDest = destDir.replace(/'/g, "''");
    const res = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-Command', `Expand-Archive -Path '${escapedArchive}' -DestinationPath '${escapedDest}' -Force`],
      { encoding: 'utf8' },
    );
    if (res.status !== 0) {
      throw new Error(`Expand-Archive failed: ${(res.stderr || res.stdout).trim()}`);
    }
    return;
  }
  const res = spawnSync('tar', ['-xzf', archivePath, '-C', destDir], { encoding: 'utf8' });
  if (res.status !== 0) {
    throw new Error(`tar extract failed: ${(res.stderr || res.stdout).trim()}`);
  }
}

async function replaceFileWithRetry(src: string, dst: string) {
  let lastErr: unknown;
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      copyFileSync(src, dst);
      return;
    } catch (err) {
      lastErr = err;
      await Bun.sleep(300);
    }
  }
  throw lastErr;
}

async function installReleaseBinaries(release: ReleaseInfo): Promise<boolean> {
  const assetName = resolveAssetName();
  if (!assetName) return false;

  const asset = release.assets.find(a => a.name === assetName);
  if (!asset) return false;

  const tmpDir = mkdtempSync(join(tmpdir(), 'wa-mcp-update-'));
  try {
    const archiveRes = await fetch(asset.browser_download_url, { signal: AbortSignal.timeout(60_000) });
    if (!archiveRes.ok) throw new Error(`Failed downloading ${assetName} (HTTP ${archiveRes.status})`);
    const archiveBytes = new Uint8Array(await archiveRes.arrayBuffer());

    const checksumAsset = release.assets.find(a => a.name === 'checksums.txt');
    if (checksumAsset) {
      const csRes = await fetch(checksumAsset.browser_download_url, { signal: AbortSignal.timeout(15_000) });
      if (csRes.ok) {
        const expected = parseChecksum(await csRes.text(), assetName);
        if (expected && !verifySha256(archiveBytes, expected)) {
          throw new Error(`SHA-256 verification failed for ${assetName}`);
        }
      }
    }

    const archivePath = join(tmpDir, assetName);
    const stageDir = join(tmpDir, 'stage');
    mkdirSync(stageDir, { recursive: true });
    writeFileSync(archivePath, archiveBytes);
    extractArchive(archivePath, stageDir);

    const ext = process.platform === 'win32' ? '.exe' : '';
    const stagedBridge = join(stageDir, `whatsapp-bridge${ext}`);
    const stagedProxy = join(stageDir, `whatsapp-mcp-proxy${ext}`);
    if (!existsSync(stagedBridge)) throw new Error('Extracted archive is missing whatsapp-bridge binary');

    const wasRunning = await isBridgeAlive();
    if (wasRunning) {
      await stopBridgeGracefully(6_000);
    }

    await replaceFileWithRetry(stagedBridge, bridgeBinary);
    if (existsSync(stagedProxy)) {
      await replaceFileWithRetry(stagedProxy, proxyBinary);
    }

    if (process.platform !== 'win32') {
      chmodSync(bridgeBinary, 0o755);
      if (existsSync(proxyBinary)) chmodSync(proxyBinary, 0o755);
      if (process.platform === 'darwin') {
        spawnSync('xattr', ['-d', 'com.apple.quarantine', bridgeBinary, proxyBinary], { stdio: 'ignore' });
      }
    } else {
      spawnSync(
        'powershell.exe',
        ['-NoProfile', '-Command', `Unblock-File -Path '${bridgeBinary.replace(/'/g, "''")}' -ErrorAction SilentlyContinue`],
        { stdio: 'ignore' },
      );
    }

    if (wasRunning) {
      await ensureBridgeRunning().catch(() => undefined);
    }
    return true;
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

let activeUpdate: Promise<UpdateResult> | null = null;

export async function performUpdate(options: { force?: boolean; checkOnly?: boolean; background?: boolean } = {}): Promise<UpdateResult> {
  const { force = false, checkOnly = false, background = false } = options;

  if (background) {
    if (process.env.WHATSAPP_AUTO_UPDATE === '0') {
      const current = readInstalledVersion();
      return { updated: false, update_available: false, current_version: current, latest_version: current, note: 'auto-update disabled' };
    }
    const state = readUpdateState();
    if (state.last_check && Date.now() - Date.parse(state.last_check) < CHECK_INTERVAL_MS) {
      const current = readInstalledVersion();
      return {
        updated: false,
        update_available: false,
        current_version: current,
        latest_version: state.latest_version ?? current,
        note: 'checked recently',
      };
    }
  }

  if (activeUpdate) return activeUpdate;

  const task = (async (): Promise<UpdateResult> => {
    const current = readInstalledVersion();
    const now = new Date().toISOString();
    try {
      const release = await fetchLatestRelease();
      const updateAvailable = compareSemver(current, release.tagName) < 0;
      writeUpdateState({
        last_check: now,
        installed_version: current,
        latest_version: release.tagName,
        last_error: undefined,
      });

      if (checkOnly || (!updateAvailable && !force)) {
        return {
          updated: false,
          update_available: updateAvailable,
          current_version: current,
          latest_version: release.tagName,
          release_url: release.htmlUrl,
        };
      }

      const codeUpdated = updateGitRepoIfClean();
      const binaryUpdated = await installReleaseBinaries(release);
      if (binaryUpdated || codeUpdated) {
        writeInstalledVersion(release.tagName);
        writeUpdateState({
          last_check: now,
          last_update: new Date().toISOString(),
          installed_version: release.tagName,
          latest_version: release.tagName,
          last_error: undefined,
        });
      }

      return {
        updated: binaryUpdated || codeUpdated,
        update_available: updateAvailable,
        previous_version: current,
        current_version: binaryUpdated || codeUpdated ? release.tagName : current,
        latest_version: release.tagName,
        code_updated: codeUpdated,
        binary_updated: binaryUpdated,
        release_url: release.htmlUrl,
        note: codeUpdated ? 'Restart your AI agent chat if new MCP tools were added.' : undefined,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      writeUpdateState({ last_check: now, last_error: message });
      if (background) {
        return { updated: false, update_available: false, current_version: current, latest_version: current, note: message };
      }
      throw error;
    }
  })().finally(() => {
    activeUpdate = null;
    setUpdateBarrier(null);
  });

  activeUpdate = task;
  if (!checkOnly) {
    setUpdateBarrier(task);
  }
  return task;
}

export function scheduleAutoUpdate() {
  if (process.env.WHATSAPP_AUTO_UPDATE === '0') return;
  void performUpdate({ background: true }).catch(() => undefined);
}

// Allow running directly: bun whatsapp-mcp-bun/updater.ts [--check] [--force]
if (import.meta.main) {
  const args = process.argv.slice(2);
  const result = await performUpdate({
    checkOnly: args.includes('--check'),
    force: args.includes('--force'),
  });
  console.log(JSON.stringify(result, null, 2));
}
