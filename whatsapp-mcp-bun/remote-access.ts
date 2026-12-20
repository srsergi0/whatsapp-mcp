import { Database } from 'bun:sqlite';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { extname, join } from 'node:path';
import { repoDir, storeDir as defaultStoreDir } from './bridge';
import type { RemoteFiles } from './remote-files';
import { canonicalSessionName, readSessionsRegistry, resolveSessionStoreDir } from './sessions';

/** Session name -> WhatsApp number linked when the access was granted. */
export type GrantedSessions = Record<string, string>;

// Allowlist: a tool added later stays unavailable to remote clients until it is listed here.
// Out on purpose: sessions (administration), session_pair, session_update and hook_action.
export const REMOTE_TOOLS = new Set([
  'session_status', 'get_messages', 'inbox', 'receipts', 'report', 'chat_memory', 'search_groups', 'search_contacts',
  'message_action', 'chat_action', 'poll', 'account_action', 'group', 'community', 'channel',
]);

const isPathParam = (key: string) => /(^|_)path$/i.test(key);

/** WhatsApp number linked to a session store, or undefined when nothing is linked. */
export function accountOfStore(dir: string): string | undefined {
  const path = join(dir, 'whatsapp.db');
  if (!existsSync(path)) return undefined;
  const db = new Database(path, { readonly: true });
  try {
    const row = db.query<{ jid: string }, []>('SELECT jid FROM whatsmeow_device LIMIT 1').get();
    return row?.jid.match(/^\d+/)?.[0];
  } catch {
    return undefined;
  } finally {
    db.close();
  }
}

export type RemoteAccess = ReturnType<typeof createRemoteAccess>;

export function createRemoteAccess(
  grantId: string,
  /** Read on every call: the administrator can change the sessions while a client is connected. */
  currentSessions: () => GrantedSessions,
  files: RemoteFiles,
  baseDir = defaultStoreDir,
) {
  const sessionNames = () => Object.keys(currentSessions()).sort();

  function resolveSession(raw: unknown): string {
    if (raw !== undefined && typeof raw !== 'string') throw new Error('Sesión no válida.');
    const granted = currentSessions();
    const names = Object.keys(granted).sort();
    let name = canonicalSessionName(raw, baseDir);
    if (!name) {
      const preferred = readSessionsRegistry(baseDir).default_session;
      if (names.includes(preferred)) name = preferred;
      else if (names.length === 1) name = names[0];
      else throw new Error(`Indica session: ${names.join(', ')}.`);
    }
    if (!names.includes(name)) {
      throw new Error(`Esta conexión no tiene acceso a esa sesión. Autorizadas: ${names.join(', ')}. El administrador puede agregar otra en el panel.`);
    }
    // The grant is for the number that was linked then, not for whatever is linked under that name later.
    if (!Object.hasOwn(readSessionsRegistry(baseDir).sessions, name)
      || accountOfStore(resolveSessionStoreDir(name, baseDir).dir) !== granted[name]) {
      throw new Error(`La sesión "${name}" ya no está enlazada al número que se autorizó. El administrador puede autorizarla de nuevo en el panel.`);
    }
    return name;
  }

  return {
    grantId,
    files,
    resolveSession,
    instructions: () => `Remote connection. Authorized sessions when connecting: ${sessionNames().join(', ')} (the sessions tool gives the current ones). Server file paths are not available: to send a file call file_upload first and pass its media_path; download_media (message_action) returns the content of the attachments, so use it to read or look at what somebody sent: images, PDFs (text, or page images when scanned), Office and text files, videos (a few frames). Audio only comes as a link, voice notes converted to MP3. It also returns a temporary url that needs no login (a plain GET, e.g. curl) to save the original.`,
    list: () => sessionNames().map(session => {
      try { resolveSession(session); return { session, available: true }; } catch { return { session, available: false }; }
    }),

    /** Checks a tool call and returns it with the session made explicit and the files resolved. */
    prepare(tool: string, input: any) {
      if (!REMOTE_TOOLS.has(tool)) throw new Error('Herramienta no disponible en remoto.');
      const out = { ...input, session: resolveSession(input?.session) };
      if (!out.params) return out;
      const params = { ...out.params };
      for (const [key, value] of Object.entries(params)) {
        if (key === 'save_to') {
          if (value) throw new Error('save_to no está disponible en remoto: la descarga devuelve un enlace temporal.');
        } else if (isPathParam(key)) {
          if (value === '') continue;
          const transcoded = out.action === 'send_sticker' || key === 'audio_path' || !!params.voice_note || !!params.gif
            || extname(String(value)).toLowerCase() === '.gif';
          params[key] = files.resolveUpload(grantId, value, transcoded);
        }
      }
      return { ...out, params };
    },

    /** Removes server details from a result. */
    finish(tool: string, input: any, output: unknown): unknown {
      if (tool === 'session_status') {
        const status = (output ?? {}) as Record<string, unknown>;
        return { session: input.session, connected: !!status.connected, logged_in: !!status.logged_in };
      }
      if (tool === 'message_action' && input.action === 'download_media') return toLinks(output, input.session);
      return output;
    },

    redact(message: string): string {
      return [baseDir, repoDir.replace(/[\\/]$/, ''), homedir()]
        .reduce((text, dir) => dir.length > 1 ? text.replaceAll(dir, '…') : text, message);
    },
  };

  function toLinks(value: unknown, session: string): unknown {
    if (Array.isArray(value)) return value.map(item => toLinks(item, session));
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).map(([key, item]) => {
      if (!isPathParam(key)) return [key, toLinks(item, session)];
      return [key.replace(/path$/i, 'url'), typeof item === 'string' && item ? files.createDownload(grantId, session, item) : null];
    }));
  }
}
