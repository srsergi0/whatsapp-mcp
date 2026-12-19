import type { Grant } from './oauth-store';
import { MIN_PASSWORD } from './remote-admin';
import type { WebhookOptions } from './session-webhook';
import { type AuthorizeRequest, type Login, redirectTarget } from './remote-login';

const escape = (text: string) => text.replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

const STYLE = `
:root{color-scheme:light dark;--bg:#f3f5f2;--card:#fff;--ink:#16211b;--soft:#5a675f;--line:#d5dcd6;--main:#0b6b46;--on:#fff;--bad:#a3261b}
@media(prefers-color-scheme:dark){:root{--bg:#101512;--card:#19201c;--ink:#e9efeb;--soft:#a0ada5;--line:#36413a;--main:#5fd19f;--on:#08221a;--bad:#ff9d92}}
*{box-sizing:border-box}
body{margin:0;min-height:100vh;display:grid;place-items:center;padding:20px 16px;background:var(--bg);color:var(--ink);font:16px/1.5 system-ui,sans-serif}
main{width:100%;max-width:420px;background:var(--card);border:1px solid var(--line);border-radius:14px;padding:26px 24px}
h1{font-size:1.35rem;line-height:1.25;margin:0 0 8px;text-wrap:balance}
p{margin:0 0 16px;color:var(--soft);overflow-wrap:anywhere}
p b{color:var(--ink)}
form{margin:0}
label{display:block;font-weight:600;margin-bottom:6px}
input:not([type=checkbox],[type=hidden]){display:block;width:100%;font:inherit;font-size:1.1rem;padding:11px 12px;color:var(--ink);background:var(--bg);border:1px solid var(--line);border-radius:9px;margin-bottom:12px}
input.code{font-variant-numeric:tabular-nums;letter-spacing:.2em}
button{width:100%;min-height:46px;font:inherit;font-weight:600;border-radius:9px;border:1px solid var(--main);background:var(--main);color:var(--on);cursor:pointer}
button.alt{background:none;color:var(--ink);border-color:var(--line);margin-top:10px}
:focus-visible{outline:3px solid var(--main);outline-offset:2px}
ul{list-style:none;margin:0 0 18px;padding:0;border-top:1px solid var(--line)}
li{display:flex;justify-content:space-between;gap:12px;padding:10px 0;border-bottom:1px solid var(--line);font-weight:600}
li span{font-weight:400;color:var(--soft)}
.error{color:var(--bad);font-weight:600}
main.wide{max-width:640px}
h2{font-size:1.1rem;margin:0 0 10px}
code{font:.92em ui-monospace,monospace;color:var(--ink);overflow-wrap:anywhere}
.pair{font:700 2rem/1.2 ui-monospace,monospace;letter-spacing:.08em;text-align:center;color:var(--ink);margin:0 0 18px}
li{align-items:center}
li div{min-width:0;overflow-wrap:anywhere}
li div span{display:block;font-size:.92rem}
li button{white-space:nowrap;width:auto;min-height:40px;padding:0 14px;margin:0!important}
li label{display:flex;gap:12px;align-items:center;width:100%;min-height:32px;margin:0;cursor:pointer}
li label span{margin-left:auto}
input[type=checkbox]{flex:none;width:20px;height:20px;accent-color:var(--main)}
.actions{display:flex;gap:8px;flex:none}
@media(max-width:480px){.actions{flex-direction:column}.actions button{width:100%}}
.groups{max-height:300px;overflow:auto}
.notice{color:var(--main);font-weight:600}
summary{cursor:pointer;font-weight:600;margin-bottom:12px}
section{margin-top:22px;padding-top:20px;border-top:1px solid var(--line)}
`;

type PageOptions = { status?: number; formTargets?: string; wide?: boolean; refresh?: number };

function respond(title: string, body: string, { status = 200, formTargets = '', wide, refresh }: PageOptions = {}): Response {
  const nonce = crypto.randomUUID();
  const html = `<!DOCTYPE html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">${refresh ? `<meta http-equiv="refresh" content="${refresh}">` : ''}<title>${title}</title><style nonce="${nonce}">${STYLE}</style></head><body><main${wide ? ' class="wide"' : ''}>${body}</main></body></html>`;
  return new Response(html, { status, headers: {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': `default-src 'none'; style-src 'nonce-${nonce}'; form-action 'self'${formTargets}; frame-ancestors 'none'; base-uri 'none'`,
    'X-Frame-Options': 'DENY',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin',
    'Cache-Control': 'no-store',
  } });
}

export function errorPage(message: string, status = 400): Response {
  return respond('No se pudo continuar', `<h1>No se pudo continuar</h1><p role="alert">${escape(message)}</p>`, { status });
}

const alertOf = (error?: string) => error ? `<p class="error" role="alert">${escape(error)}</p>` : '';
const hidden = (name: string, value: string) => `<input type="hidden" name="${name}" value="${escape(value)}">`;
const formTo = (action: string, inner: string) => `<form method="post" action="${action}">${inner}</form>`;
const button = (step: string, text: string, alt = false) => `<button name="step" value="${step}"${alt ? ' class="alt" formnovalidate' : ''}>${text}</button>`;
const field = (name: string, label: string, attributes: string) => `<label for="${name}">${label}</label><input id="${name}" name="${name}" required ${attributes}>`;

const USERNAME = 'type="text" maxlength="40" autocapitalize="none" autocomplete="username" spellcheck="false"';
const credentials = () => field('username', 'Usuario', `${USERNAME} autofocus`)
  + field('password', 'Contraseña', 'type="password" maxlength="200" autocomplete="current-password"');
const newPassword = () => field('password', `Contraseña nueva, de ${MIN_PASSWORD} caracteres o más`, `type="password" minlength="${MIN_PASSWORD}" maxlength="200" autocomplete="new-password"`)
  + field('repeated', 'Repite la contraseña', 'type="password" maxlength="200" autocomplete="new-password"');

export function setupPage(error?: string, login?: string, username = ''): Response {
  return respond('Crear administrador', `<h1>Crea tu usuario administrador</h1>
    <p>Con él entrarás a este panel y autorizarás las aplicaciones que usen tu WhatsApp.</p>${alertOf(error)}`
    + formTo('/setup', (login ? hidden('login', login) : '')
      + field('username', 'Usuario', `${USERNAME} value="${escape(username)}" autofocus`) + newPassword() + button('create', 'Crear administrador')));
}

/** Setup of a server that already has accounts: their owner confirms it from WhatsApp. */
export function setupCodePage(login: Login, error?: string): Response {
  const form = (inner: string) => formTo('/setup', hidden('login', login.id) + inner);
  return respond('Crear administrador', '<h1>Confirma que este WhatsApp es tuyo</h1>' + (login.pending
    ? `<p>Si la sesión <b>${escape(login.pending.label)}</b> existe y está conectada, recibirás un código en su WhatsApp, en el chat contigo mismo. Vence en 5 minutos.</p>${alertOf(error)}`
      + form(field('code', 'Código de 8 dígitos', 'class="code" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="12" autofocus')
        + button('verify', 'Confirmar código') + button('back', 'Volver', true))
    : `<p>Este servidor ya tiene sesiones enlazadas. Escribe el nombre de una y te enviaremos un código para crear el administrador.</p>${alertOf(error)}`
      + form(field('session', 'Sesión de WhatsApp', 'type="text" maxlength="32" autocapitalize="none" autocomplete="off" spellcheck="false" autofocus')
        + button('request', 'Enviar código'))));
}

export function signInPage(error?: string): Response {
  return respond('Iniciar sesión', `<h1>Iniciar sesión</h1>${alertOf(error)}${formTo('/login', credentials() + button('signin', 'Entrar'))}`);
}

export type PanelSession = { name: string; label: string; account?: string; connected: boolean; webhook?: string };
type Panel = {
  sessions: PanelSession[]; grants: Array<Grant & { labels: string[] }>; url: string; username: string; notice?: string; error?: string;
};

const phoneField = () => field('phone', 'Número de WhatsApp, con código de país', 'type="tel" inputmode="tel" maxlength="24" autocomplete="off"');

const when = (seconds: number) => new Date(seconds * 1000).toLocaleString('es', { dateStyle: 'medium', timeStyle: 'short' });

export function panelPage({ sessions, grants, url, username, notice, error }: Panel): Response {
  const sessionRow = (s: PanelSession) => `<li><div>${escape(s.label)}<span>${s.connected ? `Conectada, +${escape(s.account ?? '')}` : s.account ? `Sin conexión, +${escape(s.account)}` : 'Sin enlazar'}</span><span>${s.webhook ? `Webhook: ${escape(s.webhook)}` : 'Sin webhook'}</span></div><div class="actions">`
    + formTo('/webhooks', hidden('name', s.name) + button('edit', 'Webhook', true))
    + (s.name === 'default' ? '' : formTo('/sessions', hidden('name', s.name) + button('remove', 'Quitar', true))) + '</div></li>';
  const grantRow = (g: Panel['grants'][number]) => `<li><div>${escape(g.client_name)}<span>${g.labels.map(escape).join(', ')}</span><span>Conectada: ${when(g.created_at)}</span><span>Último uso: ${when(g.last_used_at)}</span></div>`
    + formTo('/access', `${hidden('id', g.id)}<div class="actions">${button('edit', 'Editar', true)}${button('revoke', 'Revocar', true)}</div>`) + '</li>';
  return respond('WhatsApp MCP', `<h1>Sesiones de WhatsApp</h1>${notice ? `<p class="notice" role="status">${escape(notice)}</p>` : ''}${alertOf(error)}
    ${sessions.length ? `<ul>${sessions.map(sessionRow).join('')}</ul>` : '<p>Todavía no hay ninguna. Enlaza la primera aquí abajo.</p>'}
    <h2>Enlazar un WhatsApp</h2>
    ${formTo('/sessions', field('name', 'Nombre de la sesión, por ejemplo personal o empresa', 'type="text" maxlength="32" autocapitalize="none" autocomplete="off" spellcheck="false"') + phoneField() + button('link', 'Obtener código'))}
    <section><h2>Aplicaciones con acceso</h2>
    ${grants.length ? `<ul>${grants.map(grantRow).join('')}</ul>` : '<p>Ninguna todavía.</p>'}
    <p>Para conectar una, usa esta dirección: <code>${escape(url)}</code><br>En Claude Code: <code>claude mcp add --transport http whatsapp ${escape(url)}</code></p></section>
    <section><details><summary>Cambiar contraseña</summary>${formTo('/password', field('current', 'Contraseña actual', 'type="password" maxlength="200" autocomplete="current-password"') + newPassword() + button('change', 'Cambiar contraseña'))}</details>
    ${formTo('/logout', `<button class="alt">Cerrar sesión de ${escape(username)}</button>`)}</section>`, { wide: true });
}

export function pairingPage(label: string, code?: string): Response {
  const back = '<form method="get" action="/"><button class="alt">Volver al panel</button></form>';
  if (!code) {
    return respond('Enlazar WhatsApp', `<h1>El código venció</h1><p>Pide otro para enlazar <b>${escape(label)}</b>.</p>${formTo('/sessions', hidden('name', label) + phoneField() + button('link', 'Obtener otro código'))}${back}`);
  }
  return respond('Enlazar WhatsApp', `<h1>Escribe este código en tu teléfono</h1><p class="pair">${escape(code)}</p>
    <p>En WhatsApp: Dispositivos vinculados, Vincular un dispositivo, Vincular con el número de teléfono.</p>
    <p role="status">Esperando a <b>${escape(label)}</b>. Esta página avisa sola cuando quede enlazada.</p>${back}`, { refresh: 4 });
}

export function confirmRemovePage(name: string, label: string): Response {
  return respond('Quitar sesión', `<h1>¿Quitar ${escape(label)}?</h1><p>Las aplicaciones dejarán de usarla. Su historial se conserva en el servidor.</p>
    ${formTo('/sessions', hidden('name', name) + button('remove-confirmed', 'Quitar sesión'))}<form method="get" action="/"><button class="alt">Cancelar</button></form>`);
}

export type GroupOption = { jid: string; name: string; allowed: boolean };
type Webhook = { name: string; label: string; url?: string; own: boolean; options: WebhookOptions; groups: GroupOption[]; error?: string };

export function webhookPage({ name, label, url, own, options, groups, error }: Webhook): Response {
  const check = (field: string, text: string, checked: boolean, value = '1') =>
    `<li><label><input type="checkbox" name="${field}" value="${escape(value)}"${checked ? ' checked' : ''}>${escape(text)}</label></li>`;
  const now = own ? `<p>Ahora envía a <b>${escape(url!)}</b>. La dirección se muestra recortada porque puede incluir una clave.</p>`
    : url ? `<p>Ahora usa el webhook general del servidor, <b>${escape(url)}</b>. Si guardas uno aquí, esta sesión usará solo el suyo.</p>` : '';
  return respond('Webhook', `<h1>Webhook de ${escape(label)}</h1>
    <p>Cada mensaje nuevo que reciba esta sesión se envía a esta dirección, con su contenido.</p>${now}${alertOf(error)}`
    + formTo('/webhooks', `${hidden('name', name)}<label for="url">${own ? 'Dirección nueva, vacía para conservar la actual' : 'Dirección'}</label>
      <input id="url" name="url" type="url" maxlength="2000" autocomplete="off" spellcheck="false" placeholder="https://"${own ? '' : ' required'}>
      <ul>${check('include_from_me', 'Enviar también lo que escribo desde mi teléfono', options.include_from_me)}${check('ignore_groups', 'No enviar mensajes de grupos', options.ignore_groups)}</ul>
      ${groups.length ? `<details${options.allow_groups.length ? ' open' : ''}><summary>Grupos que sí se envían aunque los demás no</summary><ul class="groups">${groups.map(g => check('group', g.name, g.allowed, g.jid)).join('')}</ul></details>` : ''}
      ${button('save', 'Guardar')}${own ? button('remove', 'Borrar webhook', true) : ''}`)
    + '<form method="get" action="/"><button class="alt">Cancelar</button></form>');
}

export function confirmRemoveWebhookPage(name: string, label: string, url: string): Response {
  return respond('Borrar webhook', `<h1>¿Borrar el webhook de ${escape(label)}?</h1><p>Dejará de enviar mensajes a <b>${escape(url)}</b>. Para volver a crearlo necesitarás la dirección completa.</p>
    ${formTo('/webhooks', hidden('name', name) + button('remove-confirmed', 'Borrar webhook'))}<form method="get" action="/"><button class="alt">Cancelar</button></form>`);
}

type SessionOption = { name: string; label: string; account: string };
const sessionOption = (s: SessionOption, checked: boolean) => `<li><label><input type="checkbox" name="session" value="${escape(s.name)}"${checked ? ' checked' : ''}>${escape(s.label)}<span>termina en ${escape(s.account.slice(-3))}</span></label></li>`;

export function editAccessPage(grant: Grant, sessions: Array<SessionOption & { granted: boolean }>, error?: string): Response {
  return respond('Editar acceso', `<h1>Sesiones de ${escape(grant.client_name)}</h1>
    <p>Conectada: ${when(grant.created_at)}. El cambio vale de inmediato, sin volver a conectar.</p>${alertOf(error)}
    ${formTo('/access', `${hidden('id', grant.id)}<ul>${sessions.map(s => sessionOption(s, s.granted)).join('')}</ul>${button('save', 'Guardar')}`)}
    <form method="get" action="/"><button class="alt">Cancelar</button></form>`);
}

/** An application asks for access: password first, then which sessions it gets. */
export function authorizePage(login: Login, request: AuthorizeRequest, sessions: SessionOption[], error?: string): Response {
  const form = (inner: string) => formTo('/authorize', hidden('login', login.id) + inner);
  const cancel = form(button('cancel', 'Cancelar', true));
  const body = !login.verified ? alertOf(error) + form(credentials() + button('signin', 'Continuar'))
    : !sessions.length ? '<p class="error" role="alert">No hay ningún WhatsApp enlazado. Enlaza uno en el panel y vuelve a conectar.</p>'
      : `<h2>¿A qué sesiones le das acceso?</h2><p>Solo podrá leer chats y enviar mensajes en las que marques.</p>${alertOf(error)}`
        + form(`<ul>${sessions.map(s => sessionOption(s, sessions.length === 1)).join('')}</ul>${button('approve', 'Autorizar acceso')}`);
  // Browsers apply form-action to the redirect that follows the form, so the client's address is allowed too.
  const target = new URL(request.redirectUri);
  const allowed = /^https?:$/.test(target.protocol) ? target.origin : target.protocol;
  return respond('Acceso a WhatsApp', `<h1>${escape(request.clientName)} quiere usar tu WhatsApp</h1>
    <p>El acceso se entregará a <b>${escape(redirectTarget(request.redirectUri))}</b>. Continúa solo si tú iniciaste esta conexión.</p>${body}${cancel}`, { formTargets: ` ${allowed}` });
}
