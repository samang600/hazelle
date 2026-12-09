import type { PDFDocumentProxy } from 'pdfjs-dist/legacy/build/pdf.mjs';

// A worker for pdf.js, or null where there is none it can talk to (Node, and tests' in-process stand-in, where pdf.js
// reads on the caller's thread).
async function pdfWorker(): Promise<Worker | null> {
  if (typeof Worker !== 'function' || typeof Worker.prototype?.addEventListener !== 'function') return null;
  const [{ moduleWorker }, { default: url }] = await Promise.all([import('../worker'), import('./pdf-worker?worker&url')]);
  return moduleWorker(url);
}

// The text of a PDF's pages, a blank line between pages: null when pdf.js cannot open it (broken, or locked by a
// password). A scanned PDF has no text layer and gives ''. pdf.js loads only when a PDF is put in, and its worker
// ends with the read. The legacy build: the modern one needs browsers newer than the app's (Promise.try).
export async function pdfText(bytes: Uint8Array): Promise<string | null> {
  const [{ getDocument, PDFWorker }, port] = await Promise.all([import('pdfjs-dist/legacy/build/pdf.mjs'), pdfWorker()]);
  const worker = port ? PDFWorker.create({ port }) : undefined;
  // No fonts: only the text is read.
  const task = getDocument({ data: bytes, worker, disableFontFace: true, useSystemFonts: false, stopAtErrors: false });
  let pdf: PDFDocumentProxy | undefined;
  try {
    pdf = await task.promise;
    const pages: string[] = [];
    for (let at = 1; at <= pdf.numPages; at++) {
      const page = await pdf.getPage(at);
      const { items } = await page.getTextContent();
      pages.push(items.map((item) => ('str' in item ? item.str + (item.hasEOL ? '\n' : '') : '')).join('').trim());
      page.cleanup();
    }
    return pages.filter(Boolean).join('\n\n');
  } catch {
    return null;
  } finally {
    await task.destroy().catch(() => undefined);
    worker?.destroy();
    port?.terminate();
  }
}
