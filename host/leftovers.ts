// What a turn left behind, read off the disk and not off what the bot says: whether anything in its box
// changed, and which files it was shown and never opened.
import { fstatSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { withBoxFile } from './boxfile.ts';

/** Halo's own notes for the bot, and what its commands leave lying about. */
const NOT_WORK = /^(?:reference|\.tmp)$/;
const MOST = 600;

/** Every file of the bot's own in its box, with when it was last written. */
function files(box: string): { path: string; name: string; at: number }[] {
  const found: { path: string; name: string; at: number }[] = [];
  const into = (dir: string, depth: number) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (found.length >= MOST) return;
      if (depth === 0 && NOT_WORK.test(entry.name)) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < 6) into(path, depth + 1);
      } else found.push({ path, name: entry.name, at: lstatSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0 });
    }
  };
  try {
    into(box, 0);
  } catch {
    /* a folder that went away while it was being read */
  }
  return found;
}

/** The box as it is now, to be held against the box as it is later: anything written, renamed or gone shows. */
export const boxState = (box: string): string => files(box).map((f) => `${f.path}|${f.at}`).join('\n');

/** Files that are new or were written since, by their path in the box. */
export function writtenSince(box: string, before: string): string[] {
  const known = new Set(before.split('\n'));
  return files(box).filter((f) => !known.has(`${f.path}|${f.at}`)).map((f) => relative(box, f.path).replaceAll('\\', '/'));
}

/** Files that were there and are not any more, the moved ones aside: those are there under another name. */
export function whatIsGone(box: string, before: string): string[] {
  const was = before.split('\n').filter(Boolean).map((line) => ({ path: line.slice(0, line.lastIndexOf('|')), at: line.slice(line.lastIndexOf('|') + 1) }));
  const now = files(box);
  // Too many to have read them all, so one that is missing may only not have been reached.
  if (was.length >= MOST || now.length >= MOST) return [];
  const [paths, times] = [new Set(now.map((f) => f.path)), new Set(now.map((f) => String(f.at)))];
  return was.filter((f) => !paths.has(f.path) && !times.has(f.at)).map((f) => relative(box, f.path).replaceAll('\\', '/'));
}

const SHOWN_FILES = 5;
const SHOWN_EACH = 700;

/**
 * What the turn put into the box, as it is on the disk: the text of what was written, the names of what was
 * moved. "I wrote the report" is true of a report that says 0, and a bot that does not look believes itself.
 */
export async function whatIsNew(box: string, before: string, since: number): Promise<string> {
  const known = new Set(before.split('\n'));
  const fresh = files(box).filter((f) => !known.has(`${f.path}|${f.at}`));
  const name = (path: string) => relative(box, path).replaceAll('\\', '/');
  const moved = fresh.filter((f) => f.at < since);
  const written = fresh.filter((f) => f.at >= since);
  const texts: string[] = [];
  for (const { path } of written.slice(0, SHOWN_FILES)) {
    const text = await withBoxFile(box, path, 'r', (file) => (fstatSync(file).size > BIG ? '\0' : readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))).catch(() => '\0');
    if (text.slice(0, 2000).includes('\0')) continue;
    texts.push(`${name(path)}:\n${text.slice(0, SHOWN_EACH)}${text.length > SHOWN_EACH ? `\n[… ${text.length - SHOWN_EACH} more characters]` : ''}`);
  }
  const list = (title: string, of: typeof fresh) => (of.length ? [`${title}: ${of.slice(0, 20).map((f) => name(f.path)).join(', ')}${of.length > 20 ? ` and ${of.length - 20} more` : ''}`] : []);
  return [...texts, ...list('Also written', written.slice(SHOWN_FILES)), ...list('Moved or renamed to', moved)].join('\n\n');
}

/** A file can be made enormous in a moment, and this one would be read whole only to show its first lines. */
const BIG = 4_000_000;

/** More than a few is a full box, not a hint. */
const HINT = 6;

/**
 * Files whose names the bot was shown and did nothing with. A bot that answers from the first paper it
 * opens does not mention the second; that there is one can be counted.
 */
export function neverOpened(box: string, shown: string, used: string): string[] {
  const [saw, did] = [shown.toLowerCase(), used.toLowerCase()];
  const left = files(box).map((f) => f.name).filter((name) => saw.includes(name.toLowerCase()) && !did.includes(name.toLowerCase()));
  return left.length <= HINT ? left : [];
}
