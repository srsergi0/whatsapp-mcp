import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { clearDirectoryCache, resolveTargetRefAsync, rewriteMentionTags } from './directory';
import { buildMediaSqlFilter, chatOfMessage, findLatestMediaMessage, findMediaMessages, loadMessageEnrichments, normalizeMediaFilters, resolveMessageId, saveDownloadedMedia } from './history';
import { readContacts } from './contacts';

const tempDirs: string[] = [];

function makeTempStore() {
  const dir = mkdtempSync(join(tmpdir(), 'wa-dl-test-'));
  tempDirs.push(dir);

  const msgDb = new Database(join(dir, 'messages.db'));
  msgDb.exec(`
    CREATE TABLE chats (
      jid TEXT PRIMARY KEY,
      name TEXT,
      last_message_time TIMESTAMP
    );
    CREATE TABLE messages (
      id TEXT,
      chat_jid TEXT,
      sender TEXT,
      content TEXT,
      timestamp TIMESTAMP,
      is_from_me BOOLEAN,
      media_type TEXT,
      filename TEXT,
      url TEXT,
      media_key BLOB,
      file_sha256 BLOB,
      file_enc_sha256 BLOB,
      file_length INTEGER,
      PRIMARY KEY (id, chat_jid)
    );
  `);

  const waDb = new Database(join(dir, 'whatsapp.db'));
  waDb.exec(`
    CREATE TABLE whatsmeow_contacts (
      our_jid TEXT,
      their_jid TEXT,
      first_name TEXT,
      full_name TEXT,
      push_name TEXT,
      business_name TEXT
    );
    CREATE TABLE whatsmeow_lid_map (
      lid TEXT,
      pn TEXT
    );
  `);

  return { dir, msgDb, waDb };
}

afterEach(() => {
  clearDirectoryCache();
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('normalizeMediaFilters', () => {
  test('maps file extensions passed as media_type to filename filters', () => {
    expect(normalizeMediaFilters('pdf')).toEqual({ mediaType: undefined, filenameFilters: ['.pdf'] });
    expect(normalizeMediaFilters('.docx')).toEqual({ mediaType: undefined, filenameFilters: ['.docx'] });
    expect(normalizeMediaFilters('documento', '.pdf')).toEqual({ mediaType: 'document', filenameFilters: ['.pdf'] });
    expect(normalizeMediaFilters('foto')).toEqual({ mediaType: 'image', filenameFilters: [] });
  });
});

describe('findLatestMediaMessage', () => {
  test('finds the newest PDF in a group by name or JID without needing message_id', () => {
    const { dir, msgDb, waDb } = makeTempStore();
    try {
      const groupJid = '120363430596318285@g.us';
      msgDb.query('INSERT INTO chats VALUES (?, ?, ?)').run(groupJid, 'TCEOS', '2026-12-02 10:30:00-05:00');
      const insertMsg = msgDb.query(
        'INSERT INTO messages (id, chat_jid, sender, content, timestamp, is_from_me, media_type, filename) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      );
      insertMsg.run('OLD_PDF', groupJid, '51955141614@s.whatsapp.net', '', '2026-12-01 09:00:00-05:00', 0, 'document', 'viejo.pdf');
      insertMsg.run('NEW_PDF', groupJid, '51999999999@s.whatsapp.net', 'Adjunto', '2026-12-02 10:25:00-05:00', 1, 'document', 'certificate.pdf');
      insertMsg.run('NEW_IMG', groupJid, '51955141614@s.whatsapp.net', '', '2026-12-02 10:30:00-05:00', 0, 'image', 'foto.jpg');
      insertMsg.run('TEXT_MSG', groupJid, '51955141614@s.whatsapp.net', 'Hola', '2026-12-02 10:31:00-05:00', 0, '', '');
    } finally {
      msgDb.close();
      waDb.close();
    }

    expect(findLatestMediaMessage({ chat_jid: 'TCEOS', filename: '.pdf' }, dir)).toEqual({
      id: 'NEW_PDF',
      chat_jid: '120363430596318285@g.us',
      filename: 'certificate.pdf',
      media_type: 'document',
    });

    // Also works if caller puts "pdf" in media_type
    expect(findLatestMediaMessage({ chat_jid: 'TCEOS', media_type: 'pdf' }, dir)).toEqual({
      id: 'NEW_PDF',
      chat_jid: '120363430596318285@g.us',
      filename: 'certificate.pdf',
      media_type: 'document',
    });

    // Without filters returns the latest attachment overall (the image)
    expect(findLatestMediaMessage({ chat_jid: 'TCEOS' }, dir).id).toBe('NEW_IMG');

    // Sender filter works with "me"
    expect(findLatestMediaMessage({ chat_jid: 'TCEOS', sender: 'me' }, dir).id).toBe('NEW_PDF');

    // Throws clear error if no match
    expect(() => findLatestMediaMessage({ chat_jid: 'TCEOS', filename: '.xlsx' }, dir)).toThrow(/No se encontró ningún adjunto/);
  });
});

describe('one person with two chats (phone number and LID)', () => {
  test('attachments, history and IDs cover both', () => {
    const { dir, msgDb, waDb } = makeTempStore();
    const [phone, lid] = ['51900000001@s.whatsapp.net', '990000000000001@lid'];
    waDb.query('INSERT INTO whatsmeow_lid_map VALUES (?, ?)').run('990000000000001', '51900000001');
    waDb.query('INSERT INTO whatsmeow_contacts (their_jid, full_name) VALUES (?, ?)').run(phone, 'Contacto Ejemplo');
    for (const [chat, id, day] of [[phone, 'DOCPHONE0001', '01'], [lid, 'DOCLID000002', '02'], ['51900000002@s.whatsapp.net', 'DOCOTHER0003', '03']]) {
      msgDb.query('INSERT INTO chats VALUES (?, NULL, NULL)').run(chat);
      msgDb.query("INSERT INTO messages (id, chat_jid, sender, content, timestamp, is_from_me, media_type, filename) VALUES (?, ?, ?, '', ?, 0, 'document', 'a.pdf')")
        .run(id, chat, chat, `2026-12-${day} 10:00:00+00:00`);
    }
    msgDb.close();
    waDb.close();
    for (const chat_jid of [phone, lid, 'Contacto Ejemplo', '51900000001']) {
      expect(findMediaMessages({ chat_jid, limit: 5 }, dir).map(item => [item.id, item.chat_jid])).toEqual([['DOCLID000002', lid], ['DOCPHONE0001', phone]]);
    }
    expect(resolveMessageId('#LID000002', phone, dir)).toBe('DOCLID000002');
    expect(chatOfMessage('DOCLID000002', phone, dir)).toBe(lid);
    expect(chatOfMessage('DOCOTHER0003', phone, dir)).toBe(phone);
  });
});

describe('saveDownloadedMedia', () => {
  test('copies downloaded media to downloads/descargas alias, custom dir, or explicit file path', () => {
    const workDir = mkdtempSync(join(tmpdir(), 'wa-save-test-'));
    tempDirs.push(workDir);
    const fakeHome = join(workDir, 'home');
    const sourceFile = join(workDir, 'store_cert.pdf');
    writeFileSync(sourceFile, '%PDF-1.4 test content');

    const dl1 = saveDownloadedMedia(sourceFile, 'certificate.pdf', 'downloads', fakeHome);
    expect(dl1).toBe(join(fakeHome, 'Downloads', 'certificate.pdf'));
    expect(readFileSync(dl1, 'utf8')).toBe('%PDF-1.4 test content');

    const dl2 = saveDownloadedMedia(sourceFile, 'C:\\Users\\foo\\bar\\report:1?.pdf', 'descargas', fakeHome);
    expect(dl2).toBe(join(fakeHome, 'Downloads', 'report_1_.pdf'));
    expect(existsSync(dl2)).toBe(true);

    const customFile = join(workDir, 'custom', 'renamed.pdf');
    const dl3 = saveDownloadedMedia(sourceFile, 'certificate.pdf', customFile, fakeHome);
    expect(dl3).toBe(customFile);
    expect(readFileSync(dl3, 'utf8')).toBe('%PDF-1.4 test content');

    // Batch deduplication: two album photos with the same filename must not overwrite each other
    const used = new Set<string>();
    const photo1 = join(workDir, 'p1.jpg');
    const photo2 = join(workDir, 'p2.jpg');
    writeFileSync(photo1, 'IMG1');
    writeFileSync(photo2, 'IMG2');
    const out1 = saveDownloadedMedia(photo1, 'image_20261202_103000.jpg', 'downloads', fakeHome, used);
    const out2 = saveDownloadedMedia(photo2, 'image_20261202_103000.jpg', 'downloads', fakeHome, used);
    expect(out1).toBe(join(fakeHome, 'Downloads', 'image_20261202_103000.jpg'));
    expect(out2).toBe(join(fakeHome, 'Downloads', 'image_20261202_103000_2.jpg'));
    expect(readFileSync(out1, 'utf8')).toBe('IMG1');
    expect(readFileSync(out2, 'utf8')).toBe('IMG2');
  });
});

describe('findMediaMessages (batch + multi-type + date filters)', () => {
  test('supports comma-separated media_type like "image,pdf", "media", limit, and date ranges', () => {
    const { dir, msgDb, waDb } = makeTempStore();
    try {
      const groupJid = '120363430596318285@g.us';
      msgDb.query('INSERT INTO chats VALUES (?, ?, ?)').run(groupJid, 'TCEOS', '2026-12-02 10:35:00-05:00');
      const insertMsg = msgDb.query(
        'INSERT INTO messages (id, chat_jid, sender, content, timestamp, is_from_me, media_type, filename) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      );
      insertMsg.run('OLD_IMG', groupJid, '51955141614@s.whatsapp.net', '', '2026-11-20 09:00:00-05:00', 0, 'image', 'old.jpg');
      insertMsg.run('PDF_1', groupJid, '51955141614@s.whatsapp.net', '', '2026-12-02 10:20:00-05:00', 0, 'document', 'contrato.pdf');
      insertMsg.run('XLS_1', groupJid, '51955141614@s.whatsapp.net', '', '2026-12-02 10:22:00-05:00', 0, 'document', 'planilla.xlsx');
      insertMsg.run('IMG_1', groupJid, '51955141614@s.whatsapp.net', '', '2026-12-02 10:30:00-05:00', 0, 'image', 'image_20261202_103000.jpg');
      insertMsg.run('IMG_2', groupJid, '51955141614@s.whatsapp.net', '', '2026-12-02 10:30:00-05:00', 0, 'image', 'image_20261202_103000.jpg');
      insertMsg.run('TXT_1', groupJid, '51955141614@s.whatsapp.net', 'Hola', '2026-12-02 10:35:00-05:00', 0, '', '');
    } finally {
      msgDb.close();
      waDb.close();
    }

    // "image,pdf" grabs both recent photos and the PDF, skipping xlsx and text
    const photosAndPdf = findMediaMessages({ chat_jid: 'TCEOS', media_type: 'image,pdf', after: '2026-12-01', limit: 10 }, dir);
    expect(photosAndPdf.map(m => m.id)).toEqual(['IMG_2', 'IMG_1', 'PDF_1']);

    // "media" grabs all attachments regardless of type
    const allRecent = findMediaMessages({ chat_jid: 'TCEOS', media_type: 'media', after: '2026-12-01', limit: 10 }, dir);
    expect(allRecent.map(m => m.id)).toEqual(['IMG_2', 'IMG_1', 'XLS_1', 'PDF_1']);

    // buildMediaSqlFilter handles comma-separated media_type cleanly
    expect(buildMediaSqlFilter('media').clauses).toEqual(["coalesce(m.media_type, '') != ''"]);
    expect(buildMediaSqlFilter('image,pdf').values).toEqual(['image', '.pdf']);
  });
});

describe('resolveTargetRefAsync', () => {
  test('prefers exact remote group "TCEOS" over partial local contact "Tceos Labs" when cache is cold', async () => {
    const { dir, msgDb, waDb } = makeTempStore();
    try {
      waDb.query('INSERT INTO whatsmeow_contacts VALUES (?, ?, ?, ?, ?, ?)').run(
        'me@s.whatsapp.net', '51955141614@s.whatsapp.net', 'Tceos', 'Tceos Labs', '', '',
      );
    } finally {
      msgDb.close();
      waDb.close();
    }

    const resolved = await resolveTargetRefAsync('TCEOS', 'any', {
      storeDir: dir,
      fetchJoinedGroups: async () => [
        { jid: '120363430596318285@g.us', name: 'TCEOS' },
      ],
    });

    expect(resolved).toBe('120363430596318285@g.us');
  });
});

describe('sticker media filter', () => {
  test('matches sticker aliases in normalizeMediaFilters and findMediaMessages', () => {
    expect(normalizeMediaFilters('stickers')).toEqual({ mediaType: 'sticker', filenameFilters: [] });
    expect(normalizeMediaFilters('pegatina')).toEqual({ mediaType: 'sticker', filenameFilters: [] });

    const { dir, msgDb, waDb } = makeTempStore();
    try {
      msgDb.query('INSERT INTO chats VALUES (?, ?, ?)').run('120363430596318285@g.us', 'TCEOS', '2026-12-02 11:00:00-05:00');
      msgDb.query('INSERT INTO messages (id, chat_jid, sender, content, timestamp, is_from_me, media_type, filename, url) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        'STK001AAAABBBB', '120363430596318285@g.us', '51955141614@s.whatsapp.net', '[audio sticker 3s]',
        '2026-12-02 11:05:00-05:00', 0, 'sticker', 'sticker_20261202_110500.webp', 'https://example.com/stk',
      );
      msgDb.query('INSERT INTO messages (id, chat_jid, sender, content, timestamp, is_from_me, media_type, filename, url) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
        'IMG001AAAABBBB', '120363430596318285@g.us', '51955141614@s.whatsapp.net', '',
        '2026-12-02 11:06:00-05:00', 0, 'image', 'photo.jpg', 'https://example.com/img',
      );
    } finally {
      msgDb.close();
      waDb.close();
    }

    const stickers = findMediaMessages({ chat_jid: 'TCEOS', media_type: 'sticker', limit: 5 }, dir);
    expect(stickers.map(m => m.id)).toEqual(['STK001AAAABBBB']);
  });
});

describe('rewriteMentionTags', () => {
  test('rewrites @Name tags to @digits for native WhatsApp mentions while preserving plain text', () => {
    const out = rewriteMentionTags('Hola @Tceos, revisa el PDF con @Ana!', [
      { raw: 'Tceos', jid: '51955141614@s.whatsapp.net' },
      { raw: 'Ana', jid: '51911111111@s.whatsapp.net' },
    ]);
    expect(out).toBe('Hola @51955141614, revisa el PDF con @51911111111!');
    // Ghost mentions (no @Name in text) stay untouched
    expect(rewriteMentionTags('Reunión en 5 min', [{ raw: 'Tceos', jid: '51955141614@s.whatsapp.net' }])).toBe('Reunión en 5 min');
  });
});

describe('loadMessageEnrichments', () => {
  test('aggregates reactions into compact pills and resolves quoted parent text', () => {
    const { dir, msgDb, waDb } = makeTempStore();
    try {
      waDb.query('INSERT INTO whatsmeow_contacts VALUES (?, ?, ?, ?, ?, ?)').run(
        'me@s.whatsapp.net', '51955141614@s.whatsapp.net', 'Tceos', 'Tceos Labs', '', '',
      );
      msgDb.exec(`
        CREATE TABLE reactions (message_id TEXT, chat_jid TEXT, sender TEXT, emoji TEXT, timestamp TIMESTAMP, PRIMARY KEY (message_id, chat_jid, sender));
        CREATE TABLE message_quotes (message_id TEXT, chat_jid TEXT, quoted_id TEXT, quoted_sender TEXT, quoted_text TEXT, PRIMARY KEY (message_id, chat_jid));
      `);
      msgDb.query('INSERT INTO chats VALUES (?, ?, ?)').run('120363430596318285@g.us', 'TCEOS', '2026-12-02 12:00:00-05:00');
      msgDb.query('INSERT INTO messages (id, chat_jid, sender, content, timestamp, is_from_me) VALUES (?, ?, ?, ?, ?, ?)').run(
        'MSGPARENT001', '120363430596318285@g.us', '51955141614@s.whatsapp.net', 'Reunión hoy 5pm', '2026-12-02 12:00:00-05:00', 0,
      );
      msgDb.query('INSERT INTO messages (id, chat_jid, sender, content, timestamp, is_from_me) VALUES (?, ?, ?, ?, ?, ?)').run(
        'MSGREPLY0002', '120363430596318285@g.us', 'me@s.whatsapp.net', 'Confirmo!', '2026-12-02 12:01:00-05:00', 1,
      );
      msgDb.query('INSERT INTO reactions VALUES (?, ?, ?, ?, ?)').run('MSGPARENT001', '120363430596318285@g.us', '51955141614@s.whatsapp.net', '👍', '2026-12-02 12:00:10-05:00');
      msgDb.query('INSERT INTO reactions VALUES (?, ?, ?, ?, ?)').run('MSGPARENT001', '120363430596318285@g.us', '51911111111@s.whatsapp.net', '👍', '2026-12-02 12:00:20-05:00');
      msgDb.query('INSERT INTO reactions VALUES (?, ?, ?, ?, ?)').run('MSGPARENT001', '120363430596318285@g.us', '51922222222@s.whatsapp.net', '❤️', '2026-12-02 12:00:30-05:00');
      msgDb.query('INSERT INTO message_quotes VALUES (?, ?, ?, ?, ?)').run('MSGREPLY0002', '120363430596318285@g.us', 'MSGPARENT001', '51955141614@s.whatsapp.net', '');

      const contacts = readContacts(dir);
      const enriched = loadMessageEnrichments(msgDb, [
        { id: 'MSGPARENT001', chat_jid: '120363430596318285@g.us' },
        { id: 'MSGREPLY0002', chat_jid: '120363430596318285@g.us' },
      ], contacts);

      const react = enriched.reactions.get('120363430596318285@g.us\0MSGPARENT001');
      expect(react?.pills).toEqual(['👍×2', '❤️']);
      const quote = enriched.quotes.get('120363430596318285@g.us\0MSGREPLY0002');
      expect(quote).toEqual({ id: '#ARENT001', from: 'Tceos Labs', text: 'Reunión hoy 5pm' });
    } finally {
      msgDb.close();
      waDb.close();
    }
  });
});
