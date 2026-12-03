import { readContacts } from './contacts';
import { compactGroupId, formatJoinedGroups, rememberGroupJids } from './directory';

type Fields = Record<string, unknown>;

export type BridgeResult = { success: boolean; message?: string; id?: string; data?: unknown; filename?: string; path?: string };

function record(value: unknown): Fields {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Fields : {};
}

function rows(value: unknown): Fields[] {
  return Array.isArray(value) ? value.map(record) : [];
}

function pick(value: unknown, fields: string[]): Fields {
  const source = record(value);
  return Object.fromEntries(fields.flatMap(key =>
    source[key] == null || source[key] === '' ? [] : [[key, source[key]]],
  ));
}

const groupSettings = ['topic', 'is_announce', 'is_locked', 'is_ephemeral', 'disappearing_timer', 'membership_approval', 'member_add_mode'];

export function actionOutput(action: string, result: BridgeResult, args: Fields, detail: boolean, dir?: string): unknown {
  const data = result.data;
  if (action === 'get_joined_groups') return formatJoinedGroups(data, args, detail, dir);
  if (detail) return result.id ? { id: result.id, data } : data ?? result;

  switch (action) {
    case 'get_group_info':
    case 'get_group_info_from_link':
    case 'create_group': {
      const source = record(data);
      const rawJid = typeof source.jid === 'string' ? source.jid : '';
      if (rawJid) rememberGroupJids([rawJid]);
      const identity: Fields = {
        ...(rawJid ? { id: compactGroupId(rawJid) } : {}),
        ...pick(source, ['name', 'participant_count']),
      };
      if (args.view === 'settings') return { ...identity, ...pick(source, groupSettings) };
      if (args.view === 'admins' || args.view === 'members') {
        const contacts = readContacts(dir);
        const members = rows(source.participants);
        return {
          ...identity,
          [args.view]: members.filter(member => args.view === 'members' || member.is_admin || member.is_super_admin)
            .map(member => {
              const jid = typeof member.jid === 'string' ? member.jid : '';
              return pick({ ...member, display_name: member.display_name || contacts.name(jid) }, ['jid', 'display_name', 'is_admin', 'is_super_admin']);
            }),
        };
      }
      return identity;
    }
    case 'get_poll_results': {
      const poll = record(data);
      const votes = rows(poll.voters);
      const summary = {
        ...pick(poll.poll, ['question', 'options']),
        votes: poll.tally,
        voters_count: votes.filter(vote => Array.isArray(vote.selected) && vote.selected.length).length,
      };
      return args.view === 'voters' ? {
        ...summary, voters: votes.map(vote => pick(vote, ['voter', 'selected'])),
      } : summary;
    }
    case 'get_sub_groups':
      return rows(data).map(item => pick(item, ['jid', 'name', 'is_default_sub']));
    case 'get_newsletter_messages':
      return rows(data).map(item => pick(item, ['server_id', 'timestamp', 'text', 'media']));
    case 'get_newsletter_message_updates':
      return rows(data).map(item => pick(item, ['server_id', 'views_count', 'forwards_count', 'reaction_counts']));
    case 'get_user_info':
      return Object.entries(record(data)).map(([jid, profile]) => ({ jid, ...pick(profile, ['status', 'verified_name']) }));
    case 'get_profile_picture':
      return pick(data, ['url']);
    case 'is_on_whatsapp':
      return rows(data).map(item => pick(item, ['query', 'is_in', 'jid', 'verified_name']));
    case 'get_status_privacy':
      return rows(data).map(item => ({
        ...pick(item, ['type', 'is_default']),
        contacts: Array.isArray(item.list) ? item.list.length : 0,
      }));
    case 'get_blocklist':
      return rows(record(data).items).map(item => ({ contact: item.pn || item.lid, active: item.active }));
    case 'update_blocklist':
      return { contact: args.jid, state: args.action === 'unblock' ? 'unblocked' : 'blocked' };
    case 'update_group_participants':
    case 'update_group_requests': {
      const changes = rows(data);
      const failures = changes.filter(item => Number(item.error ?? 0) !== 0);
      return { updated: changes.length - failures.length, ...(failures.length ? { failed: failures } : {}) };
    }
    case 'download_media':
      return { file: result.filename, path: result.path };
    default:
      if (result.id) return { id: result.id };
      return data ?? result.message ?? 'OK';
  }
}
