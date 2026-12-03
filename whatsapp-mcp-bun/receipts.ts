import { createReadStream, existsSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { storeDir } from './bridge';
import { shortId } from './compact';
import { readContacts } from './contacts';

type Event = {
  type: string;
  chat_jid: string;
  sender: string;
  message_ids: string[];
  receipt_type: string;
  ts: string;
};

const receiptState: Record<string, { rank: number; label: string }> = {
  '': { rank: 1, label: 'delivered' },
  delivered: { rank: 1, label: 'delivered' },
  read: { rank: 2, label: 'read' },
  played: { rank: 3, label: 'played' },
};

export async function readReceipts(chat: string | undefined, id: string | undefined, limit: number, detail: boolean, dir = storeDir) {
  const path = join(dir, 'events.jsonl');
  if (!existsSync(path)) return [];
  const contacts = detail ? undefined : readContacts(dir);
  const raw: Event[] = [];
  const latest = new Map<string, { at: string; rank: number; chat: string; message: string; reader: string; status: string }>();

  for await (const line of createInterface({ input: createReadStream(path), crlfDelay: Infinity })) {
    let event: Event;
    try { event = JSON.parse(line); } catch { continue; }
    if (event?.type !== 'receipt' || (chat && chat !== event.chat_jid) || !Array.isArray(event.message_ids)) continue;
    if (id && !event.message_ids.includes(id)) continue;
    if (detail) {
      raw.push(event);
      if (raw.length > limit) raw.shift();
      continue;
    }
    const state = receiptState[event.receipt_type];
    if (!state || !event.sender) continue;
    const sender = contacts!.canonical(event.sender);
    for (const message of event.message_ids) {
      if (id && message !== id) continue;
      const key = JSON.stringify([event.chat_jid, message, sender]);
      const previous = latest.get(key);
      if (previous && (previous.rank > state.rank || (previous.rank === state.rank && previous.at > event.ts))) continue;
      latest.delete(key);
      latest.set(key, {
        chat: event.chat_jid, message: shortId(message), reader: contacts!.name(sender) ?? sender,
        status: state.label, rank: state.rank, at: event.ts,
      });
    }
  }
  return detail ? raw.reverse() : [...latest.values()].slice(-limit).reverse().map(({ rank, ...row }) => row);
}
