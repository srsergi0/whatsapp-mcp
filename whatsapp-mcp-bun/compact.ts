/* eslint-disable @typescript-eslint/no-explicit-any */

/**
 * Token-lean rendering of messages/inbox for LLMs.
 * A JSON message costs ~8x its content (repeated jids, ISO time + epoch, 32-char ids...);
 * a transcript line costs ~1.5x. Times are shown in the server's local timezone.
 */

export interface RenderOpts {
  /** append "#<last 8 chars of id>" so the message can be referenced by other tools */
  ids: boolean;
  /** cut long texts, with a marker telling how much was dropped */
  maxChars: number;
}

export const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone;

const hm = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false });
const ymd = new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit' });
const md = new Intl.DateTimeFormat('en-CA', { month: '2-digit', day: '2-digit' });

export const localHM = (ts: number) => hm.format(new Date(ts * 1000));
export const localDay = (ts: number) => ymd.format(new Date(ts * 1000));
/** "HH:MM" for today, "MM-DD HH:MM" otherwise */
export const localShort = (ts: number) => (localDay(ts) === localDay(Date.now() / 1000) ? localHM(ts) : `${md.format(new Date(ts * 1000))} ${localHM(ts)}`);

export const shortId = (id: string) => `#${id.slice(-8)}`;

/** seconds -> "3h 12m" / "2d 4h" */
export function humanAgo(sec: number): string {
  const m = Math.max(0, Math.round(sec / 60));
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${m - h * 60}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

function clip(s: string, max: number): string {
  if (max <= 0 || s.length <= max) return s;
  return `${s.slice(0, max)}…[+${s.length - max} chars]`;
}

const kb = (n?: number) => (n ? (n >= 1048576 ? `${(n / 1048576).toFixed(1)}MB` : `${Math.max(1, Math.round(n / 1024))}KB`) : '');

/** What the message is, in a few words. */
function bodyOf(m: any, max: number): string {
  const text = m.text ?? '';
  const cap = m.caption ?? '';
  const x = m.extra ?? {};
  const med = m.media ?? {};
  switch (m.type) {
    case 'text': return clip(text, max) + (x.link?.url && !text.includes(x.link.url) ? ` <${x.link.url}>` : '');
    case 'image': case 'video': return `[${m.type}${x.gif ? ' gif' : ''} ${kb(med.size)}${med.seconds ? ` ${med.seconds}s` : ''}]${cap ? ' ' + clip(cap, max) : ''}`.replace(/ \]/, ']');
    case 'voice': case 'audio': return `[${m.type}${med.seconds ? ` ${med.seconds}s` : ''}]`;
    case 'document': return `[doc ${med.name ?? ''} ${kb(med.size)}]${cap ? ' ' + clip(cap, max) : ''}`.replace(/ \]/, ']');
    case 'sticker': return cap ? (cap.startsWith('[') ? clip(cap, max) : `[sticker] ${clip(cap, max)}`) : '[sticker]';
    case 'location': return `[location ${x.latitude},${x.longitude}${x.name ? ' ' + x.name : ''}${x.address ? ' ' + x.address : ''}]`;
    case 'live_location': return `[live location ${x.latitude},${x.longitude}]`;
    case 'contact': case 'contacts': return `[contact ${(x.contacts ?? []).map((c: any) => `${c.name} ${(c.phones ?? []).join('/')}`).join('; ')}]`;
    case 'poll': return `[poll] ${clip(text, max)}: ${(x.options ?? []).join(' | ')}`;
    case 'event': return `[event] ${clip(text, max)}${x.description ? ' - ' + clip(x.description, 200) : ''}`;
    case 'system': return `· ${clip(text, max)}`;
    case 'button_response': case 'list_response': return `[choice] ${clip(text, max)}`;
    default: return text ? clip(text, max) : `[${m.type}]`;
  }
}

const STATUS_MARK: Record<string, string> = { read: ' ✓✓read', played: ' ✓✓played', failed: ' ✗failed' };

/** One message (plus quote/reactions lines) as transcript text. `stamp` formats the time prefix. */
export function renderMessage(m: any, o: RenderOpts, stamp: (ts: number) => string, withChat?: string): string {
  const who = m.from_me ? 'me' : (m.sender_name ?? m.sender ?? '?');
  const flags = `${m.edited ? ' (edited)' : ''}${m.deleted ? ' (deleted)' : ''}${m.starred ? ' ★' : ''}${m.pinned ? ' 📌' : ''}${m.forwarded ? ' (fwd)' : ''}`;
  const status = m.from_me ? (STATUS_MARK[m.status] ?? '') : '';
  const body = bodyOf(m, o.maxChars).replace(/\n/g, '\n    ');
  let out = `[${stamp(m.ts)}] ${withChat ? withChat + ' · ' : ''}${who}: ${body}${flags}${status}${o.ids ? ' ' + shortId(m.id) : ''}`;
  if (m.quoted) {
    const q = m.quoted;
    const qt = q.text ?? (q.unavailable ? '(original unavailable)' : `[${q.type ?? 'message'}]`);
    out += `\n    ↪ ${q.from ?? '?'}${q.time ? ' ' + localShort(Math.floor(Date.parse(q.time) / 1000)) : ''}: ${clip(String(qt).replace(/\n/g, ' '), Math.min(o.maxChars || 160, 160))}`;
  }
  if (m.reactions?.length) out += `\n    ${m.reactions.join(' ')}`;
  return out;
}
