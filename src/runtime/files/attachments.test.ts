import { expect, it, vi } from 'vitest';
import { withAttachments } from '../../engine/assets';
import { toBase64 } from '../../base64';
import { setDefaultModel } from '../models/assignment';
import { startChat } from '../chat/chat-log';
import { addDraftFile, keepAttachments, SentPictures } from './attachments';
import type { Files } from './files';
import { exportRisuChat } from '../export/risu-export';
import { pdf, png, saying, stubRelay, testConnection, testModel, testServer } from '../testing';
import { takeTurn } from '../chat/turn';

// The browser draws pictures; here one passes as it is, as one already within what a model is sent does.
vi.mock('./picture', () => ({ sentPicture: async (picture: unknown) => picture }));

const server = testServer();

it("sends a new chat's first message with its attached picture, its row written before the turn, to a model that reads pictures", () =>
  server.withSession(async (session) => {
    const { store, files } = session;
    const connection = await store.create('connection', { ...testConnection, starred: [{ ...testModel, input: ['text', 'image'] }] });
    if (!connection.ok) throw new Error(connection.error);
    await setDefaultModel(store, 'main', { connection: connection.data.id, model: testModel.id });
    const log = stubRelay(() => saying('보여.'));
    const bytes = png();
    const saved = await files.save([bytes]);
    if (!saved.ok) throw new Error(saved.error);
    const picture = { name: crypto.randomUUID(), type: 'image/png', size: bytes.length, file: saved.data[0]!, attached: true as const };
    const chat = crypto.randomUUID();
    const start = { greeting: null, saved: startChat(store, chat, { title: null, character: null, models: {} }, null) };
    expect(await start.saved).toBeNull();
    expect(await keepAttachments(store, chat, [picture], [])).toEqual({ ok: true, data: null });
    expect(await takeTurn(session, chat, { kind: 'send', text: withAttachments({ pictures: [picture.name], files: [] }, '이거 봐') }, start)).toBeNull();
    const last = (JSON.parse(log.at(-1)!.sent.body!) as { messages: { content: unknown }[] }).messages.at(-1)!;
    expect(last.content).toEqual([{ type: 'image_url', image_url: { url: `data:image/png;base64,${toBase64(bytes)}` } }, { type: 'text', text: '이거 봐' }]);
  }));

it("sends a text file ahead of its message's text, named, refuses a binary one, and exports it to Risu as Risu's file tag", () =>
  server.withSession(async (session) => {
    const { store, drafts } = session;
    const connection = await store.create('connection', { ...testConnection, starred: [testModel] });
    if (!connection.ok) throw new Error(connection.error);
    await setDefaultModel(store, 'main', { connection: connection.data.id, model: testModel.id });
    const log = stubRelay(() => saying('읽었어.'));
    expect(await addDraftFile(session, 'k', new File([new Uint8Array([104, 0, 105])], 'a.bin'))).toEqual({ kind: 'not-text' });
    expect(await addDraftFile(session, 'k', new File(['const a = 1;'], 'a.ts'))).toEqual({ kind: 'added', skipped: 0 });
    const [draft] = drafts.take('k').attachments;
    if (draft?.kind !== 'file') throw new Error('no file');
    const chat = crypto.randomUUID();
    const start = { greeting: null, saved: startChat(store, chat, { title: null, character: null, models: {} }, null) };
    expect(await start.saved).toBeNull();
    expect(await keepAttachments(store, chat, [], [draft.value])).toEqual({ ok: true, data: null });
    expect(await takeTurn(session, chat, { kind: 'send', text: withAttachments({ pictures: [], files: [draft.value.name] }, '이거 봐') }, start)).toBeNull();
    const last = (JSON.parse(log.at(-1)!.sent.body!) as { messages: { content: unknown }[] }).messages.at(-1)!;
    expect(last.content).toBe('<file name="a.ts">\nconst a = 1;\n</file>\n\n이거 봐');
    const exported = await exportRisuChat(session, chat);
    expect(exported.ok && exported.data.text).toContain(`{{file::a.ts::${toBase64(new TextEncoder().encode('const a = 1;'))}}}이거 봐`);
  }));

it('sends a text file of several megabytes whole, kept as rows', () =>
  server.withSession(async (session) => {
    const { store, drafts } = session;
    const connection = await store.create('connection', { ...testConnection, starred: [testModel] });
    if (!connection.ok) throw new Error(connection.error);
    await setDefaultModel(store, 'main', { connection: connection.data.id, model: testModel.id });
    const log = stubRelay(() => saying('읽었어.'));
    // Lines that differ, so no row deflates to nothing.
    const text = Array.from({ length: 60_000 }, (_, at) => `${at} ${(at * 2654435761) % 4294967296} 줄`).join('\n');
    expect(new TextEncoder().encode(text).length).toBeGreaterThan(1024 * 1024);
    expect(await addDraftFile(session, 'k', new File([text], 'big.log'))).toEqual({ kind: 'added', skipped: 0 });
    const [draft] = drafts.take('k').attachments;
    if (draft?.kind !== 'file') throw new Error('no file');
    const chat = crypto.randomUUID();
    const start = { greeting: null, saved: startChat(store, chat, { title: null, character: null, models: {} }, null) };
    expect(await start.saved).toBeNull();
    expect(await keepAttachments(store, chat, [], [draft.value])).toEqual({ ok: true, data: null });
    expect(store.children('textfile', chat).length).toBeGreaterThan(1);
    // A retried send writes no row twice.
    expect(await keepAttachments(store, chat, [], [draft.value])).toEqual({ ok: true, data: null });
    expect(await takeTurn(session, chat, { kind: 'send', text: withAttachments({ pictures: [], files: [draft.value.name] }, '이거 봐') }, start)).toBeNull();
    const last = (JSON.parse(log.at(-1)!.sent.body!) as { messages: { content: unknown }[] }).messages.at(-1)!;
    expect(last.content).toBe(`<file name="big.log">\n${text}\n</file>\n\n이거 봐`);
  }));

it("sends a PDF as the file itself to a model that reads PDFs and as its text to one that does not, and a scan only to the first", () =>
  server.withSession(async (session) => {
    const { store, drafts } = session;
    const connection = await store.create('connection', { ...testConnection, starred: [{ ...testModel, input: ['text', 'file'] }, { ...testModel, id: 'plain', name: 'plain', input: ['text'] }] });
    if (!connection.ok) throw new Error(connection.error);
    await setDefaultModel(store, 'main', { connection: connection.data.id, model: testModel.id });
    const log = stubRelay(() => saying('읽었어.'));
    const bytes = pdf('The key is under the stair');
    expect(await addDraftFile(session, 'k', new File([bytes], 'notes.pdf'), true)).toEqual({ kind: 'added', skipped: 0 });
    const [draft] = drafts.take('k').attachments;
    if (draft?.kind !== 'file' || !draft.original) throw new Error('no original');
    expect(draft.original).toMatchObject({ name: draft.value.name, type: 'application/pdf', size: bytes.length, attached: true });
    const chat = crypto.randomUUID();
    const start = { greeting: null, saved: startChat(store, chat, { title: null, character: null, models: {} }, null) };
    expect(await start.saved).toBeNull();
    expect(await keepAttachments(store, chat, [draft.original], [draft.value])).toEqual({ ok: true, data: null });
    const last = () => (JSON.parse(log.at(-1)!.sent.body!) as { messages: { content: unknown }[] }).messages.findLast(({ content }) => JSON.stringify(content).includes('이거 봐'))!.content;
    expect(await takeTurn(session, chat, { kind: 'send', text: withAttachments({ pictures: [], files: [draft.value.name] }, '이거 봐') }, start)).toBeNull();
    expect(last()).toEqual([{ type: 'file', file: { filename: 'document.pdf', file_data: `data:application/pdf;base64,${toBase64(bytes)}` } }, { type: 'text', text: '이거 봐' }]);
    await setDefaultModel(store, 'main', { connection: connection.data.id, model: 'plain' });
    expect(await takeTurn(session, chat, { kind: 'answer' })).toBeNull();
    expect(last()).toBe('<file name="notes.pdf">\nThe key is under the stair\n</file>\n\n이거 봐');
    // A page with no text: worth keeping only for a model that reads the file.
    const scan = pdf('');
    expect(await addDraftFile(session, 'k', new File([scan], 'scan.pdf'), false)).toEqual({ kind: 'no-text' });
    expect(await addDraftFile(session, 'k', new File([scan], 'scan.pdf'), true)).toEqual({ kind: 'added', skipped: 0 });
  }));

it('draws a stored picture once across sends, lets the one sent longest ago go past its budget and tries a failed one again', async () => {
  const reads: string[] = [];
  let online = false;
  const files: Pick<Files, 'read'> = { read: async ({ id }) => { reads.push(id); return id === 'c' && !online ? { ok: false, error: 'offline' } : { ok: true, data: new Uint8Array([1, 2, 3]) }; } };
  const pictures = new SentPictures(files, 8);
  const inlay = (id: string) => ({ file: { id, key: '' }, type: 'image/png' });
  const sent = { ok: true, data: { type: 'image/png', data: toBase64(new Uint8Array([1, 2, 3])) } };
  expect([await pictures.read(inlay('a')), await pictures.read(inlay('b')), await pictures.read(inlay('a'))]).toEqual([sent, sent, sent]);
  expect(reads).toEqual(['a', 'b']);
  expect(await pictures.read(inlay('c'))).toEqual({ ok: false, error: 'offline' });
  online = true;
  expect(await pictures.read(inlay('c'))).toEqual(sent);
  await pictures.read(inlay('a'));
  await pictures.read(inlay('b'));
  expect(reads).toEqual(['a', 'b', 'c', 'c', 'b']);
});
