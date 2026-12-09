import { PDF_TYPE, type ChatMessage, type InputPicture } from '../../connectors/types';
import { imageType } from '../../engine/import/card';
import type { Assembled } from '../../engine/pipeline';
import type { Inlay, TextFile } from '../../model/library';
import { toBase64 } from '../../base64';
import type { ApiResult } from '../api';
import type { Drafts } from '../device/drafts';
import type { Files } from './files';
import type { Write } from '../store/object-writes';
import { sentPicture } from './picture';
import { zipText } from './zip-text';
import type { ObjectStore } from '../store/store';

// Normalize composer pictures once at attachment time so repeated sends use identical bytes.
// False means the browser cannot draw it.
export async function addDraftPicture({ drafts, files }: { drafts: Drafts; files: Pick<Files, 'save'> }, key: string, file: Blob): Promise<boolean> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const sent = await sentPicture({ bytes, type: imageType(bytes) ?? file.type }).catch(() => null);
  if (!sent) return false;
  const name = crypto.randomUUID();
  const saved = files.save([sent.bytes]).then((saved) => {
    const file = saved.ok ? saved.data[0] : null;
    const state = file ? { kind: 'saved' as const, value: { name, type: sent.type, size: sent.bytes.length, file, attached: true as const } } : { kind: 'failed' as const, failure: saved.ok ? ('refused' as const) : saved };
    drafts.settle(name, state);
    return state;
  });
  drafts.attach(key, { kind: 'picture', name, url: URL.createObjectURL(new Blob([sent.bytes], { type: sent.type })), state: { kind: 'saving' }, saved });
  return true;
}

// One row of a text file stays well inside one object's sealed body (BATCH_LIMITS.body), whatever its text deflates to.
const TEXT_ROW_BYTES = 512 * 1024;
// A text file's whole text, kept as rows of TEXT_ROW_BYTES (textRows): more than any model reads in one request, so
// the bound is on what an account stores, not on what a chat can use.
export const TEXT_FILE_BYTES = 16 * 1024 * 1024;
// A UTF-16 unit is at most three UTF-8 bytes (a pair of them four), so a row of this many units fits TEXT_ROW_BYTES.
const ROW_UNITS = Math.floor(TEXT_ROW_BYTES / 3);
const PART = /^(.+)#(\d+)$/;

// A text file as the rows that keep it: the first under its own name, which its message names, and the text past one
// row under name#1, name#2 and on. A name is a UUID, which holds no #.
export function textRows(file: TextFile): TextFile[] {
  const rows: TextFile[] = [];
  for (let at = 0, part = 0; at < file.text.length || part === 0; part++) {
    let end = Math.min(file.text.length, at + ROW_UNITS);
    // Never between the two halves of one character.
    if (end < file.text.length && (file.text.charCodeAt(end - 1) & 0xfc00) === 0xd800) end--;
    rows.push({ name: part ? `${file.name}#${part}` : file.name, title: file.title, text: file.text.slice(at, end) });
    at = end;
  }
  return rows;
}

// The files that rows hold, each whole again. A part whose first row is absent belongs to no message and is dropped.
export function joinTextRows(rows: readonly TextFile[]): TextFile[] {
  const parts = new Map<string, [number, string][]>();
  for (const { name, text } of rows) {
    const part = PART.exec(name);
    if (part) parts.set(part[1]!, [...(parts.get(part[1]!) ?? []), [Number(part[2]), text]]);
  }
  return rows.filter(({ name }) => !PART.test(name)).map((file) => {
    const rest = parts.get(file.name);
    return rest ? { ...file, text: file.text + rest.sort(([a], [b]) => a - b).map(([, text]) => text).join('') } : file;
  });
}
// A PDF or a zip is read for its text, which is what must fit TEXT_FILE_BYTES; past this the file is not opened.
export const PACKED_FILE_BYTES = 64 * 1024 * 1024;
const UTF8 = new TextDecoder('utf-8', { fatal: true });
const PDF = [0x25, 0x50, 0x44, 0x46, 0x2d]; // %PDF-
const ZIP = [0x50, 0x4b, 0x03, 0x04];

// added.skipped: files inside a zip that were left out, not being text. no-text: a PDF with no text layer (scanned)
// or a zip with no text file. unreadable: a PDF or zip that is broken or locked.
export type FileAdded = { kind: 'added'; skipped: number } | { kind: 'not-text' | 'too-large' | 'no-text' | 'unreadable' };

type Read = { kind: 'text'; text: string; skipped: number; pdf?: Uint8Array<ArrayBuffer> } | Exclude<FileAdded, { kind: 'added' }>;

async function fileText(file: File): Promise<Read> {
  const head = new Uint8Array(await file.slice(0, 5).arrayBuffer());
  const starts = (magic: number[]) => magic.every((byte, at) => head[at] === byte);
  const pdf = starts(PDF);
  // A .docx, .xlsx or .jar is a zip too, and its parts are no text a person wrote.
  const zip = starts(ZIP) && file.name.toLowerCase().endsWith('.zip');
  if (!pdf && !zip) {
    if (file.size > TEXT_FILE_BYTES) return { kind: 'too-large' };
    let text: string;
    try {
      text = UTF8.decode(await file.arrayBuffer());
    } catch {
      return { kind: 'not-text' };
    }
    return text.includes('\0') ? { kind: 'not-text' } : { kind: 'text', text, skipped: 0 };
  }
  if (file.size > PACKED_FILE_BYTES) return { kind: 'too-large' };
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (zip) {
    // What it may inflate is bounded as the file is; its text's own bound is addDraftFile's.
    const read = zipText(bytes, PACKED_FILE_BYTES);
    if (read.kind !== 'text') return read;
    return read.text ? read : { kind: 'no-text' };
  }
  // A copy: pdf.js hands the bytes it is given to its worker, and they are kept as the file's own.
  const text = await (await import('./pdf-text')).pdfText(bytes.slice());
  if (text === null) return { kind: 'unreadable' };
  return { kind: 'text', text, skipped: 0, pdf: bytes };
}

// A PDF's own file goes to a model base64 in one relay request (server CALL_BYTES); past this only its text is kept.
export const PDF_FILE_BYTES = 16 * 1024 * 1024;

// A file put in the composer as text: a UTF-8 file with no NUL (which no binary file passes), a PDF's text, or a
// zip's text files. A PDF is kept as itself too, for a model that reads PDFs (connectors readsPdf); readsPdf: the
// chat's model is one now, so a PDF with no text (a scan) is still worth putting in.
export async function addDraftFile({ drafts, files }: { drafts: Drafts; files?: Pick<Files, 'save'> }, key: string, file: File, readsPdf = false): Promise<FileAdded> {
  const read = await fileText(file);
  if (read.kind !== 'text') return read;
  if (new TextEncoder().encode(read.text).length > TEXT_FILE_BYTES) return { kind: 'too-large' };
  const name = crypto.randomUUID();
  const kept = read.pdf && files && read.pdf.length <= PDF_FILE_BYTES ? read.pdf : null;
  const saved = kept && files ? await files.save([kept]) : null;
  const original: Inlay | undefined = kept && saved?.ok && saved.data[0] ? { name, type: PDF_TYPE, size: kept.length, file: saved.data[0], attached: true } : undefined;
  // No text to fall back on: only the file itself can go, and only to a model that reads it.
  if (read.pdf && read.text === '' && !(original && readsPdf)) return { kind: 'no-text' };
  drafts.attach(key, { kind: 'file', value: { name, title: file.name, text: read.text }, ...(original && { original }) });
  return { kind: 'added', skipped: read.skipped };
}

// Save attachment rows before the turn reads them; retain the new chat across its first render.
// Retrying a failed send reuses existing names instead of duplicating rows. A large text file is several rows, which
// the store sends in as many requests as their bytes need.
export async function keepAttachments(store: ObjectStore, chat: string, pictures: readonly Inlay[], files: readonly TextFile[]): Promise<ApiResult<null>> {
  const lease = store.retainChat(chat);
  try {
    const unloaded = await lease.ready;
    if (unloaded) return unloaded;
    const heldPictures = new Set(store.children('inlay', chat).map(({ value }) => value.name));
    const heldFiles = new Set(store.children('textfile', chat).map(({ value }) => value.name));
    const writes = [
      ...pictures.filter(({ name }) => !heldPictures.has(name)).map((value): Write => ({ type: 'create', kind: 'inlay', id: crypto.randomUUID(), parent: chat, value })),
      ...files.flatMap(textRows).filter(({ name }) => !heldFiles.has(name)).map((value): Write => ({ type: 'create', kind: 'textfile', id: crypto.randomUUID(), parent: chat, value })),
    ];
    return writes.length ? await store.batch(writes) : { ok: true, data: null };
  } finally {
    lease.release();
  }
}

const HELD_CHARS = 32 * 1024 * 1024;

// What a model is sent of a stored picture, kept by the file it was drawn from: a file's bytes never change, so a
// chat's pictures are read, drawn and encoded once, not at every send. Only one that was read is kept: a failure is
// tried again.
export class SentPictures {
  private readonly held = new Map<string, InputPicture>();
  private chars = 0;

  constructor(private readonly files: Pick<Files, 'read'>, private readonly budget = HELD_CHARS) {}

  async read({ file, type }: Pick<Inlay, 'file' | 'type'>, signal?: AbortSignal): Promise<ApiResult<InputPicture>> {
    const key = `${type}:${file.id}`;
    const held = this.held.get(key);
    if (held) {
      this.held.delete(key);
      this.held.set(key, held);
      return { ok: true, data: held };
    }
    const bytes = await this.files.read(file, { signal });
    if (!bytes.ok) return bytes;
    // A PDF goes as it is; a picture as the browser draws it within what a model is sent.
    const sent = type === PDF_TYPE ? { bytes: bytes.data, type } : await sentPicture({ bytes: bytes.data, type }).catch(() => null);
    if (!sent) return { ok: false, error: 'unreadable' };
    const data = { type: sent.type, data: toBase64(sent.bytes) };
    // Two messages of one send may name the same picture: the second to land is not counted twice.
    if (!this.held.has(key)) this.chars += data.data.length;
    this.held.set(key, data);
    // The longest unsent go first, the one just read never.
    for (const [oldest, { data: { length } }] of this.held) {
      if (this.chars <= this.budget || oldest === key) break;
      this.held.delete(oldest);
      this.chars -= length;
    }
    return { ok: true, data };
  }
}

// Resolve picture ids only at send time. Imported inlays need resizing; composer attachments are already normalized.
export async function withPictures({ store, pictures }: { store: Pick<ObjectStore, 'get'>; pictures: SentPictures }, prompt: Assembled, signal?: AbortSignal): Promise<ApiResult<Assembled>> {
  if (!prompt.messages.some(({ inlays }) => inlays)) return { ok: true, data: prompt };
  const read = async (id: string): Promise<ApiResult<InputPicture>> => {
    const inlay = store.get('inlay', id)?.value;
    return inlay ? pictures.read(inlay, signal) : { ok: false, error: 'not-found' };
  };
  const messages: ChatMessage[] = [];
  for (const { inlays, ...message } of prompt.messages) {
    if (!inlays) {
      messages.push(message);
      continue;
    }
    const pictures = await Promise.all(inlays.map(read));
    const failed = pictures.find((picture) => !picture.ok);
    if (failed && !failed.ok) return failed;
    messages.push({ ...message, pictures: pictures.flatMap((picture) => (picture.ok ? [picture.data] : [])) });
  }
  return { ok: true, data: { ...prompt, messages } };
}
