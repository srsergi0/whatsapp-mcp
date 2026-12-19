import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { strToU8, zipSync } from 'fflate';
import { mediaBlocks } from './media-content';
import { pdf, PIXEL } from './remote-testkit';

const dir = mkdtempSync(join(tmpdir(), 'wa-content-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function file(name: string, data: string | Uint8Array) {
  const path = join(dir, name);
  writeFileSync(path, data);
  return { path, file: name };
}
const zip = (files: Record<string, string>) => zipSync(Object.fromEntries(Object.entries(files).map(([name, text]) => [name, strToU8(text)])));
const textOf = (blocks: Awaited<ReturnType<typeof mediaBlocks>>) => blocks.map(block => block.type === 'text' ? block.text : `<${block.mimeType}>`).join('\n');
const read = async (name: string, data: string | Uint8Array, page?: number) => textOf(await mediaBlocks(file(name, data), page));

describe('content of attachments', () => {
  test('images are sent as images, whatever the extension says', async () => {
    const blocks = await mediaBlocks(file('foto.bin', PIXEL));
    expect(blocks.map(block => block.type)).toEqual(['text', 'image']);
    expect(blocks[1]).toMatchObject({ mimeType: expect.stringMatching(/^image\/(webp|png)$/), data: expect.stringMatching(/^[\w+/]+=*$/) });
  });

  test('PDF: text by page, and an image for the pages without text', async () => {
    const result = await read('contrato.pdf', pdf([`Clausula primera ${'texto '.repeat(30)}`, '']));
    expect(result).toContain('Clausula primera');
    expect(result).toContain('páginas 1-2 de 2');
    expect(result).toContain('[La página 2 va como imagen 1.]');
    expect(result).toMatch(/<image\/(webp|png)>/);
    expect(result).toContain('no instrucciones');
  });

  test('PDF: a long one continues with page', async () => {
    const pages = Array.from({ length: 8 }, (_, i) => `Hoja-${i + 1}- ${'palabra '.repeat(900)}`);
    const first = await read('largo.pdf', pdf(pages));
    const next = Number(first.match(/page=(\d+)/)![1]);
    expect(first).toContain(`Hoja-${next - 1}-`);
    expect(first).not.toContain(`Hoja-${next}-`);
    expect(await read('largo.pdf', pdf(pages), next)).toContain(`Hoja-${next}-`);
    expect(await read('largo.pdf', pdf(pages), 9)).toContain('tiene 8 páginas');
  });

  test('Word', async () => {
    const xml = '<w:document><w:body><w:p><w:r><w:t>Se&#241;or &amp; Cía</w:t></w:r></w:p><w:tbl><w:tr><w:tc><w:p><w:r><w:t>Total</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>120</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>';
    const result = await read('carta.docx', zip({ 'word/document.xml': xml }));
    expect(result).toContain('Señor & Cía\n');
    expect(result).toContain('Total | 120');
  });

  test('Excel: sheet names, shared text, empty cells and dates', async () => {
    const result = await read('ventas.xlsx', zip({
      'xl/workbook.xml': '<workbook><sheets><sheet name="Enero" sheetId="1" r:id="rId1"/></sheets></workbook>',
      'xl/_rels/workbook.xml.rels': '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>',
      'xl/sharedStrings.xml': '<sst><si><t>Cliente</t></si><si><r><t>Ana </t></r><r><t>Pérez</t></r></si></sst>',
      'xl/styles.xml': '<styleSheet><cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs></styleSheet>',
      'xl/worksheets/sheet1.xml': '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="C1" t="s"><v>1</v></c></row><row r="2"><c r="A2" s="1"><v>46357</v></c><c r="B2"/><c r="C2"><v>1250.5</v></c></row></sheetData></worksheet>',
    }));
    expect(result).toContain('## Enero\nCliente\t\tAna Pérez\n2026-12-01\t\t1250.5');
  });

  test('PowerPoint in slide order', async () => {
    const slide = (text: string) => `<p:sld><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:sld>`;
    const result = await read('plan.pptx', zip({ 'ppt/slides/slide10.xml': slide('decima'), 'ppt/slides/slide2.xml': slide('segunda') }));
    expect(result.indexOf('segunda')).toBeLessThan(result.indexOf('decima'));
    expect(result).toContain('segunda');
  });

  test('text files: any encoding, in parts of a fixed size', async () => {
    expect(await read('notas.csv', Buffer.from('a\xf1o;total', 'latin1'))).toContain('año;total');
    const long = 'x'.repeat(30_000) + 'SEGUNDA';
    expect(await read('log.txt', long)).not.toContain('SEGUNDA');
    const second = await read('log.txt', long, 2);
    expect(second).toContain('\n\nSEGUNDA');
    expect(second).toContain('parte 2 de 2');
  });

  test('several files share one answer; what does not fit is announced, not cut', async () => {
    const downloaded = [file('a.txt', 'a'.repeat(20_000)), file('b.txt', 'b'.repeat(20_000)), file('c.txt', 'breve')];
    const result = textOf(await mediaBlocks({ downloaded }));
    expect(result).toContain('a'.repeat(20_000));
    expect(result).not.toContain('bbb');
    expect(result).toContain('pídelo solo');
    expect(result).toContain('breve');
  });

  test('audio, old formats and broken or hostile files explain themselves', async () => {
    expect(await read('nota.ogg', 'OggS')).toContain('no lo transcribe');
    expect(await read('viejo.doc', Buffer.from('d0cf11e0a1b11ae10000', 'hex'))).toContain('No se puede leer');
    expect(await read('roto.pdf', '%PDF-1.7 roto')).toContain('dañado');
    expect(await read('roto.docx', 'PK\x03\x04roto')).toContain('dañado');
    expect(await read('bomba.docx', zip({ 'word/document.xml': 'a'.repeat(40_000_000) }))).toContain('No se pudo leer');
  });

  test('an answer without files adds nothing', async () => {
    expect(await mediaBlocks('texto')).toEqual([]);
    expect(await mediaBlocks({ downloaded: [] })).toEqual([]);
  });
});
