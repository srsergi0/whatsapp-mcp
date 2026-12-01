import { describe, expect, test } from 'bun:test';
import { compareSemver, parseChecksum, resolveAssetName, verifySha256 } from './updater';

describe('updater helpers', () => {
  test('compareSemver orders versions numerically', () => {
    expect(compareSemver('v0.2.1', 'v0.3.0')).toBeLessThan(0);
    expect(compareSemver('v0.10.0', 'v0.2.9')).toBeGreaterThan(0);
    expect(compareSemver('v1.2.3', '1.2.3')).toBe(0);
    expect(compareSemver('dev', 'v0.1.0')).toBeLessThan(0);
  });

  test('resolveAssetName maps supported OS and arch combinations', () => {
    expect(resolveAssetName('win32', 'x64')).toBe('whatsapp-mcp-bridge-windows-amd64.zip');
    expect(resolveAssetName('darwin', 'arm64')).toBe('whatsapp-mcp-bridge-darwin-arm64.tar.gz');
    expect(resolveAssetName('darwin', 'x64')).toBe('whatsapp-mcp-bridge-darwin-amd64.tar.gz');
    expect(resolveAssetName('linux', 'x64')).toBe('whatsapp-mcp-bridge-linux-amd64.tar.gz');
    expect(resolveAssetName('linux', 'arm64')).toBe('whatsapp-mcp-bridge-linux-arm64.tar.gz');
    expect(resolveAssetName('win32', 'arm64')).toBeNull();
  });

  test('parseChecksum extracts matching SHA-256 hash', () => {
    const text = [
      'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa  whatsapp-mcp-bridge-linux-amd64.tar.gz',
      'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb *whatsapp-mcp-bridge-windows-amd64.zip',
    ].join('\n');
    expect(parseChecksum(text, 'whatsapp-mcp-bridge-linux-amd64.tar.gz')).toBe('a'.repeat(64));
    expect(parseChecksum(text, 'whatsapp-mcp-bridge-windows-amd64.zip')).toBe('b'.repeat(64));
    expect(parseChecksum(text, 'missing.zip')).toBeNull();
  });

  test('verifySha256 validates byte digest', () => {
    const payload = new TextEncoder().encode('whatsapp-mcp');
    const hasher = new Bun.CryptoHasher('sha256');
    hasher.update(payload);
    const digest = hasher.digest('hex');
    expect(verifySha256(payload, digest)).toBe(true);
    expect(verifySha256(payload, '0'.repeat(64))).toBe(false);
  });
});
