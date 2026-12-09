import { unzipSync } from 'fflate';

// Read by their names, never opened: pictures, media, fonts, archives, documents and compiled files.
const BINARY = /\.(png|jpe?g|gif|webp|avif|bmp|ico|tiff?|psd|mp[34]|m4[av]|wav|ogg|flac|webm|mov|avi|mkv|woff2?|ttf|otf|eot|zip|gz|tgz|bz2|xz|7z|rar|jar|war|pdf|docx?|xlsx?|pptx?|hwpx?|odt|exe|dll|so|dylib|o|a|class|pyc|pyo|wasm|bin|dat|db|sqlite3?|charx|risum|risup)$/i;
// What a system or a tool leaves in an archive, never the user's files.
const LEFT = /(^|\/)(__MACOSX|\.git|node_modules|__pycache__|\.venv|\.DS_Store|Thumbs\.db)(\/|$)/;
const UTF8 = new TextDecoder('utf-8', { fatal: true });

export type ZipText = { kind: 'text'; text: string; skipped: number } | { kind: 'too-large' } | { kind: 'unreadable' };

// A zip's text files, each whole and named by its path, in the archive's order. budget: the most bytes its text files
// may hold together; one past it is not inflated, so an archive that claims a huge file never fills memory.
export function zipText(bytes: Uint8Array, budget: number): ZipText {
  let held = 0;
  let over = false;
  let skipped = 0;
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(bytes, {
      filter: ({ name, originalSize }) => {
        if (name.endsWith('/') || LEFT.test(name)) return false;
        if (BINARY.test(name)) {
          skipped++;
          return false;
        }
        held += originalSize;
        if (held > budget) over = true;
        return !over;
      },
    });
  } catch {
    return { kind: 'unreadable' };
  }
  if (over) return { kind: 'too-large' };
  const texts: string[] = [];
  for (const [name, data] of Object.entries(files)) {
    let text: string;
    try {
      text = UTF8.decode(data);
    } catch {
      skipped++;
      continue;
    }
    if (text.includes('\0')) {
      skipped++;
      continue;
    }
    texts.push(`<file name="${name.replaceAll('"', "'")}">\n${text}\n</file>`);
  }
  return { kind: 'text', text: texts.join('\n\n'), skipped };
}
