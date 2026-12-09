import { strToU8, zipSync } from 'fflate';
import { expect, it } from 'vitest';
import { Drafts } from '../device/drafts';
import { addDraftFile, joinTextRows, TEXT_FILE_BYTES, textRows } from './attachments';

// One page holding `line`, built by hand with its offsets counted, as a PDF writer would.
function pdf(line: string): Uint8Array<ArrayBuffer> {
  const stream = `BT /F1 12 Tf 72 720 Td (${line}) Tj ET`;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let out = '%PDF-1.4\n';
  const offsets = objects.map((body, at) => {
    const offset = out.length;
    out += `${at + 1} 0 obj\n${body}\nendobj\n`;
    return offset;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new Uint8Array(strToU8(out));
}

const added = (drafts: Drafts) => drafts.take('k').attachments.flatMap((each) => (each.kind === 'file' ? [each.value] : []));

it("puts in a PDF's text, named as the file was, and refuses one it cannot open", async () => {
  const drafts = new Drafts();
  expect(await addDraftFile({ drafts }, 'k', new File([pdf('Hello from a PDF')], 'notes.pdf'))).toEqual({ kind: 'added', skipped: 0 });
  expect(added(drafts)).toEqual([{ name: expect.any(String), title: 'notes.pdf', text: 'Hello from a PDF' }]);
  expect(await addDraftFile({ drafts }, 'k', new File(['%PDF-1.4\nnot really'], 'broken.pdf'))).toEqual({ kind: 'unreadable' });
});

it("puts in a zip's text files, each named by its path, leaving out pictures, binaries and what tools leave behind", async () => {
  const drafts = new Drafts();
  const zip = zipSync({
    'app/main.py': strToU8('print("hi")'),
    'app/data.json': strToU8('{"a": 1}'),
    'app/logo.png': new Uint8Array([137, 80, 78, 71]),
    'app/blob': new Uint8Array([1, 0, 2]),
    '__MACOSX/app/._main.py': new Uint8Array([0, 5]),
  });
  expect(await addDraftFile({ drafts }, 'k', new File([zip], 'app.zip'))).toEqual({ kind: 'added', skipped: 2 });
  expect(added(drafts)).toEqual([{ name: expect.any(String), title: 'app.zip', text: '<file name="app/main.py">\nprint("hi")\n</file>\n\n<file name="app/data.json">\n{"a": 1}\n</file>' }]);
});

it('refuses a zip whose text is past the limit, one with no text and a zip-shaped document', async () => {
  const drafts = new Drafts();
  const big = zipSync({ 'a.txt': strToU8('a'.repeat(TEXT_FILE_BYTES)), 'b.txt': strToU8('b') }, { level: 1 });
  expect(await addDraftFile({ drafts }, 'k', new File([big], 'big.zip'))).toEqual({ kind: 'too-large' });
  expect(await addDraftFile({ drafts }, 'k', new File([zipSync({ 'a.png': new Uint8Array([1]) })], 'pics.zip'))).toEqual({ kind: 'no-text' });
  expect(await addDraftFile({ drafts }, 'k', new File([zipSync({ 'word/document.xml': strToU8('<w/>') })], 'letter.docx'))).toEqual({ kind: 'not-text' });
  expect(added(drafts)).toEqual([]);
});

it('keeps a text file past one row as rows that join into the same text, whatever order they come in', () => {
  // Three-byte and four-byte characters: a row is cut by its bytes, never inside a character.
  const text = `${'가'.repeat(200_000)}${'😀'.repeat(200_000)}끝`;
  const rows = textRows({ name: 'n', title: 'big.txt', text });
  expect(rows.length).toBeGreaterThan(2);
  expect(rows.map(({ name }) => name)).toEqual(rows.map((_, at) => (at ? `n#${at}` : 'n')));
  for (const row of rows) expect(new TextEncoder().encode(row.text).length).toBeLessThanOrEqual(512 * 1024);
  expect(joinTextRows([...rows].reverse())).toEqual([{ name: 'n', title: 'big.txt', text }]);
  expect(textRows({ name: 'e', title: 'empty.txt', text: '' })).toEqual([{ name: 'e', title: 'empty.txt', text: '' }]);
  expect(joinTextRows(rows.slice(1))).toEqual([]);
});
