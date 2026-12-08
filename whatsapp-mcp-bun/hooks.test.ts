import { Database } from 'bun:sqlite';
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runHookAction } from './hooks';

function createTempStore() {
  const dir = mkdtempSync(join(tmpdir(), 'wa-hooks-mcp-'));
  const db = new Database(join(dir, 'messages.db'));
  db.run('CREATE TABLE chats (jid TEXT PRIMARY KEY, name TEXT, last_message_time TIMESTAMP)');
  db.run('CREATE TABLE messages (id TEXT, chat_jid TEXT, sender TEXT, content TEXT, timestamp TIMESTAMP, is_from_me BOOLEAN, media_type TEXT, filename TEXT)');
  const now = new Date().toISOString();
  db.run('INSERT INTO chats VALUES (?, ?, ?)', ['120363000011112222@g.us', 'Equipo VIP', now]);
  db.run('INSERT INTO chats VALUES (?, ?, ?)', ['120363000099998888@g.us', 'Memes Spam', now]);
  db.run('INSERT INTO chats VALUES (?, ?, ?)', ['51999888777@s.whatsapp.net', 'Ana Lopez', now]);
  db.run('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)', ['M1', '120363000011112222@g.us', '51999888777@s.whatsapp.net', 'hola', now, 0, '', '']);
  db.run('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)', ['M2', '120363000099998888@g.us', '51999888777@s.whatsapp.net', 'meme', now, 0, '', '']);
  db.run('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?, ?, ?)', ['M3', '51999888777@s.whatsapp.net', '51999888777@s.whatsapp.net', 'hey', now, 0, '', '']);
  db.close();
  return dir;
}

describe('hook_action MCP tool', () => {
  test('help lists actions, inspects specific action schema, and supports query search', async () => {
    const all = await runHookAction({ action: 'help' }) as Record<string, string>;
    expect(Object.keys(all)).toContain('list');
    expect(Object.keys(all)).toContain('create');
    expect(Object.keys(all)).toContain('deliveries');

    const createHelp = await runHookAction({ action: 'help', params: { action: 'create' } }) as { params: Record<string, string> };
    expect(createHelp.params.allow_groups).toContain('VIP');
    expect(createHelp.params.only_mentions).toContain('@-mentioned');

    const matches = await runHookAction({ action: 'help', params: { query: 'deliveries' } }) as Array<{ action: string }>;
    expect(matches.some(m => m.action === 'deliveries')).toBe(true);
  });

  test('create resolves group names, #g IDs, contact names, phones, and direct JIDs before calling bridge', async () => {
    const dir = createTempStore();
    try {
      const calls: Array<{ route: string; body: any }> = [];
      const bridgeCall = async (route: string, body: any) => {
        calls.push({ route, body });
        return {
          success: true,
          id: 'hook_1',
          data: {
            id: 'hook_1',
            name: body.params.name,
            type: body.params.type,
            enabled: true,
            url: body.params.url,
            has_secret: Boolean(body.params.secret),
            debounce_ms: body.params.debounce_ms ?? 5000,
            ignore_from_me: true,
            ignore_status_broadcast: true,
            ignore_newsletters: true,
            ignore_groups: true,
            allow_groups: body.params.allow_groups,
            deny_chats: body.params.deny_chats,
          },
        };
      };

      const res = await runHookAction({
        action: 'create',
        params: {
          name: 'orca-vip',
          type: 'webhook',
          url: 'https://example.test/hook',
          secret: 'top-secret',
          allow_groups: ['Equipo VIP', '#g8888'],
          deny_chats: ['Ana Lopez', '+51 900-111-222', '120363000077776666@g.us'],
          debounce_ms: 5000,
        },
      }, { bridgeCall, storeDir: dir }) as Record<string, any>;

      expect(calls).toHaveLength(1);
      expect(calls[0].route).toBe('action');
      expect(calls[0].body.action).toBe('create_hook');
      expect(calls[0].body.params.allow_groups).toEqual([
        '120363000011112222@g.us',
        '120363000099998888@g.us',
      ]);
      expect(calls[0].body.params.deny_chats).toEqual([
        '51999888777@s.whatsapp.net',
        '51900111222',
        '120363000077776666@g.us',
      ]);
      expect(res.id).toBe('hook_1');
      expect(res.has_secret).toBe(true);
      expect(res.secret).toBeUndefined();
      expect(res.filters.allow_groups).toEqual([
        '120363000011112222@g.us',
        '120363000099998888@g.us',
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('update resolves incremental add/remove VIP groups and muted chats cleanly', async () => {
    const dir = createTempStore();
    try {
      const calls: Array<any> = [];
      const bridgeCall = async (_route: string, body: any) => {
        calls.push(body);
        return {
          success: true,
          data: {
            id: body.params.id,
            name: 'orca-vip',
            type: 'command',
            enabled: true,
            command: '/usr/local/bin/notify.sh',
            args: ['Wasapito'],
            debounce_ms: 5000,
            ignore_groups: true,
            allow_groups: ['120363000011112222@g.us'],
            deny_chats: ['120363000099998888@g.us'],
          },
        };
      };

      const res = await runHookAction({
        action: 'update',
        params: {
          id: 'hook_1',
          add_allow_groups: ['Equipo VIP'],
          remove_allow_groups: ['NonExistentManualEntry'],
          add_deny_chats: ['Memes Spam'],
        },
      }, { bridgeCall, storeDir: dir }) as Record<string, any>;

      expect(calls[0].action).toBe('update_hook');
      expect(calls[0].params.add_allow_groups).toEqual(['120363000011112222@g.us']);
      expect(calls[0].params.remove_allow_groups).toEqual(['NonExistentManualEntry']);
      expect(calls[0].params.add_deny_chats).toEqual(['120363000099998888@g.us']);
      expect(res.target).toBe('/usr/local/bin/notify.sh Wasapito');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('list, enable, disable, test, deliveries, and delete return compact summaries', async () => {
    const bridgeCall = async (_route: string, body: any) => {
      switch (body.action) {
        case 'list_hooks':
          return {
            success: true,
            data: {
              command_hooks_allowed: true,
              count: 1,
              hooks: [{
                id: 'hook_1',
                name: 'local-orca',
                type: 'command',
                enabled: true,
                command: '/opt/notify.sh',
                args: ['Wasapito'],
                debounce_ms: 5000,
                ignore_groups: true,
                only_mentions: false,
                allow_groups: ['120363000011112222@g.us'],
              }],
            },
          };
        case 'disable_hook':
          return { success: true, data: { id: 'hook_1', name: 'local-orca', type: 'command', enabled: false, command: '/opt/notify.sh', debounce_ms: 5000, ignore_groups: true } };
        case 'enable_hook':
          return { success: true, data: { id: 'hook_1', name: 'local-orca', type: 'command', enabled: true, command: '/opt/notify.sh', debounce_ms: 5000, ignore_groups: true } };
        case 'test_hook':
          return {
            success: true,
            data: {
              id: 'dlv_1',
              timestamp: '2026-12-08T16:00:00Z',
              rule_id: 'hook_1',
              rule_name: 'local-orca',
              target_type: 'command',
              session: 'default',
              chat_jid: '51999888777@s.whatsapp.net',
              message_count: 1,
              success: true,
              exit_code: 0,
              attempts: 1,
              duration_ms: 14,
              test: true,
            },
          };
        case 'get_hook_deliveries':
          return {
            success: true,
            data: {
              count: 1,
              deliveries: [{
                id: 'dlv_1',
                timestamp: '2026-12-08T16:00:00Z',
                rule_id: 'hook_1',
                rule_name: 'local-orca',
                target_type: 'command',
                session: 'default',
                chat_jid: '51999888777@s.whatsapp.net',
                message_count: 1,
                success: true,
                exit_code: 0,
                attempts: 1,
                duration_ms: 14,
              }],
            },
          };
        case 'delete_hook':
          return { success: true, data: { deleted: body.params.id } };
        default:
          throw new Error(`unexpected action ${body.action}`);
      }
    };

    const list = await runHookAction({ action: 'list' }, { bridgeCall }) as any;
    expect(list.command_hooks_allowed).toBe(true);
    expect(list.count).toBe(1);
    expect(list.hooks[0].target).toBe('/opt/notify.sh Wasapito');

    const disabled = await runHookAction({ action: 'disable', params: { id: 'hook_1' } }, { bridgeCall }) as any;
    expect(disabled.enabled).toBe(false);

    const enabled = await runHookAction({ action: 'enable', params: { id: 'hook_1' } }, { bridgeCall }) as any;
    expect(enabled.enabled).toBe(true);

    const tested = await runHookAction({ action: 'test', params: { id: 'hook_1' } }, { bridgeCall }) as any;
    expect(tested.success).toBe(true);
    expect(tested.exit_code).toBe(0);

    const dlvs = await runHookAction({ action: 'deliveries', params: { limit: 10, rule_id: 'hook_1' } }, { bridgeCall }) as any;
    expect(dlvs.count).toBe(1);
    expect(dlvs.deliveries[0].id).toBe('dlv_1');

    const del = await runHookAction({ action: 'delete', params: { id: 'hook_1' } }, { bridgeCall }) as any;
    expect(del).toEqual({ deleted: 'hook_1' });
  });

  test('test action resolves group name to JID and detail=true preserves full payload', async () => {
    const dir = createTempStore();
    try {
      let sentBody: any;
      const bridgeCall = async (_route: string, body: any) => {
        sentBody = body;
        return {
          success: true,
          data: {
            id: 'dlv_99',
            timestamp: '2026-12-08T17:00:00Z',
            rule_id: 'hook_1',
            rule_name: 'vip-hook',
            target_type: 'webhook',
            session: 'default',
            chat_jid: body.params.chat_jid,
            message_count: 1,
            success: true,
            status_code: 200,
            attempts: 1,
            duration_ms: 9,
            test: true,
            extra_field: 'kept-in-detail',
          },
        };
      };

      const res = await runHookAction({
        action: 'test',
        params: { id: 'hook_1', chat_jid: 'Equipo VIP', is_group: true },
        detail: true,
      }, { bridgeCall, storeDir: dir }) as any;

      expect(sentBody.action).toBe('test_hook');
      expect(sentBody.params.chat_jid).toBe('120363000011112222@g.us');
      expect(res.extra_field).toBe('kept-in-detail');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
