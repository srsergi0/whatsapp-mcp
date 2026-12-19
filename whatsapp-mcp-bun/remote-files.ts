import { randomBytes } from 'node:crypto';
import { closeSync, createWriteStream, existsSync, mkdirSync, openSync, readSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, extname, join, sep } from 'node:path';
import { storeDir } from './bridge';
import { sanitizeOutputFilename } from './history';

const TTL_MS = 10 * 60_000;
const MAX_FILE = 64 * 1024 * 1024;
const MAX_UPLOADS_PER_GRANT = 20;

type Upload = { grant: string; dir: string; path: string; ticket: string; state: 'waiting' | 'receiving' | 'ready'; expires: number };
type Download = { grant: string; session: string; path: string; expires: number };

export type RemoteFiles = ReturnType<typeof createRemoteFiles>;

// ffmpeg follows text playlists (HLS, concat…) to other files on this server. Real audio, video and
// images have binary headers, so anything that starts as plain text is not given to it.
function looksLikeText(path: string): boolean {
  const head = Buffer.alloc(16);
  const fd = openSync(path, 'r');
  try {
    const size = readSync(fd, head, 0, 16, 0);
    return head.subarray(0, size).every(byte => byte === 9 || byte === 10 || byte === 13 || (byte >= 32 && byte < 127));
  } finally {
    closeSync(fd);
  }
}

/**
 * Temporary files for remote clients: the only files they can send, and the only way to get one out.
 * Each upload belongs to one grant; links are random, expire in 10 minutes and die with the grant.
 */
export function createRemoteFiles(options: {
  publicUrl: string; /** With session, whether the access still includes it. */
  isGrantActive: (grant: string, session?: string) => boolean; baseDir?: string; now?: () => number; maxFile?: number;
}) {
  const { publicUrl, isGrantActive, baseDir = storeDir, now = Date.now, maxFile = MAX_FILE } = options;
  const root = join(baseDir, 'remote-uploads');
  rmSync(root, { recursive: true, force: true }); // leftovers of a previous run have no owner
  const uploads = new Map<string, Upload>();
  const downloads = new Map<string, Download>();

  function drop(id: string) {
    const upload = uploads.get(id);
    uploads.delete(id);
    if (upload) rmSync(upload.dir, { recursive: true, force: true });
  }

  function prune() {
    for (const [id, upload] of uploads) if (upload.expires <= now() && upload.state !== 'receiving') drop(id);
    for (const [id, download] of downloads) if (download.expires <= now()) downloads.delete(id);
  }
  setInterval(prune, 60_000).unref();

  return {
    createUpload(grant: string, filename: string, contentBase64?: string) {
      prune();
      if ([...uploads.values()].filter(u => u.grant === grant).length >= MAX_UPLOADS_PER_GRANT) {
        throw new Error('Demasiados archivos pendientes. Espera unos minutos.');
      }
      const id = randomBytes(16).toString('hex');
      const ticket = randomBytes(32).toString('base64url');
      const dir = join(root, id);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      // Short enough for the 255-byte limit of file names even with multibyte characters.
      const clean = sanitizeOutputFilename(filename);
      const ext = extname(clean).slice(0, 12);
      const path = join(dir, clean.length > 60 ? clean.slice(0, 60 - ext.length) + ext : clean);
      const upload: Upload = { grant, dir, path, ticket, state: 'waiting', expires: now() + TTL_MS };
      uploads.set(id, upload);
      const media_path = `upload://${id}`;
      if (contentBase64 !== undefined) {
        writeFileSync(path, Buffer.from(contentBase64, 'base64'), { mode: 0o600 });
        upload.state = 'ready';
        return { media_path, expires_in: TTL_MS / 1000 };
      }
      return { media_path, upload_url: `${publicUrl}/files/up/${ticket}`, method: 'PUT', max_bytes: maxFile, expires_in: TTL_MS / 1000 };
    },

    /** Turns upload://id into its file. Anything else, a server path included, is refused. */
    resolveUpload(grant: string, ref: unknown, transcoded: boolean): string {
      prune();
      const id = typeof ref === 'string' ? ref.match(/^upload:\/\/([a-f0-9]{32})$/)?.[1] : undefined;
      if (!id) throw new Error('En remoto no se aceptan rutas de archivo. Sube el archivo con file_upload y usa el media_path que devuelve.');
      const upload = uploads.get(id);
      if (!upload || upload.grant !== grant) throw new Error('Ese archivo no existe o ya venció. Súbelo de nuevo con file_upload.');
      if (upload.state !== 'ready') throw new Error('El archivo todavía no se ha subido: envíalo con PUT a upload_url.');
      if ((transcoded || extname(upload.path).toLowerCase() === '.gif') && looksLikeText(upload.path)) {
        throw new Error('El archivo no es un audio, imagen o video válido.');
      }
      return upload.path;
    },

    createDownload(grant: string, session: string, path: string): string {
      const real = realpathSync(path);
      const inside = real.startsWith(realpathSync(baseDir) + sep);
      // Attachments live in one folder per chat; the databases and keys sit next to those folders.
      if (!inside || !/@(s\.whatsapp\.net|lid|g\.us|newsletter|broadcast)$/.test(basename(join(real, '..')))) {
        throw new Error('Archivo no disponible.');
      }
      prune();
      const id = randomBytes(32).toString('base64url');
      downloads.set(id, { grant, session, path: real, expires: now() + TTL_MS });
      return `${publicUrl}/files/${id}`;
    },

    async handle(request: Request): Promise<Response | undefined> {
      const { pathname } = new URL(request.url);
      const gone = () => new Response('Enlace no válido o vencido', { status: 404 });
      prune();
      const ticket = pathname.match(/^\/files\/up\/([\w-]{43})$/)?.[1];
      if (ticket) {
        if (request.method !== 'PUT') return new Response('Usa PUT', { status: 405, headers: { Allow: 'PUT' } });
        const entry = [...uploads].find(([, u]) => u.ticket === ticket && u.state === 'waiting');
        if (!entry || !isGrantActive(entry[1].grant)) return gone();
        const [id, upload] = entry;
        upload.state = 'receiving';
        const file = createWriteStream(upload.path, { flags: 'wx', mode: 0o600 });
        const failed = new Promise<never>((_, reject) => file.once('error', reject));
        failed.catch(() => undefined);
        try {
          let size = 0;
          for await (const chunk of request.body ?? []) {
            size += chunk.byteLength;
            if (size > maxFile) { file.destroy(); drop(id); return new Response('Archivo demasiado grande', { status: 413 }); }
            if (!file.write(chunk)) await Promise.race([new Promise(resolve => file.once('drain', resolve)), failed]);
          }
          await Promise.race([new Promise<void>(resolve => file.end(resolve)), failed]);
        } catch {
          file.destroy();
          drop(id);
          return new Response('No se pudo recibir el archivo', { status: 400 });
        }
        upload.state = 'ready';
        upload.expires = now() + TTL_MS;
        return Response.json({ media_path: `upload://${id}`, bytes: statSync(upload.path).size }, { status: 201 });
      }
      const id = pathname.match(/^\/files\/([\w-]{43})$/)?.[1];
      if (!id) return undefined;
      if (request.method !== 'GET') return new Response('Usa GET', { status: 405, headers: { Allow: 'GET' } });
      const download = downloads.get(id);
      if (!download || !isGrantActive(download.grant, download.session) || !existsSync(download.path)) return gone();
      return new Response(Bun.file(download.path), { headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(basename(download.path)).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16))}`,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, no-store',
      } });
    },
  };
}
