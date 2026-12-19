// The administrator's page: first setup, sign-in, WhatsApp sessions and granted accesses.
import { existsSync } from 'node:fs';
import { Database } from 'bun:sqlite';
import { join } from 'node:path';
import type { OAuthStore } from './oauth-store';
import { accountOfStore } from './remote-access';
import type { createAdmin } from './remote-admin';
import { type createCookies, type createLogins, LOGIN_TTL_MS } from './remote-login';
import { confirmRemovePage, errorPage, pairingPage, panelPage, type PanelSession, setupCodePage, setupPage, signInPage } from './remote-page';
import { canonicalSessionName, readSessionsRegistry, resolveSessionStoreDir, sessionLabel } from './sessions';

// An empty server left public without an owner stops accepting one.
export const SETUP_WINDOW_MS = 60 * 60_000;
// WhatsApp drops a pairing code after about three minutes.
const PAIRING_TTL_MS = 160_000;

export type CallBridge = (action: string, params?: Record<string, unknown>, session?: string) => Promise<any>;

type Deps = {
  origin: string;
  store: OAuthStore;
  admin: ReturnType<typeof createAdmin>;
  logins: ReturnType<typeof createLogins>;
  cookies: ReturnType<typeof createCookies>;
  callBridge: CallBridge;
  readForm: (request: Request) => Promise<URLSearchParams | undefined>;
  baseDir: string;
  now: () => number;
};

export function linkedSessions(baseDir: string): Array<{ name: string; label: string; account: string }> {
  return Object.keys(readSessionsRegistry(baseDir).sessions).sort().flatMap(name => {
    const account = accountOfStore(resolveSessionStoreDir(name, baseDir).dir);
    return account ? [{ name, label: sessionLabel(name, baseDir), account }] : [];
  });
}

function hasMessages(baseDir: string): boolean {
  return Object.keys(readSessionsRegistry(baseDir).sessions).some(name => {
    const path = join(resolveSessionStoreDir(name, baseDir).dir, 'messages.db');
    if (!existsSync(path)) return false;
    const db = new Database(path, { readonly: true });
    try { return !!db.query('SELECT 1 FROM chats LIMIT 1').get(); } catch { return true; } finally { db.close(); }
  });
}

export function createPanel(deps: Deps) {
  const { origin, store, admin, logins, cookies, callBridge, readForm, baseDir, now } = deps;
  const startedAt = now();
  const pairings = new Map<string, { code: string; expires: number }>();

  const go = (path: string, cookie?: string) => new Response(null, {
    status: 303, headers: { Location: path, 'Cache-Control': 'no-store', ...(cookie ? { 'Set-Cookie': cookie } : {}) },
  });
  const enter = () => go('/', cookies.set('panel', admin.openBrowser(), admin.browserSeconds));

  /** An empty server is claimed freely; one that already has accounts asks their owner. */
  function setupMode(): 'open' | 'code' | 'closed' {
    if (linkedSessions(baseDir).length) return 'code';
    return hasMessages(baseDir) || now() - startedAt > SETUP_WINDOW_MS ? 'closed' : 'open';
  }

  async function setup(request: Request, ip: string): Promise<Response> {
    if (store.getAdmin()) return go('/');
    if (!logins.allow(`setup:${ip}`, 60)) return errorPage('Demasiados intentos. Espera 15 minutos.', 429);
    const mode = setupMode();
    if (mode === 'closed') return errorPage('La configuración inicial está cerrada. Reinicia el servicio si acabas de instalarlo, o crea el administrador desde la terminal del servidor: wa admin <usuario>.', 403);
    if (request.method === 'GET') {
      if (mode === 'open') return setupPage();
      const { login, secret } = logins.start();
      const page = setupCodePage(login);
      page.headers.append('Set-Cookie', cookies.set(`login_${login.id}`, secret, LOGIN_TTL_MS / 1000));
      return page;
    }
    const form = await readForm(request);
    if (!form) return errorPage('Solicitud no válida.');
    const id = form.get('login') ?? '';
    const login = /^[a-f0-9]{32}$/.test(id) ? logins.get(id, cookies.read(request, `login_${id}`)) : undefined;
    if (mode === 'code') {
      if (!login || login.request) return go('/setup');
      switch (form.get('step')) {
        case 'request': return setupCodePage(login, logins.requestCode(login, form.get('session') ?? '', ip));
        case 'verify': {
          const error = logins.verifyCode(login, form.get('code') ?? '', ip);
          return login.verified ? setupPage(undefined, login.id) : setupCodePage(login, error);
        }
        case 'back': logins.cancelCode(login); return setupCodePage(login);
      }
      if (!login.verified) return setupCodePage(login, 'Confirma primero el código.');
    }
    const error = await admin.create(form.get('username') ?? '', form.get('password') ?? '', form.get('repeated') ?? '');
    if (error) return store.getAdmin() ? go('/') : setupPage(error, login?.id, form.get('username') ?? '');
    if (login) logins.finish(login);
    return enter();
  }

  async function listSessions(): Promise<PanelSession[]> {
    const data = await callBridge('list_sessions');
    return (data.sessions as Array<Record<string, any>>)
      .map(s => ({ name: String(s.session), label: sessionLabel(String(s.session), baseDir), account: s.own_number as string | undefined, connected: !!s.logged_in }))
      // Every store has "default", even when nobody uses it.
      .filter(s => s.account || s.name !== 'default' || s.label !== 'default');
  }

  async function panel(notice?: string, error?: string): Promise<Response> {
    let sessions: PanelSession[] = [];
    try { sessions = await listSessions(); } catch { error ??= 'El puente de WhatsApp no responde. Vuelve a cargar la página en unos segundos.'; }
    const grants = store.listGrants().map(g => ({ ...g, labels: Object.keys(g.sessions).map(name => sessionLabel(name, baseDir)) }));
    return panelPage({ sessions, grants, url: `${origin}/mcp`, username: store.getAdmin()!.username, notice, error });
  }

  async function pairing(name: string): Promise<Response> {
    const session = (await listSessions().catch(() => [])).find(s => s.name === name);
    const label = sessionLabel(name, baseDir);
    if (session?.connected) { pairings.delete(name); return panel(`Listo: ${label} quedó enlazada.`); }
    const pending = pairings.get(name);
    return pairingPage(label, pending && pending.expires > now() ? pending.code : undefined);
  }

  async function link(form: URLSearchParams): Promise<Response> {
    const typed = (form.get('name') ?? '').trim().toLowerCase().replace(/\s+/g, '-');
    if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(typed)) return panel(undefined, 'El nombre solo puede tener letras sin tilde, números y guiones.');
    const phone = (form.get('phone') ?? '').replace(/\D/g, '');
    if (phone.length < 8 || phone.length > 15) return panel(undefined, 'Escribe el número completo, con código de país.');
    if (!logins.allow('pairing', 10)) return panel(undefined, 'Pediste demasiados códigos de enlace. Espera 15 minutos.');
    const name = canonicalSessionName(typed, baseDir);
    const url = `/?enlazar=${encodeURIComponent(name)}`;
    try {
      const data = await callBridge('start_pairing', { phone }, name);
      if (data?.logged_in) return panel(undefined, `La sesión ${sessionLabel(name, baseDir)} ya está enlazada. Usa otro nombre.`);
      pairings.set(name, { code: String(data.pairing_code), expires: now() + PAIRING_TTL_MS });
      return go(url);
    } catch (error) {
      // A session that was removed and added back is still linked: it connects without a code.
      if ((await listSessions().catch(() => [])).some(s => s.name === name && s.connected)) return go(url);
      return panel(undefined, `WhatsApp no dio el código: ${error instanceof Error ? error.message : error}`);
    }
  }

  return {
    async handle(request: Request, ip: string): Promise<Response | undefined> {
      const url = new URL(request.url);
      const route = `${request.method} ${url.pathname}`;
      if (!['GET /', 'GET /setup', 'POST /setup', 'GET /login', 'POST /login', 'POST /logout', 'POST /sessions', 'POST /access', 'POST /password'].includes(route)) return undefined;
      if (request.method === 'POST' && request.headers.get('origin') !== origin) return errorPage('Solicitud no válida.', 403);
      if (url.pathname === '/setup') return setup(request, ip);
      if (!store.getAdmin()) return go('/setup');
      if (route === 'GET /login') return go('/');
      if (route === 'POST /login') {
        const form = await readForm(request);
        const error = await admin.checkPassword(form?.get('username') ?? '', form?.get('password') ?? '', ip);
        return error ? signInPage(error) : enter();
      }

      const secret = cookies.read(request, 'panel');
      if (!admin.isOpen(secret)) return route === 'GET /' ? signInPage() : go('/');
      if (route === 'GET /') {
        const name = url.searchParams.get('enlazar');
        return name && /^[a-z0-9][a-z0-9_-]{0,31}$/.test(name) ? pairing(name) : panel();
      }
      const form = await readForm(request);
      if (!form) return errorPage('Solicitud no válida.');
      switch (route) {
        case 'POST /logout': admin.closeBrowser(secret); return go('/', cookies.set('panel', '', 0));
        case 'POST /access': store.revoke(form.get('id') ?? ''); return go('/');
        case 'POST /password': {
          const error = await admin.changePassword(form.get('current') ?? '', form.get('password') ?? '', form.get('repeated') ?? '', ip);
          return error ? panel(undefined, error) : enter();
        }
      }
      if (form.get('step') === 'link') return link(form);
      const name = form.get('name') ?? '';
      if (form.get('step') === 'remove') return confirmRemovePage(name, sessionLabel(name, baseDir));
      if (form.get('step') !== 'remove-confirmed') return go('/');
      try {
        await callBridge('remove_session', { name });
        return panel(`Se quitó ${name}. Ciérrala también en el teléfono: WhatsApp, Dispositivos vinculados.`);
      } catch (error) {
        return panel(undefined, `No se pudo quitar: ${error instanceof Error ? error.message : error}`);
      }
    },
  };
}
