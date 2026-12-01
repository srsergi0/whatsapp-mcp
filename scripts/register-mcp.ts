#!/usr/bin/env bun
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
function getFlag(flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
}

const serverName = getFlag('--name') ?? process.env.WHATSAPP_MCP_NAME ?? 'whatsapp-whatsmeow';
const dryRun = args.includes('--dry-run');
const filterRaw = getFlag('--agents') ?? process.env.WHATSAPP_MCP_AGENTS;
const allowedAgents = filterRaw
  ? new Set(filterRaw.split(',').map(s => s.trim().toLowerCase()).filter(Boolean))
  : null;

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const bunPath = getFlag('--bun') ?? process.execPath;
const entryPath = getFlag('--entry') ?? join(repoRoot, 'whatsapp-mcp-bun', 'index.ts');
const home = homedir();

const want = (agent: string) => !allowedAgents || allowedAgents.has(agent);
const registered: string[] = [];
const skipped: string[] = [];

function hasCommand(cmd: string): boolean {
  const probe = spawnSync(process.platform === 'win32' ? 'where' : 'which', [cmd], {
    stdio: 'ignore',
  });
  return probe.status === 0;
}

function updateJsonMcpFile(label: string, filePath: string, keyPath: string[], serverEntry: unknown) {
  if (!existsSync(filePath)) return false;
  try {
    const raw = readFileSync(filePath, 'utf8');
    const data = JSON.parse(raw);
    let target = data;
    for (const key of keyPath) {
      if (typeof target[key] !== 'object' || target[key] === null) {
        target[key] = {};
      }
      target = target[key];
    }
    target[serverName] = serverEntry;
    if (!dryRun) {
      writeFileSync(filePath, JSON.stringify(data, null, 2) + '\n', 'utf8');
    }
    registered.push(`${label} (${filePath})`);
    return true;
  } catch (err) {
    skipped.push(`${label} (${filePath}: ${err instanceof Error ? err.message : String(err)})`);
    return false;
  }
}

// 1. Codex CLI
if (want('codex') && hasCommand('codex')) {
  if (!dryRun) {
    spawnSync('codex', ['mcp', 'remove', serverName], { stdio: 'ignore' });
    const res = spawnSync('codex', ['mcp', 'add', serverName, '--', bunPath, entryPath], {
      encoding: 'utf8',
    });
    if (res.status === 0) {
      registered.push(`Codex (codex mcp add ${serverName})`);
    } else {
      skipped.push(`Codex (${(res.stderr || res.stdout || 'failed').trim()})`);
    }
  } else {
    registered.push(`Codex [dry-run] (codex mcp add ${serverName})`);
  }
}

// 2. Claude Code CLI
if (want('claude') && hasCommand('claude')) {
  if (!dryRun) {
    spawnSync('claude', ['mcp', 'remove', '-s', 'user', serverName], { stdio: 'ignore' });
    const res = spawnSync('claude', ['mcp', 'add', '-s', 'user', serverName, '--', bunPath, entryPath], {
      encoding: 'utf8',
    });
    if (res.status === 0) {
      registered.push(`Claude Code (claude mcp add -s user ${serverName})`);
    } else {
      skipped.push(`Claude Code (${(res.stderr || res.stdout || 'failed').trim()})`);
    }
  } else {
    registered.push(`Claude Code [dry-run] (claude mcp add -s user ${serverName})`);
  }
}

const stdioEntry = {
  command: bunPath,
  args: [entryPath],
};

// 3. Antigravity
if (want('antigravity')) {
  const agyConfig = join(home, '.gemini', 'config', 'mcp_config.json');
  updateJsonMcpFile('Antigravity', agyConfig, ['mcpServers'], stdioEntry);
}

// 4. Cursor
if (want('cursor')) {
  const cursorConfig = join(home, '.cursor', 'mcp.json');
  updateJsonMcpFile('Cursor', cursorConfig, ['mcpServers'], stdioEntry);
}

// 5. Claude Desktop
if (want('claude-desktop')) {
  const candidates: string[] = [];
  if (process.platform === 'darwin') {
    candidates.push(join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json'));
  } else if (process.platform === 'win32') {
    if (process.env.APPDATA) {
      candidates.push(join(process.env.APPDATA, 'Claude', 'claude_desktop_config.json'));
    }
    if (process.env.LOCALAPPDATA) {
      const pkgsDir = join(process.env.LOCALAPPDATA, 'Packages');
      if (existsSync(pkgsDir)) {
        for (const dir of readdirSync(pkgsDir)) {
          if (dir.startsWith('Claude_')) {
            candidates.push(join(pkgsDir, dir, 'LocalCache', 'Roaming', 'Claude', 'claude_desktop_config.json'));
          }
        }
      }
    }
  } else {
    candidates.push(join(home, '.config', 'Claude', 'claude_desktop_config.json'));
  }
  for (const cfg of candidates) {
    if (updateJsonMcpFile('Claude Desktop', cfg, ['mcpServers'], stdioEntry)) break;
  }
}

// 6. OpenCode (JSON only so JSONC comments are never lost)
if (want('opencode')) {
  const openCodeJson = join(home, '.config', 'opencode', 'opencode.json');
  updateJsonMcpFile('OpenCode', openCodeJson, ['mcp', 'servers'], {
    type: 'local',
    command: [bunPath, entryPath],
  });
}

if (registered.length > 0) {
  console.log(`Registered MCP "${serverName}" in:`);
  for (const item of registered) console.log(`  - ${item}`);
} else {
  console.log(`No supported AI agent configs detected automatically. Register manually with:`);
  console.log(`  command: ${bunPath}`);
  console.log(`  args:    ["${entryPath}"]`);
}

if (skipped.length > 0) {
  console.log('Skipped:');
  for (const item of skipped) console.log(`  - ${item}`);
}
