// Text of the office formats from before 2007 (.doc, .xls, .ppt) and of .rtf. Only used by read-media.ts.
import { CFB, read, utils } from '@e965/xlsx';

const latin = new TextDecoder('windows-1252');
const utf16 = new TextDecoder('utf-16le');

export function sheets(data: Uint8Array): string {
  const book = read(data, { type: 'array', cellDates: true, cellHTML: false, cellFormula: false, UTC: true });
  return book.SheetNames.map(name => {
    const sheet = book.Sheets[name];
    for (const cell of Object.values(sheet)) { // one format for dates: 8/10/07 can be two different days
      if (cell?.t === 'd' && cell.v instanceof Date && !Number.isNaN(+cell.v)) cell.w = cell.v.toISOString().slice(0, 16).replace('T', ' ').replace(' 00:00', '');
    }
    return `## ${name}\n${utils.sheet_to_csv(sheet, { FS: '\t', blankrows: false, strip: true }).trim()}`;
  }).join('\n\n');
}

/** Field codes go between 0x13 and 0x14; what the reader sees, between 0x14 and 0x15. */
function visibleText(raw: string): string {
  const codes: boolean[] = [];
  let out = '';
  for (const char of raw) {
    if (char === '\x13') codes.push(true);
    else if (char === '\x14') { codes.pop(); codes.push(false); }
    else if (char === '\x15') codes.pop();
    else if (!codes.includes(true)) out += char;
  }
  return out.replace(/\x07\x07/g, '\n').replace(/\x07/g, ' | ').replace(/[\r\x0b\x0c]/g, '\n').replace(/[\x00-\x08\x0e-\x1f]/g, '');
}

function word(main: Uint8Array, table: (name: string) => Uint8Array | undefined): string {
  const fib = new DataView(main.buffer, main.byteOffset, main.byteLength);
  const flags = fib.getUint16(0x0a, true);
  if (flags & 0x0100) throw new Error('encrypted');
  const stream = table(flags & 0x0200 ? '1Table' : '0Table');
  if (!stream) throw new Error('no table stream');
  const view = new DataView(stream.buffer, stream.byteOffset, stream.byteLength);
  let at = fib.getUint32(0x01a2, true);
  while (stream[at] === 1) at += 3 + view.getUint16(at + 1, true);
  if (stream[at] !== 2) throw new Error('no piece table');
  const pieces = (view.getUint32(at + 1, true) - 4) / 12;
  at += 5;
  let left = fib.getUint32(0x4c, true); // characters of the document itself, without headers
  let text = '';
  for (let i = 0; i < pieces && left > 0; i++) {
    const length = Math.min(left, view.getUint32(at + (i + 1) * 4, true) - view.getUint32(at + i * 4, true));
    const position = view.getUint32(at + (pieces + 1) * 4 + i * 8 + 2, true);
    const start = position & 0x3fffffff;
    text += position & 0x40000000
      ? latin.decode(main.subarray(start / 2, start / 2 + length))
      : utf16.decode(main.subarray(start, start + length * 2));
    left -= length;
  }
  return visibleText(text);
}

function slides(data: Uint8Array): string {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const found: string[] = [];
  const walk = (from: number, to: number, depth: number) => {
    for (let at = from; at + 8 <= to;) {
      const [version, type, size] = [view.getUint16(at, true) & 0xf, view.getUint16(at + 2, true), view.getUint32(at + 4, true)];
      const [start, end] = [at + 8, Math.min(to, at + 8 + size)];
      if (type === 4000) found.push(utf16.decode(data.subarray(start, end)));
      else if (type === 4008) found.push(latin.decode(data.subarray(start, end)));
      else if (version === 0xf && type !== 1016 && depth < 30) walk(start, end, depth + 1); // 1016: the template
      at = end;
    }
  };
  walk(0, data.length, 0);
  return found.map(visibleText).filter(text => text !== '*' && !text.startsWith('Click to edit Master')).join('\n\n');
}

export function oldOffice(data: Uint8Array): string | undefined {
  const container = CFB.read(data, { type: 'array' });
  const stream = (name: string) => {
    const content = CFB.find(container, `/${name}`)?.content;
    return content && Uint8Array.from(content as ArrayLike<number>);
  };
  const document = stream('WordDocument');
  if (document) return word(document, stream);
  if (stream('Workbook') || stream('Book')) return sheets(data);
  const presentation = stream('PowerPoint Document');
  return presentation && slides(presentation);
}

const RTF_HIDDEN = new Set(['fonttbl', 'colortbl', 'stylesheet', 'info', 'pict', 'object', 'header', 'footer', 'themedata', 'datastore', 'fldinst', 'listtable', 'listoverridetable']);
const RTF_CHARS: Record<string, string> = { par: '\n', line: '\n', sect: '\n', page: '\n', row: '\n', cell: ' | ', tab: '\t', emdash: '—', endash: '–', bullet: '•', lquote: '‘', rquote: '’', ldblquote: '“', rdblquote: '”' };

export function rtf(data: Uint8Array): string {
  const source = latin.decode(data);
  const stack: Array<{ hidden: boolean; fallback: number }> = [];
  let state = { hidden: false, fallback: 1 };
  let skip = 0; // characters that replace the last \u for old readers
  let out = '';
  const add = (text: string) => {
    if (skip) skip--;
    else if (!state.hidden) out += text;
  };
  for (const [token, hex, name, number] of source.matchAll(/\\'([0-9a-f]{2})|\\([a-z]+)(-?\d+)? ?|\\[^a-z]|[{}]|[^\\{}\r\n]/gi)) {
    if (token === '{') { stack.push(state); state = { ...state }; skip = 0; }
    else if (token === '}') { state = stack.pop() ?? state; skip = 0; }
    else if (hex) add(latin.decode(Uint8Array.of(parseInt(hex, 16))));
    else if (name === 'u') { skip = 0; add(String.fromCharCode(Number(number) & 0xffff)); skip = state.fallback; }
    else if (name === 'uc') state.fallback = Math.max(0, Number(number) || 0);
    else if (name && RTF_HIDDEN.has(name)) state.hidden = true;
    else if (name) { if (Object.hasOwn(RTF_CHARS, name)) add(RTF_CHARS[name]); }
    else if (token === '\\*') state.hidden = true;
    else if (token === '\\~') add(' ');
    else if (token.length === 1) add(token);
    else if (/^\\[\\{}]$/.test(token)) add(token[1]);
  }
  return out;
}
