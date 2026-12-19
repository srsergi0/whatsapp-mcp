import { randomBytes } from 'node:crypto';
import { type OAuthStore, sha256 } from './oauth-store';
import { sameHash } from './remote-login';

const PANEL_TTL_MS = 12 * 60 * 60_000;
export const MIN_PASSWORD = 10;
const MAX_PASSWORD = 200;

export const cleanUsername = (value: string) => value.normalize('NFC').trim().toLowerCase().slice(0, 40);
export const hashPassword = (password: string) => Bun.password.hash(password.normalize('NFC'));

/** The single administrator: password checks and signed-in browsers. */
export function createAdmin(store: OAuthStore, allow: (key: string, max: number) => boolean, now: () => number) {
  const browsers = new Map<string, { expires: number; passwordHash: string }>();
  // Checked when the user name is wrong, so both cases take the same time.
  const decoy = hashPassword(randomBytes(16).toString('hex'));
  // One at a time: each check uses tens of MB on purpose.
  let queue: Promise<unknown> = decoy;
  const oneByOne = <T>(work: () => Promise<T>): Promise<T> => {
    const result = queue.then(work);
    queue = result.catch(() => undefined);
    return result;
  };

  async function checkPassword(username: string, password: string, ip: string): Promise<string | undefined> {
    if (!allow(`password:${ip}`, 10) || !allow('password', 300)) return 'Demasiados intentos. Espera 15 minutos.';
    const admin = store.getAdmin();
    const known = !!admin && sameHash(sha256(cleanUsername(username)), sha256(admin.username));
    const hash = known ? admin.password_hash : await decoy;
    const ok = await oneByOne(() => Bun.password.verify(password.slice(0, MAX_PASSWORD).normalize('NFC'), hash));
    return ok && known ? undefined : 'Usuario o contraseña incorrectos.';
  }

  function invalidPassword(password: string, repeated: string): string | undefined {
    if (password.length < MIN_PASSWORD) return `La contraseña necesita al menos ${MIN_PASSWORD} caracteres.`;
    if (password.length > MAX_PASSWORD) return 'La contraseña es demasiado larga.';
    return password === repeated ? undefined : 'Las contraseñas no coinciden.';
  }

  return {
    checkPassword,

    async create(username: string, password: string, repeated: string): Promise<string | undefined> {
      const name = cleanUsername(username);
      if (!name) return 'Escribe un usuario.';
      const invalid = invalidPassword(password, repeated);
      if (invalid) return invalid;
      const hash = await oneByOne(() => hashPassword(password));
      return store.createAdmin(name, hash) ? undefined : 'Ya existe un administrador.';
    },

    async changePassword(current: string, password: string, repeated: string, ip: string): Promise<string | undefined> {
      const admin = store.getAdmin();
      if (!admin) return 'No hay administrador.';
      const invalid = invalidPassword(password, repeated) ?? await checkPassword(admin.username, current, ip);
      if (invalid) return invalid;
      store.replaceAdmin(admin.username, await oneByOne(() => hashPassword(password)));
    },

    /** Remembers this browser and returns the secret for its cookie. */
    openBrowser(): string {
      for (const [key, browser] of browsers) if (browser.expires <= now()) browsers.delete(key);
      const secret = randomBytes(32).toString('base64url');
      browsers.set(sha256(secret), { expires: now() + PANEL_TTL_MS, passwordHash: store.getAdmin()!.password_hash });
      return secret;
    },
    /** A new password, also one set from the terminal, signs out every browser. */
    isOpen(secret: string | undefined): boolean {
      const browser = secret ? browsers.get(sha256(secret)) : undefined;
      return !!browser && browser.expires > now() && browser.passwordHash === store.getAdmin()?.password_hash;
    },
    closeBrowser(secret: string | undefined) { if (secret) browsers.delete(sha256(secret)); },
    browserSeconds: PANEL_TTL_MS / 1000,
  };
}
