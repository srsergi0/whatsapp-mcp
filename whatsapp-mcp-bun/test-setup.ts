// Tests never touch the accounts of this machine: no real bridge is started and the store is a temporary one.
// Tests that need a bridge pass their own fake binary and settings.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.WHATSAPP_AUTO_START_BRIDGE = '0';
process.env.WHATSAPP_AUTO_UPDATE = '0';
process.env.WHATSAPP_STORE_DIR = mkdtempSync(join(tmpdir(), 'wa-test-store-'));
