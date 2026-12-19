import { randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { sha256 } from './oauth-store';

export const LOGIN_TTL_MS = 15 * 60_000;
export const CODE_TTL_MS = 5 * 60_000;
export const MAX_ATTEMPTS = 5;
const WINDOW_MS = 15 * 60_000;
export const MAX_SENDS = 3;
const MAX_LOGINS = 500;

export type AuthorizeRequest = {
  clientId: string; clientName: string; redirectUri: string; state?: string; codeChallenge: string;
};
type Pending = { label: string; hash?: string; delivered?: boolean; expires: number; attempts: number };
/** A sign-in in progress: an application asking for access or, without request, the first setup. */
export type Login = {
  id: string; secretHash: string; expires: number;
  request?: AuthorizeRequest;
  /** The password (application) or the WhatsApp code (setup) was right. */
  verified: boolean;
  pending?: Pending;
};

export type LoginDeps = {
  host: string;
  /** Canonical name of an existing session, or undefined. */
  findSession: (typed: string) => string | undefined;
  /** Sends text to the session's own number. */
  sendCode: (session: string, text: string) => Promise<unknown>;
  now?: () => number;
  log?: (message: string) => void;
};

/** Fixed-window counter. */
export function createLimiter(now: () => number) {
  const hits = new Map<string, { count: number; reset: number }>();
  return (key: string, max: number, windowMs = WINDOW_MS): boolean => {
    if (hits.size > 5_000) for (const [k, hit] of hits) if (hit.reset <= now()) hits.delete(k);
    const hit = hits.get(key);
    if (!hit || hit.reset <= now()) { hits.set(key, { count: 1, reset: now() + windowMs }); return true; }
    return ++hit.count <= max;
  };
}

export const sameHash = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

export function redirectTarget(uri: string): string {
  const url = new URL(uri);
  return url.host || url.protocol.replace(/:$/, '');
}

/** One line, no control or direction characters: the name comes from whoever registered the client. */
export function cleanName(name: unknown): string {
  const text = typeof name === 'string' ? name.replace(/\s+/g, ' ').replace(/[^\p{L}\p{N}\p{P}\p{S} ]/gu, '').trim() : '';
  return text.slice(0, 40) || 'Aplicación sin nombre';
}

export function createLogins(deps: LoginDeps) {
  const now = deps.now ?? Date.now;
  const log = deps.log ?? ((message: string) => console.error(message));
  const logins = new Map<string, Login>();
  const allow = createLimiter(now);

  return {
    allow,
    start(request?: AuthorizeRequest): { login: Login; secret: string } {
      for (const [id, login] of logins) if (login.expires <= now()) logins.delete(id);
      if (logins.size >= MAX_LOGINS) logins.delete(logins.keys().next().value!);
      const secret = randomBytes(32).toString('base64url');
      const login: Login = { request, id: randomBytes(16).toString('hex'), secretHash: sha256(secret), expires: now() + LOGIN_TTL_MS, verified: false };
      logins.set(login.id, login);
      return { login, secret };
    },

    /** The login, only for the browser that started it. */
    get(id: string, secret: string | undefined): Login | undefined {
      const login = logins.get(id);
      if (!login || !secret || login.expires <= now() || !sameHash(sha256(secret), login.secretHash)) return undefined;
      return login;
    },

    /** Same visible result whether or not the session exists, so the page does not reveal names. */
    requestCode(login: Login, typed: string, ip: string): string | undefined {
      const label = typed.trim().toLowerCase().slice(0, 32);
      if (!label) return 'Escribe el nombre de la sesión.';
      const session = deps.findSession(label);
      if (!allow(`ip:${ip}`, 10) || !allow(`session:${session ?? label}`, MAX_SENDS)) return 'Pediste demasiados códigos. Espera 15 minutos.';
      const pending: Pending = { label, expires: now() + CODE_TTL_MS, attempts: 0 };
      login.pending = pending; // replaces, and so cancels, the previous code
      if (!session) return;
      const code = String(randomInt(0, 100_000_000)).padStart(8, '0');
      pending.hash = sha256(`${login.id}:${code}`);
      const text = `🔐 Código: *${code}*\n\nAlguien está creando el administrador de tu MCP de WhatsApp en ${deps.host}. Quien tenga este código podrá controlar todas sus sesiones.\n\nVence en 5 minutos. Si no fuiste tú, ignora este mensaje y no compartas el código.`;
      deps.sendCode(session, text).then(() => { pending.delivered = true; }).catch(error => {
        log(`Remote setup: code not sent to session ${session}: ${error instanceof Error ? error.message : error}`);
      });
    },

    verifyCode(login: Login, typed: string, ip: string): string | undefined {
      const pending = login.pending;
      if (!pending) return 'Pide un código primero.';
      if (pending.expires <= now()) { login.pending = undefined; return 'El código venció. Pide otro.'; }
      const code = typed.replace(/\D/g, '');
      if (code.length !== 8) return 'El código tiene 8 dígitos.';
      if (!allow(`verify:${ip}`, 30)) return 'Demasiados intentos. Espera 15 minutos.';
      const ok = !!pending.hash && sameHash(sha256(`${login.id}:${code}`), pending.hash);
      if (ok && !pending.delivered) return 'WhatsApp todavía está confirmando el envío. Inténtalo de nuevo en unos segundos.';
      if (ok) { login.verified = true; login.pending = undefined; return; }
      if (++pending.attempts >= MAX_ATTEMPTS) { login.pending = undefined; return 'Demasiados intentos fallidos. Pide otro código.'; }
      return `Código incorrecto. Te quedan ${MAX_ATTEMPTS - pending.attempts} intentos.`;
    },

    cancelCode(login: Login) { login.pending = undefined; },
    finish(login: Login) { logins.delete(login.id); },
  };
}

/** Cookies only for this origin; __Host- needs https, so the local test address does without it. */
export function createCookies(local: boolean) {
  const full = (name: string) => `${local ? '' : '__Host-'}wa_${name}`;
  return {
    set: (name: string, value: string, maxAge: number) =>
      `${full(name)}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Strict${local ? '' : '; Secure'}`,
    read: (request: Request, name: string) => (request.headers.get('cookie') ?? '').split(/;\s*/)
      .find(part => part.startsWith(full(name) + '='))?.slice(full(name).length + 1),
  };
}
