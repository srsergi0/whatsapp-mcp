import { expect, test } from 'bun:test';
import { buildWebhookPayload } from './webhook';

test('buildWebhookPayload maps a messages.db row to the webhook JSON', () => {
  const row = {
    rowid: 7, id: 'ABC123', chat_jid: '120363000000000000@g.us', sender: '51999999999',
    content: 'hola', timestamp: '2026-12-04 10:15:30.123456789-05:00', media_type: null, chat_name: 'Equipo',
  };
  expect(buildWebhookPayload(row, 'Ana')).toEqual({
    chat_jid: '120363000000000000@g.us', chat_name: 'Equipo',
    sender: '51999999999@s.whatsapp.net', sender_name: 'Ana',
    timestamp: '2026-12-04T15:15:30.123Z', text: 'hola', is_group: true, message_id: 'ABC123',
  });
  const media = buildWebhookPayload({ ...row, chat_jid: '51999999999@s.whatsapp.net', content: '', media_type: 'image', chat_name: null });
  expect(media).toMatchObject({ text: '[image]', is_group: false, chat_name: '', sender_name: '' });
});
