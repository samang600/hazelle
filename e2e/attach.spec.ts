import { expect, test, type Page } from '@playwright/test';
import { strToU8, zipSync } from 'fflate';
import { CARD, enter, FAKE_ADDRESS, FAKE_MODEL, fakeProvider, type FakeChatRequest, importFile, pickBot, saving, settingsPage } from './helpers';

// One page holding `line`, built by hand with its offsets counted, as a PDF writer would.
function pdf(line: string): Buffer {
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
  return Buffer.from(out, 'latin1');
}

async function assign(page: Page) {
  const fresh = await enter(page);
  if (fresh) {
    await page.goto('/connections/new');
    await page.getByRole('button', { name: /^직접 연결/ }).click();
    await page.getByLabel('주소', { exact: true }).fill(FAKE_ADDRESS);
    await page.getByRole('button', { name: 'OpenAI 호환', exact: true }).click();
    await page.getByRole('button', { name: '모델 선택', exact: true }).click();
    await page.getByRole('button', { name: `${FAKE_MODEL} 추가`, exact: true }).click();
    await settingsPage(page, '모델');
  } else await page.goto('/models');
  const picker = page.getByRole('button', { name: /^대화 모델 · / });
  if ((await picker.innerText()).includes(FAKE_MODEL)) return;
  await picker.click();
  const saved = saving(page);
  await page.getByRole('menuitemradio', { name: new RegExp(`^${FAKE_MODEL}`) }).first().click();
  await saved;
}

test("a PDF's text and a zip's text files go in the message, read in the page under its CSP", async ({ page }) => {
  const heard = (await fakeProvider()) as FakeChatRequest[];
  const violations: string[] = [];
  page.on('console', (message) => {
    if (message.text().includes('Content Security Policy') || message.text().includes('TrustedScriptURL')) violations.push(message.text());
  });
  await assign(page);
  await page.goto('/');
  const report = await importFile(page, pickBot, CARD);
  await report.getByRole('button', { name: '새 채팅', exact: true }).click();

  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: '첨부', exact: true }).first().click();
  await page.getByRole('menuitem', { name: /^파일 추가/ }).click();
  await (await chooser).setFiles([
    { name: 'notes.pdf', mimeType: 'application/pdf', buffer: pdf('The lantern key is under the third stair') },
    { name: 'app.zip', mimeType: 'application/zip', buffer: Buffer.from(zipSync({ 'app/main.py': strToU8('print("hi")'), 'app/logo.png': new Uint8Array([137, 80, 78, 71]) })) },
  ]);
  await expect(page.getByText('notes.pdf', { exact: true })).toBeVisible();
  await expect(page.getByText('app.zip', { exact: true })).toBeVisible();

  await page.getByLabel('메시지', { exact: true }).fill('Read these.');
  await page.getByRole('button', { name: '보내기', exact: true }).click();
  await expect.poll(() => heard.length).toBeGreaterThan(0);
  const last = heard.at(-1)!.messages.at(-1)!.content;
  expect(last).toContain('<file name="notes.pdf">\nThe lantern key is under the third stair\n</file>');
  expect(last).toContain('<file name="app.zip">\n<file name="app/main.py">\nprint("hi")\n</file>\n</file>');

  // Dropped on the chat, a zip is attached, not imported, and its text may pass one stored row.
  const lines = Array.from({ length: 60_000 }, (_, at) => `${at} ${(at * 2654435761) % 4294967296} line`).join('\n');
  expect(lines.length).toBeGreaterThan(1024 * 1024);
  const big = Buffer.from(zipSync({ 'logs/run.log': strToU8(lines) })).toString('base64');
  await expect(page.getByRole('article').last()).toContainText('Mira smiles.');
  // As a string: the suite is typed without the page's globals.
  await page.evaluate(`{
    const data = new DataTransfer();
    data.items.add(new File([Uint8Array.from(atob('${big}'), (char) => char.charCodeAt(0))], 'logs.zip', { type: 'application/zip' }));
    window.dispatchEvent(new DragEvent('drop', { dataTransfer: data, bubbles: true, cancelable: true }));
  }`);
  await expect(page.getByText('logs.zip', { exact: true })).toBeVisible();
  const before = heard.length;
  await page.getByLabel('메시지', { exact: true }).fill('And this.');
  await page.getByRole('button', { name: '보내기', exact: true }).click();
  await expect.poll(() => heard.length).toBeGreaterThan(before);
  expect(heard.at(-1)!.messages.at(-1)!.content).toContain(`<file name="logs.zip">\n<file name="logs/run.log">\n${lines}\n</file>\n</file>`);
  await page.reload();
  await expect(page.getByText('logs.zip', { exact: true })).toBeVisible();
  expect(violations).toEqual([]);
});
