import { z } from 'zod';
import { bridge } from './bridge';
import { resolveTargetRefAsync, type TargetKind } from './directory';
import { readSessionsRegistry, resolveSessionStoreDir } from './sessions';

export type HookActionName =
  | 'list'
  | 'get'
  | 'create'
  | 'update'
  | 'delete'
  | 'enable'
  | 'disable'
  | 'test'
  | 'deliveries'
  | 'help';

type BridgeCall = (route: string, body: unknown) => Promise<any>;
type RefResolver = (value: string, kind: TargetKind, deps: { storeDir: string; session: string }) => Promise<string>;

export type HooksDeps = {
  bridgeCall?: BridgeCall;
  resolveRef?: RefResolver;
  storeDir?: string;
};

type HookActionHelp = {
  description: string;
  required: string[];
  params: Record<string, string>;
  example?: Record<string, unknown>;
};

export const HOOK_ACTIONS_HELP: Record<Exclude<HookActionName, 'help'>, HookActionHelp> = {
  list: {
    description: 'List all configured real-time event hook rules (secrets redacted) and whether local command hooks are allowed.',
    required: [],
    params: {},
  },
  get: {
    description: 'Get details for a single hook rule by ID (secrets redacted).',
    required: ['id'],
    params: { id: 'string — Hook rule ID' },
  },
  create: {
    description: 'Create a real-time incoming-message hook (type="command" or "webhook"). Safe anti-noise defaults: ignore_from_me=true, ignore_status_broadcast=true, ignore_newsletters=true, ignore_groups=true (use allow_groups for VIP groups or ignore_groups=false for all groups).',
    required: ['type', 'command (for type=command) | url (for type=webhook)'],
    params: {
      name: 'string (optional) — Human-readable rule name',
      type: '"command" | "webhook"',
      enabled: 'bool (default true)',
      command: 'string — Executable path/name (type="command"; requires WHATSAPP_BRIDGE_ALLOW_COMMAND_HOOKS=1)',
      args: 'string[] — Explicit argument list (never interpolated through a shell)',
      workdir: 'string (optional) — Working directory for command',
      url: 'string — http(s) endpoint URL (type="webhook")',
      headers: 'Record<string,string> (optional) — Custom HTTP headers (sensitive headers redacted in responses)',
      secret: 'string (optional) — HMAC-SHA256 secret sent via X-WhatsApp-Signature-256: sha256=<hex>',
      max_retries: 'int 0..5 (default 3) — Exponential-backoff retries on network/5xx/429 errors',
      timeout_ms: 'int (default 15000 command / 10000 webhook)',
      debounce_ms: 'int (default 5000; 0 = immediate) — Per-(session,chat,rule) batching window',
      sessions: 'string[] (optional) — Limit to specific session names (empty = all sessions)',
      ignore_from_me: 'bool (default true)',
      ignore_status_broadcast: 'bool (default true) — Skip status@broadcast',
      ignore_newsletters: 'bool (default true) — Skip @newsletter channels',
      ignore_groups: 'bool (default true) — Skip groups unless listed in allow_groups (or set false / chat_types=["group"] / only_mentions=true)',
      chat_types: 'Array<"private"|"group"> (optional) — Restrict to private and/or group chats',
      allow_groups: 'string[] (optional) — VIP group JIDs, #g IDs, or names allowed even when ignore_groups=true',
      allow_chats: 'string[] (optional) — Whitelist of chat JIDs, phones, #c/#g IDs, or unique names',
      deny_chats: 'string[] (optional) — Blacklist of chat JIDs, phones, #c/#g IDs, or unique names (takes precedence)',
      only_mentions: 'bool (default false) — In groups, fire only when the account owner is @-mentioned',
      keywords: 'string[] (optional) — Case-insensitive substring match against message text or filename',
    },
    example: {
      name: 'orca-vip',
      type: 'command',
      command: '/path/to/notify-orca-bot.sh',
      args: ['Wasapito'],
      allow_groups: ['Equipo VIP'],
      deny_chats: ['+51900000000'],
      debounce_ms: 5000,
    },
  },
  update: {
    description: 'Update an existing hook rule by ID. Preserves omitted fields and existing secrets/redacted headers. Supports incremental add_*/remove_* edits for allow_groups, allow_chats, and deny_chats (accepts JIDs, phones, #g/#c IDs, or names).',
    required: ['id'],
    params: {
      id: 'string — Hook rule ID to update',
      '...fields': 'Any create field to overwrite (plus clear_headers=true)',
      add_allow_groups: 'string[] — Add VIP groups (JID, #g, or name)',
      remove_allow_groups: 'string[] — Remove VIP groups',
      add_allow_chats: 'string[] — Add chats to allow_chats',
      remove_allow_chats: 'string[] — Remove chats from allow_chats',
      add_deny_chats: 'string[] — Add muted chats/groups to deny_chats',
      remove_deny_chats: 'string[] — Remove chats from deny_chats',
    },
    example: {
      id: 'hook_abc123',
      add_allow_groups: ['Familia', '#g1a2b'],
      add_deny_chats: ['Grupo Spam'],
    },
  },
  delete: {
    description: 'Delete a hook rule by ID.',
    required: ['id'],
    params: { id: 'string — Hook rule ID' },
  },
  enable: {
    description: 'Enable a hook rule by ID.',
    required: ['id'],
    params: { id: 'string — Hook rule ID' },
  },
  disable: {
    description: 'Disable a hook rule by ID (also cancels any pending debounced batches for it).',
    required: ['id'],
    params: { id: 'string — Hook rule ID' },
  },
  test: {
    description: 'Send a synthetic test event to a hook rule immediately and return its delivery status/latency.',
    required: ['id'],
    params: {
      id: 'string — Hook rule ID',
      session: 'string (optional) — Session name in test payload (default "default")',
      chat_jid: 'string (optional) — Chat JID/phone/#g/#c/name',
      chat_name: 'string (optional)',
      sender: 'string (optional)',
      sender_name: 'string (optional)',
      content: 'string (optional)',
      is_group: 'bool (optional)',
    },
  },
  deliveries: {
    description: 'View recent hook delivery logs from the bridge in-memory ring buffer (newest first, up to 50).',
    required: [],
    params: {
      limit: 'int 1..50 (default 20)',
      rule_id: 'string (optional) — Filter deliveries to one rule ID',
    },
  },
};

const strList = z.array(z.string().trim().min(1));

const createParamsSchema = z.strictObject({
  id: z.string().trim().min(1).optional(),
  name: z.string().trim().min(1).optional(),
  type: z.enum(['command', 'webhook']),
  enabled: z.boolean().optional(),
  command: z.string().trim().min(1).optional(),
  args: z.array(z.string()).optional(),
  workdir: z.string().trim().optional(),
  url: z.string().trim().min(1).optional(),
  headers: z.record(z.string(), z.string()).optional(),
  secret: z.string().optional(),
  max_retries: z.number().int().min(0).max(5).optional(),
  timeout_ms: z.number().int().min(100).max(120_000).optional(),
  debounce_ms: z.number().int().min(0).max(300_000).optional(),
  sessions: strList.optional(),
  ignore_from_me: z.boolean().optional(),
  ignore_groups: z.boolean().optional(),
  chat_types: z.array(z.enum(['private', 'group'])).optional(),
  ignore_status_broadcast: z.boolean().optional(),
  ignore_newsletters: z.boolean().optional(),
  allow_groups: strList.optional(),
  add_allow_groups: strList.optional(),
  allow_chats: strList.optional(),
  add_allow_chats: strList.optional(),
  deny_chats: strList.optional(),
  add_deny_chats: strList.optional(),
  only_mentions: z.boolean().optional(),
  keywords: strList.optional(),
});

const updateParamsSchema = z.strictObject({
  id: z.string().trim().min(1),
  name: z.string().trim().min(1).optional(),
  type: z.enum(['command', 'webhook']).optional(),
  enabled: z.boolean().optional(),
  command: z.string().trim().min(1).optional(),
  args: z.array(z.string()).optional(),
  workdir: z.string().trim().optional(),
  url: z.string().trim().min(1).optional(),
  headers: z.record(z.string(), z.string()).optional(),
  clear_headers: z.boolean().optional(),
  secret: z.string().optional(),
  max_retries: z.number().int().min(0).max(5).optional(),
  timeout_ms: z.number().int().min(100).max(120_000).optional(),
  debounce_ms: z.number().int().min(0).max(300_000).optional(),
  sessions: z.array(z.string()).optional(),
  ignore_from_me: z.boolean().optional(),
  ignore_groups: z.boolean().optional(),
  chat_types: z.array(z.enum(['private', 'group'])).optional(),
  ignore_status_broadcast: z.boolean().optional(),
  ignore_newsletters: z.boolean().optional(),
  allow_groups: z.array(z.string()).optional(),
  add_allow_groups: strList.optional(),
  remove_allow_groups: strList.optional(),
  allow_chats: z.array(z.string()).optional(),
  add_allow_chats: strList.optional(),
  remove_allow_chats: strList.optional(),
  deny_chats: z.array(z.string()).optional(),
  add_deny_chats: strList.optional(),
  remove_deny_chats: strList.optional(),
  only_mentions: z.boolean().optional(),
  keywords: z.array(z.string()).optional(),
});

const idOnlySchema = z.strictObject({
  id: z.string().trim().min(1),
});

const testParamsSchema = z.strictObject({
  id: z.string().trim().min(1),
  session: z.string().trim().min(1).optional(),
  chat_jid: z.string().trim().min(1).optional(),
  chat_name: z.string().trim().optional(),
  sender: z.string().trim().optional(),
  sender_name: z.string().trim().optional(),
  content: z.string().optional(),
  is_group: z.boolean().optional(),
});

const deliveriesParamsSchema = z.strictObject({
  limit: z.number().int().min(1).max(50).default(20),
  rule_id: z.string().trim().optional(),
});

function isAmbiguousRefError(message: string): boolean {
  const lower = message.toLowerCase();
  return lower.includes('ambiguo') || lower.includes('varios') || lower.includes('ambiguous');
}

function candidateSessionDirs(explicitSession?: string, sessionsHint?: string[], overrideStoreDir?: string): Array<{ session: string; storeDir: string }> {
  if (overrideStoreDir) {
    return [{ session: explicitSession || sessionsHint?.[0] || 'default', storeDir: overrideStoreDir }];
  }
  const out: Array<{ session: string; storeDir: string }> = [];
  const seen = new Set<string>();
  const add = (sessionName?: string) => {
    try {
      const resolved = resolveSessionStoreDir(sessionName);
      if (seen.has(resolved.dir)) return;
      seen.add(resolved.dir);
      out.push({ session: resolved.session, storeDir: resolved.dir });
    } catch {
      // ignore unknown session names here; bridge validation handles session filter names
    }
  };

  if (explicitSession) add(explicitSession);
  if (sessionsHint?.length) {
    for (const s of sessionsHint) add(s);
  }
  add(undefined);
  const reg = readSessionsRegistry();
  for (const name of Object.keys(reg.sessions)) add(name);
  return out;
}

export async function resolveHookRef(
  raw: string,
  kind: TargetKind,
  opts: {
    session?: string;
    sessionsHint?: string[];
    allowRawFallback?: boolean;
    deps?: HooksDeps;
  } = {},
): Promise<string> {
  const trimmed = raw.trim();
  if (!trimmed) return trimmed;
  // Already a full JID (e.g. 120363...@g.us, 51999...@s.whatsapp.net, ...@lid)
  if (trimmed.includes('@')) return trimmed;

  const resolver = opts.deps?.resolveRef ?? resolveTargetRefAsync;
  const candidates = candidateSessionDirs(opts.session, opts.sessionsHint, opts.deps?.storeDir);
  let lastErr: unknown;

  for (const cand of candidates) {
    try {
      return await resolver(trimmed, kind, cand);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (isAmbiguousRefError(msg)) throw err;
      lastErr = err;
    }
  }

  // Allow plain phone numbers on "any" chat filters even if not yet in local contacts
  if (kind === 'any' && /^[+\d\s\-()]{7,}$/.test(trimmed)) {
    const digits = trimmed.replace(/\D/g, '');
    if (digits.length >= 7) return digits;
  }

  // On remove_* operations, allow removing raw entries that might have been stored manually
  if (opts.allowRawFallback) return trimmed;

  throw (lastErr instanceof Error ? lastErr : new Error(`Could not resolve chat/group reference "${trimmed}"`));
}

async function resolveListField(
  values: string[] | undefined,
  kind: TargetKind,
  opts: { session?: string; sessionsHint?: string[]; allowRawFallback?: boolean; deps?: HooksDeps },
): Promise<string[] | undefined> {
  if (!values || !values.length) return values;
  return Promise.all(values.map(v => resolveHookRef(v, kind, opts)));
}

function summarizeRule(rule: Record<string, unknown>) {
  const target = rule.type === 'command'
    ? [rule.command, ...(Array.isArray(rule.args) ? rule.args : [])].filter(Boolean).join(' ')
    : rule.url;
  const filters: Record<string, unknown> = {};
  if (Array.isArray(rule.sessions) && rule.sessions.length) filters.sessions = rule.sessions;
  if (rule.ignore_from_me === false) filters.ignore_from_me = false;
  if (rule.ignore_status_broadcast === false) filters.ignore_status_broadcast = false;
  if (rule.ignore_newsletters === false) filters.ignore_newsletters = false;
  filters.ignore_groups = Boolean(rule.ignore_groups);
  if (Array.isArray(rule.chat_types) && rule.chat_types.length) filters.chat_types = rule.chat_types;
  if (Array.isArray(rule.allow_groups) && rule.allow_groups.length) filters.allow_groups = rule.allow_groups;
  if (Array.isArray(rule.allow_chats) && rule.allow_chats.length) filters.allow_chats = rule.allow_chats;
  if (Array.isArray(rule.deny_chats) && rule.deny_chats.length) filters.deny_chats = rule.deny_chats;
  if (rule.only_mentions) filters.only_mentions = true;
  if (Array.isArray(rule.keywords) && rule.keywords.length) filters.keywords = rule.keywords;

  return {
    id: rule.id,
    name: rule.name,
    type: rule.type,
    enabled: rule.enabled,
    target,
    ...(rule.has_secret ? { has_secret: true } : {}),
    debounce_ms: rule.debounce_ms,
    filters,
  };
}

function summarizeDelivery(d: Record<string, unknown>) {
  return {
    id: d.id,
    timestamp: d.timestamp,
    rule_id: d.rule_id,
    rule_name: d.rule_name,
    target_type: d.target_type,
    session: d.session,
    chat_jid: d.chat_jid,
    message_count: d.message_count,
    success: d.success,
    ...(d.status_code ? { status_code: d.status_code } : {}),
    ...(d.exit_code !== undefined ? { exit_code: d.exit_code } : {}),
    attempts: d.attempts,
    duration_ms: d.duration_ms,
    ...(d.error ? { error: d.error } : {}),
    ...(d.test ? { test: true } : {}),
  };
}

export async function runHookAction(
  input: {
    action: HookActionName;
    params?: Record<string, unknown>;
    session?: string;
    detail?: boolean;
  },
  deps: HooksDeps = {},
): Promise<unknown> {
  const { action, session, detail = false } = input;
  const params = input.params ?? {};
  const callBridge = deps.bridgeCall ?? bridge;

  if (action === 'help') {
    const selected = typeof params.action === 'string' ? params.action.trim() : '';
    if (selected) {
      if (!Object.hasOwn(HOOK_ACTIONS_HELP, selected)) {
        throw new Error(`Unknown hook_action "${selected}". Available: ${Object.keys(HOOK_ACTIONS_HELP).join(', ')}`);
      }
      return HOOK_ACTIONS_HELP[selected as Exclude<HookActionName, 'help'>];
    }
    const query = typeof params.query === 'string' ? params.query.trim().toLowerCase() : '';
    if (query) {
      const matches = Object.entries(HOOK_ACTIONS_HELP)
        .filter(([name, info]) =>
          name.includes(query)
          || info.description.toLowerCase().includes(query)
          || Object.keys(info.params).some(k => k.toLowerCase().includes(query)),
        )
        .map(([name, info]) => ({ action: name, description: info.description, required: info.required }));
      return matches.length ? matches : Object.keys(HOOK_ACTIONS_HELP).join(', ');
    }
    return Object.fromEntries(
      Object.entries(HOOK_ACTIONS_HELP).map(([name, info]) => [name, info.description]),
    );
  }

  switch (action) {
    case 'list': {
      const res = await callBridge('action', { action: 'list_hooks' });
      const data = (res.data ?? {}) as { command_hooks_allowed?: boolean; count?: number; hooks?: Record<string, unknown>[] };
      if (detail) return data;
      const hooks = Array.isArray(data.hooks) ? data.hooks.map(summarizeRule) : [];
      return {
        command_hooks_allowed: Boolean(data.command_hooks_allowed),
        count: hooks.length,
        hooks,
      };
    }

    case 'get': {
      const args = idOnlySchema.parse(params);
      const res = await callBridge('action', { action: 'get_hook', params: args });
      return detail ? res.data : summarizeRule((res.data ?? {}) as Record<string, unknown>);
    }

    case 'create': {
      const args = createParamsSchema.parse(params);
      const refOpts = { session, sessionsHint: args.sessions, deps };
      const resolved = {
        ...args,
        ...(args.allow_groups ? { allow_groups: await resolveListField(args.allow_groups, 'group', refOpts) } : {}),
        ...(args.add_allow_groups ? { add_allow_groups: await resolveListField(args.add_allow_groups, 'group', refOpts) } : {}),
        ...(args.allow_chats ? { allow_chats: await resolveListField(args.allow_chats, 'any', refOpts) } : {}),
        ...(args.add_allow_chats ? { add_allow_chats: await resolveListField(args.add_allow_chats, 'any', refOpts) } : {}),
        ...(args.deny_chats ? { deny_chats: await resolveListField(args.deny_chats, 'any', refOpts) } : {}),
        ...(args.add_deny_chats ? { add_deny_chats: await resolveListField(args.add_deny_chats, 'any', refOpts) } : {}),
      };
      const res = await callBridge('action', { action: 'create_hook', params: resolved });
      return detail ? res.data : summarizeRule((res.data ?? {}) as Record<string, unknown>);
    }

    case 'update': {
      const args = updateParamsSchema.parse(params);
      const refOpts = { session, sessionsHint: args.sessions, deps };
      const remOpts = { ...refOpts, allowRawFallback: true };
      const resolved = {
        ...args,
        ...(args.allow_groups ? { allow_groups: await resolveListField(args.allow_groups, 'group', refOpts) } : {}),
        ...(args.add_allow_groups ? { add_allow_groups: await resolveListField(args.add_allow_groups, 'group', refOpts) } : {}),
        ...(args.remove_allow_groups ? { remove_allow_groups: await resolveListField(args.remove_allow_groups, 'group', remOpts) } : {}),
        ...(args.allow_chats ? { allow_chats: await resolveListField(args.allow_chats, 'any', refOpts) } : {}),
        ...(args.add_allow_chats ? { add_allow_chats: await resolveListField(args.add_allow_chats, 'any', refOpts) } : {}),
        ...(args.remove_allow_chats ? { remove_allow_chats: await resolveListField(args.remove_allow_chats, 'any', remOpts) } : {}),
        ...(args.deny_chats ? { deny_chats: await resolveListField(args.deny_chats, 'any', refOpts) } : {}),
        ...(args.add_deny_chats ? { add_deny_chats: await resolveListField(args.add_deny_chats, 'any', refOpts) } : {}),
        ...(args.remove_deny_chats ? { remove_deny_chats: await resolveListField(args.remove_deny_chats, 'any', remOpts) } : {}),
      };
      const res = await callBridge('action', { action: 'update_hook', params: resolved });
      return detail ? res.data : summarizeRule((res.data ?? {}) as Record<string, unknown>);
    }

    case 'delete': {
      const args = idOnlySchema.parse(params);
      const res = await callBridge('action', { action: 'delete_hook', params: args });
      return res.data ?? { deleted: args.id };
    }

    case 'enable': {
      const args = idOnlySchema.parse(params);
      const res = await callBridge('action', { action: 'enable_hook', params: args });
      return detail ? res.data : summarizeRule((res.data ?? {}) as Record<string, unknown>);
    }

    case 'disable': {
      const args = idOnlySchema.parse(params);
      const res = await callBridge('action', { action: 'disable_hook', params: args });
      return detail ? res.data : summarizeRule((res.data ?? {}) as Record<string, unknown>);
    }

    case 'test': {
      const args = testParamsSchema.parse(params);
      const resolvedChat = args.chat_jid
        ? await resolveHookRef(args.chat_jid, args.is_group ? 'group' : 'any', {
          session: args.session ?? session,
          deps,
        })
        : undefined;
      const res = await callBridge('action', {
        action: 'test_hook',
        params: { ...args, ...(resolvedChat ? { chat_jid: resolvedChat } : {}) },
      });
      return detail ? res.data : summarizeDelivery((res.data ?? {}) as Record<string, unknown>);
    }

    case 'deliveries': {
      const args = deliveriesParamsSchema.parse(params);
      const res = await callBridge('action', { action: 'get_hook_deliveries', params: args });
      const data = (res.data ?? {}) as { count?: number; deliveries?: Record<string, unknown>[] };
      if (detail) return data;
      const deliveries = Array.isArray(data.deliveries) ? data.deliveries.map(summarizeDelivery) : [];
      return { count: deliveries.length, deliveries };
    }
  }
}

export function createHookTools(deps: HooksDeps = {}) {
  return {
    hook_action: {
      description: 'Manage real-time incoming-message event hooks (local command hooks & HTTP webhooks) across all WhatsApp sessions. Safe anti-noise defaults ignore groups, status@broadcast, @newsletter, and own messages; pass allow_groups (names, #g IDs, or JIDs) for VIP groups, only_mentions=true for @-mentions in groups, or allow_chats/deny_chats. Actions: list, get, create, update, delete, enable, disable, test, deliveries, help.',
      schema: z.object({
        action: z.enum(['list', 'get', 'create', 'update', 'delete', 'enable', 'disable', 'test', 'deliveries', 'help'])
          .default('list')
          .describe('Hook action name or help.'),
        params: z.record(z.string(), z.unknown()).default({}).describe('Action parameters. Call action="help" (or params={"action":"create"}) for schema.'),
        session: z.string().trim().min(1).optional().describe('Optional session hint used when resolving #g/#c or chat/group names in filter lists.'),
        detail: z.boolean().default(false).describe('Return full bridge payload instead of compact output.'),
      }),
      run: (input: { action: HookActionName; params: Record<string, unknown>; session?: string; detail: boolean }) =>
        runHookAction(input, deps),
    },
  };
}
