// Reads one attachment for a remote client and prints its content as JSON: text, and images ready to show.
// It runs as its own process (see media-content.ts): attachments come from strangers, so a file that hangs
// or breaks a parser only takes this process down.
import { spawnSync } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { PART_CHARS, type MediaContent, type MediaImage } from './media-content';

const MAX_SIDE = 1568; // what Claude uses of an image; more only costs time
const MAX_FILE = 40 * 1024 * 1024; // videos are not loaded whole
const MAX_XML = 30 * 1024 * 1024;
const MAX_PDF_PAGES_PER_CALL = 100;
const SCANNED_PAGE_CHARS = 100;

const DOES_NOT_FIT: MediaContent = { note: 'No entra en esta respuesta: pídelo solo, con su message_id.' };

type Options = { page: number; chars: number; images: number; bytes: number };

const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

export function sniff(data: Uint8Array): string {
  const head = Buffer.from(data.subarray(0, 16)).toString('latin1');
  if (head.startsWith('\x89PNG')) return 'image/png';
  if (head.startsWith('\xff\xd8\xff')) return 'image/jpeg';
  if (head.startsWith('GIF8')) return 'image/gif';
  if (head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP') return 'image/webp';
  if (head.startsWith('BM')) return 'image/bmp';
  if (head.startsWith('II*\0') || head.startsWith('MM\0*')) return 'image/tiff';
  if (/^ftyp(avif|avis|heic|heix|mif1)/.test(head.slice(4))) return 'image/avif';
  if (/^ftypM4[AB] /.test(head.slice(4))) return 'audio/mp4';
  if (head.slice(4, 8) === 'ftyp') return 'video/mov';
  if (head.startsWith('\x1aE\xdf\xa3')) return 'video/matroska';
  if (head.startsWith('RIFF') && head.slice(8, 12) === 'AVI ') return 'video/avi';
  if (head.startsWith('\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1')) return 'application/ole';
  if (head.startsWith('{\\rtf')) return 'application/rtf';
  if (Buffer.from(data.subarray(0, 1024)).includes('%PDF-')) return 'application/pdf';
  if (head.startsWith('PK\x03\x04')) return 'application/zip';
  return '';
}

const scaleTo = (side: number) => `scale=w='min(${side},iw)':h='min(${side},ih)':force_original_aspect_ratio=decrease`;

/** Scales an image down and compresses it. Without ffmpeg, the original when a client can show it. */
function shrink(data: Uint8Array, dir: string): MediaImage | undefined {
  const type = sniff(data);
  const [input, output] = [join(dir, 'in'), join(dir, 'out.webp')];
  writeFileSync(input, data);
  const run = spawnSync('ffmpeg', [
    '-v', 'error', '-nostdin', '-y', '-timelimit', '15', '-protocol_whitelist', 'file', '-max_pixels', '60000000', '-i', input, '-frames:v', '1',
    '-vf', scaleTo(MAX_SIDE),
    '-c:v', 'libwebp', '-quality', '85', output,
  ], { timeout: 15_000, killSignal: 'SIGKILL', stdio: 'ignore', windowsHide: true });
  try {
    if (run.status === 0) return { mimeType: 'image/webp', data: readFileSync(output).toString('base64') };
  } catch { /* use the original */ } finally {
    rmSync(output, { force: true });
  }
  return IMAGE_TYPES.includes(type) ? { mimeType: type, data: Buffer.from(data).toString('base64') } : undefined;
}

/** A few pictures spread over the video. The format is fixed: a file cannot pass as a playlist. */
function readVideo(path: string, format: string, options: Options, dir: string): MediaContent {
  if (!options.images) return DOES_NOT_FIT;
  const input = ['-nostdin', '-y', '-timelimit', '15', '-protocol_whitelist', 'file', '-max_pixels', '60000000'];
  const run = (args: string[]) => spawnSync('ffmpeg', [...input, ...args], { timeout: 10_000, killSignal: 'SIGKILL', encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  const [, hours, minutes, rest] = run(['-f', format, '-i', path]).stderr?.match(/Duration: (\d+):(\d+):([\d.]+)/) ?? [];
  const seconds = hours ? Number(hours) * 3600 + Number(minutes) * 60 + Number(rest) : 0;
  const count = Math.min(options.images, Math.max(1, Math.ceil(seconds / 3)));
  const images: MediaImage[] = [];
  const times: string[] = [];
  let bytes = 0;
  for (let i = 0; i < count; i++) {
    const time = seconds * (i + 0.5) / count;
    const output = join(dir, `${i}.webp`);
    run(['-v', 'error', '-ss', time.toFixed(2), '-f', format, '-i', path, '-frames:v', '1', '-vf', scaleTo(1024), '-c:v', 'libwebp', '-quality', '75', output]);
    try {
      const data = readFileSync(output).toString('base64');
      if (bytes + data.length > options.bytes) break;
      bytes += data.length;
      images.push({ mimeType: 'image/webp', data });
      times.push(`${Math.floor(time / 60)}:${String(Math.floor(time % 60)).padStart(2, '0')}`);
    } catch { /* no picture at that moment */ }
  }
  if (!images.length) return { note: 'No se pudieron sacar imágenes del video.' };
  return { text: `Video de ${Math.round(seconds)} s. Imágenes en: ${times.join(', ')}.`, images, note: 'El sonido del video no se transcribe.' };
}

function png(width: number, height: number, rgba: Uint8Array): Uint8Array {
  const rows = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) rows.set(rgba.subarray(y * width * 4, (y + 1) * width * 4), y * (width * 4 + 1) + 1);
  const chunk = (name: string, body: Uint8Array) => {
    const out = Buffer.alloc(body.length + 12);
    out.writeUInt32BE(body.length, 0);
    out.write(name, 4, 'latin1');
    out.set(body, 8);
    out.writeUInt32BE(crc32(out.subarray(4, body.length + 8)), body.length + 8);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), chunk('IHDR', header), chunk('IDAT', deflateSync(rows, { level: 1 })), chunk('IEND', new Uint8Array())]);
}

const NAMED: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
const unescapeXml = (text: string) => text.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|(lt|gt|amp|quot|apos));/gi, (all, hex, dec, name) => {
  if (name) return NAMED[name.toLowerCase()];
  const code = hex ? parseInt(hex, 16) : Number(dec);
  return code <= 0x10ffff ? String.fromCodePoint(code) : all;
});
const plain = (xml: string) => unescapeXml(xml.replace(/<[^>]*>/g, ''));
const attribute = (tag: string, name: string) => unescapeXml(tag.match(new RegExp(`\\s${name}="([^"]*)"`))?.[1] ?? '');
const tidy = (text: string) => text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();

const wordText = (xml: string) => tidy(plain(xml
  .replace(/<w:(?:instrText|delText)\b[^>]*>[^<]*<\/w:(?:instrText|delText)>/g, '')
  .replace(/\s*\n\s*/g, ' ')
  .replace(/<w:tab\/>/g, '\t').replace(/<w:(?:br|cr)\b[^>]*\/>/g, '\n')
  .replace(/<\/w:p>\s*<\/w:tc>/g, ' | ').replace(/<\/w:(?:p|tr)>/g, '\n')));

const slideText = (xml: string) => tidy(plain(xml.replace(/\s*\n\s*/g, ' ')
  .replace(/<\/a:p>\s*<\/a:txBody>\s*<a:tcPr/g, ' | <a:tcPr').replace(/<a:br\b[^>]*\/?>/g, '\n').replace(/<\/a:(?:p|tr)>/g, '\n')));

/** Cells that hold a date are stored as a number of days: the style says which ones are dates. */
function dateStyles(styles: string): boolean[] {
  const custom = new Map([...styles.matchAll(/<numFmt\b[^>]*>/g)].map(([tag]) => [attribute(tag, 'numFmtId'), attribute(tag, 'formatCode')]));
  const formats = styles.match(/<cellXfs\b[\s\S]*?<\/cellXfs>/)?.[0] ?? '';
  return [...formats.matchAll(/<xf\b[^>]*>/g)].map(([tag]) => {
    const id = attribute(tag, 'numFmtId');
    const code = custom.get(id);
    if (code !== undefined) return /[ymdhs]/i.test(code.replace(/"[^"]*"|\[[^\]]*\]|\\./g, ''));
    return (Number(id) >= 14 && Number(id) <= 22) || (Number(id) >= 45 && Number(id) <= 47);
  });
}

function excelDate(value: number, from1904: boolean): string {
  const iso = new Date(Math.round((value - (from1904 ? 24107 : 25569)) * 86_400) * 1000).toISOString();
  if (value < 1) return iso.slice(11, 19);
  return value % 1 ? iso.slice(0, 19).replace('T', ' ') : iso.slice(0, 10);
}

function sheetText(files: Record<string, string>): string {
  const shared = [...(files['xl/sharedStrings.xml'] ?? '').matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)]
    .map(([, xml]) => plain(xml.replace(/<rPh\b[\s\S]*?<\/rPh>/g, '')));
  const dates = dateStyles(files['xl/styles.xml'] ?? '');
  const workbook = files['xl/workbook.xml'] ?? '';
  const from1904 = /date1904="(?:1|true)"/.test(workbook);
  const targets = new Map([...(files['xl/_rels/workbook.xml.rels'] ?? '').matchAll(/<Relationship\b[^>]*>/g)]
    .map(([tag]) => [attribute(tag, 'Id'), attribute(tag, 'Target')]));
  return [...workbook.matchAll(/<sheet\b[^>]*>/g)].map(([tag]) => {
    const target = targets.get(attribute(tag, 'r:id')) ?? '';
    const xml = files[target.startsWith('/') ? target.slice(1) : `xl/${target}`] ?? '';
    const rows = [...xml.matchAll(/<row\b[^>]*?(?:\/>|>([\s\S]*?)<\/row>)/g)].map(([, row = '']) => {
      const cells: string[] = [];
      for (const [, attributes, body = ''] of row.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const letters = attribute(attributes, 'r').match(/^[A-Z]{1,3}/)?.[0] ?? '';
        const column = letters ? [...letters].reduce((n, letter) => n * 26 + letter.charCodeAt(0) - 64, 0) - 1 : cells.length;
        const type = attribute(attributes, 't');
        const raw = plain(body.match(/<v\b[^>]*>([\s\S]*?)<\/v>/)?.[1] ?? '');
        let value = raw;
        if (type === 's') value = shared[Number(raw)] ?? '';
        else if (type === 'inlineStr') value = plain(body);
        else if (type === 'b') value = raw === '1' ? 'TRUE' : 'FALSE';
        else if (!type || type === 'n') {
          const number = Number(raw);
          if (raw && dates[Number(attribute(attributes, 's') || 0)] && number >= 0 && number < 2_958_466) value = excelDate(number, from1904);
        }
        while (cells.length < Math.min(column, 16_384)) cells.push('');
        cells[column] = value.replace(/\s*\n\s*/g, ' ');
      }
      return cells.join('\t').trimEnd();
    });
    return `## ${attribute(tag, 'name')}\n${rows.filter(Boolean).join('\n')}`;
  }).join('\n\n');
}

async function officeFile(data: Uint8Array): Promise<{ text: string; pictures: Uint8Array[] } | undefined> {
  const { unzipSync } = await import('fflate');
  let budget = MAX_XML;
  const entries = unzipSync(data, { filter: ({ name, originalSize }) => {
    const wanted = /^(word\/(document|footnotes|endnotes)\.xml|xl\/(workbook|sharedStrings|styles)\.xml|xl\/_rels\/workbook\.xml\.rels|xl\/worksheets\/[^/]+\.xml|ppt\/(slides|notesSlides)\/[^/]+\.xml|content\.xml|(word|ppt|xl)\/media\/[^/]+\.(png|jpe?g|webp))$/i.test(name);
    if (!wanted) return false;
    budget -= originalSize;
    if (budget < 0 && /\.(xml|rels)$/.test(name)) throw new Error('El documento es demasiado grande para leerlo aquí.');
    return budget >= 0;
  } });
  const files = Object.fromEntries(Object.entries(entries).filter(([name]) => /\.(xml|rels)$/.test(name)).map(([name, bytes]) => [name, new TextDecoder().decode(bytes)]));
  const pictures = Object.keys(entries).filter(name => name.includes('/media/'))
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).map(name => entries[name]);
  if (files['word/document.xml']) {
    return { text: [files['word/document.xml'], files['word/footnotes.xml'], files['word/endnotes.xml']].filter(Boolean).map(wordText).filter(Boolean).join('\n\n'), pictures };
  }
  if (files['xl/workbook.xml']) return { text: sheetText(files), pictures };
  const slides = Object.keys(files).filter(name => /^ppt\/slides\//.test(name)).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  if (slides.length) return { text: slides.map((name, i) => `## Diapositiva ${i + 1}\n${slideText(files[name])}`).join('\n\n'), pictures };
  if (files['content.xml']) { // LibreOffice
    return { text: tidy(plain(files['content.xml'].replace(/<text:tab\/>/g, '\t').replace(/<\/text:p>\s*<\/table:table-cell>/g, ' | ').replace(/<\/(?:text:p|text:h|table:table-row)>/g, '\n'))), pictures };
  }
  return undefined;
}

/** .xlsb: a zip like .xlsx, with binary sheets. */
const isBinaryWorkbook = (data: Uint8Array) => Buffer.from(data).includes('xl/workbook.bin');

function textFile(data: Uint8Array): string | undefined {
  if (data[0] === 0xff && data[1] === 0xfe) return new TextDecoder('utf-16le').decode(data);
  if (data.subarray(0, 65_536).some(byte => byte < 9 || (byte > 13 && byte < 32 && byte !== 27))) return undefined;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(data);
  } catch {
    return new TextDecoder('windows-1252').decode(data);
  }
}

async function readPdf(data: Uint8Array, options: Options, dir: string): Promise<MediaContent> {
  const { PDFiumLibrary } = await import('@hyzyla/pdfium');
  // In the Docker image everything is bundled and the .wasm file sits next to this program.
  const bundled = Bun.file(join(import.meta.dir, 'pdfium.wasm'));
  const wasm = await bundled.exists() ? bundled : Bun.file(Bun.resolveSync('@hyzyla/pdfium/pdfium.wasm', import.meta.dir));
  const library = await PDFiumLibrary.init({ wasmBinary: await wasm.arrayBuffer() });
  let document;
  try {
    document = await library.loadDocument(data);
  } catch (error) {
    if (/password/i.test(String(error))) return { note: 'El PDF está protegido con contraseña.' };
    throw error;
  }
  const total = document.getPageCount();
  if (options.page > total) return { note: `El PDF tiene ${total} páginas.` };
  const parts: string[] = [];
  const images: MediaImage[] = [];
  let [chars, bytes, last] = [0, 0, options.page - 1];
  for (let number = options.page; number <= Math.min(total, options.page + MAX_PDF_PAGES_PER_CALL - 1); number++) {
    const page = document.getPage(number - 1);
    let text = tidy(page.getText().replaceAll('\r', ''));
    if (parts.length && chars + text.length > options.chars) break;
    if (text.length > options.chars && options.chars < PART_CHARS) return DOES_NOT_FIT;
    if (text.length > options.chars) text = `${text.slice(0, options.chars)}…`;
    // A scan or a photo: what matters is in the picture.
    if (text.length < SCANNED_PAGE_CHARS && page.getObjectCount() > 0) {
      if (images.length >= options.images) break;
      const { originalWidth, originalHeight } = page.getOriginalSize();
      const scale = Math.min(3, MAX_SIDE / Math.max(originalWidth, originalHeight, 1));
      const bitmap = await page.render({ scale, render: 'bitmap', renderFormFields: true });
      const image = shrink(png(bitmap.width, bitmap.height, bitmap.data), dir);
      if (image && bytes + image.data.length > options.bytes) {
        if (parts.length) break;
      } else if (image) {
        images.push(image);
        bytes += image.data.length;
        text = `[La página ${number} va como imagen ${images.length}.]${text ? `\n${text}` : ''}`;
      }
    }
    page.close();
    parts.push(`--- Página ${number} ---\n${text}`);
    chars += text.length;
    last = number;
  }
  if (!parts.length) return DOES_NOT_FIT;
  return { text: parts.join('\n\n'), images, pages: `${options.page}-${last} de ${total}`, next_page: last < total ? last + 1 : undefined };
}

async function readFile(path: string, options: Options, dir: string): Promise<MediaContent> {
  const head = new Uint8Array(1024);
  const file = openSync(path, 'r');
  readSync(file, head, 0, head.length, 0);
  closeSync(file);
  const type = sniff(head);
  if (type.startsWith('video/')) return readVideo(path, type.slice(6), options, dir);
  if (type.startsWith('audio/')) return { note: 'Es un audio: este servidor no lo transcribe.' };
  if (statSync(path).size > MAX_FILE) return { note: 'Es demasiado grande para leerlo aquí; descárgalo del enlace.' };
  const data = new Uint8Array(readFileSync(path));
  if (type.startsWith('image/')) {
    if (!options.images) return DOES_NOT_FIT;
    const image = shrink(data, dir);
    if (!image) return { note: 'Formato de imagen que no se puede mostrar.' };
    return image.data.length > options.bytes ? DOES_NOT_FIT : { images: [image] };
  }
  if (type === 'application/pdf') return readPdf(data, options, dir);
  const office = type === 'application/zip' ? await officeFile(data) : undefined;
  let text = office?.text;
  if (text === undefined) {
    if (!type) text = textFile(data);
    else if (type !== 'application/rtf' && type !== 'application/ole' && type !== 'application/zip') text = undefined;
    else {
      const { oldOffice, rtf, sheets } = await import('./legacy-office');
      const decoded = type === 'application/rtf' ? rtf(data) : type === 'application/ole' ? oldOffice(data) : isBinaryWorkbook(data) ? sheets(data) : undefined;
      text = decoded === undefined ? undefined : tidy(decoded);
    }
  }
  if (text === undefined) return { note: 'No se puede leer el contenido de este tipo de archivo.' };
  const total = Math.max(1, Math.ceil(text.length / PART_CHARS));
  if (options.page > total) return { note: `El documento tiene ${total} partes.` };
  const part = text.slice((options.page - 1) * PART_CHARS, options.page * PART_CHARS);
  if (part.length > options.chars) return DOES_NOT_FIT;
  const images: MediaImage[] = [];
  const pictures = office?.pictures ?? [];
  if (options.page === 1 && text.length < SCANNED_PAGE_CHARS * 3) {
    let bytes = 0;
    for (const picture of pictures.slice(0, options.images)) {
      const image = shrink(picture, dir);
      if (!image || bytes + image.data.length > options.bytes) continue;
      images.push(image);
      bytes += image.data.length;
    }
  }
  return {
    text: part || '(Sin texto.)',
    images,
    ...(total > 1 ? { pages: `parte ${options.page} de ${total}` } : {}),
    ...(options.page < total ? { next_page: options.page + 1 } : {}),
    ...(pictures.length > images.length ? { note: `El documento trae ${pictures.length - images.length} imágenes que no se incluyen aquí.` } : {}),
  };
}

if (import.meta.main) {
  const [path, ...numbers] = process.argv.slice(2);
  const [page, chars, images, bytes] = numbers.map(Number);
  const dir = mkdtempSync(join(tmpdir(), 'wa-read-'));
  let result: MediaContent;
  try {
    result = await readFile(path, { page, chars, images, bytes }, dir);
  } catch (error) {
    console.error(error);
    result = { note: 'No se pudo leer el contenido: el archivo está dañado o tiene un formato no compatible.' };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  await Bun.write(Bun.stdout, JSON.stringify(result));
}
