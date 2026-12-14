// Reading and writing the files that hold somebody's work, without ever losing them to a bad moment.
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';

/** An antivirus or an indexer holds a file for a few milliseconds; Windows reports that as one of these. */
const BUSY = new Set(['EPERM', 'EBUSY', 'EACCES']);

function retrying<T>(work: () => T): T {
  for (let attempt = 0; ; attempt++) {
    try {
      return work();
    } catch (error) {
      if (attempt >= 8 || !BUSY.has((error as NodeJS.ErrnoException).code ?? '')) throw error;
      // Synchronous on purpose: the callers are, and the wait is shorter than a frame or two.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15 * (attempt + 1));
    }
  }
}

/** Write, then rename: a crash in the middle leaves the old file whole instead of half a new one. */
export function writeFileSafe(path: string, data: string) {
  const tmp = `${path}.tmp`;
  try {
    retrying(() => writeFileSync(tmp, data, { encoding: 'utf8', flush: true }));
    retrying(() => renameSync(tmp, path));
  } catch (error) {
    rmSync(tmp, { force: true });
    throw error;
  }
}

export function writeJson(path: string, value: unknown) {
  writeFileSafe(path, JSON.stringify(value, null, 2));
}

/**
 * Reads a JSON file, and never turns a bad read into a permanent loss.
 *
 * Every one of these files is written back later, so answering a failed read with a default means the
 * next save replaces the real data with it. A file that will not parse is moved aside and the app
 * starts from the fallback, with the bytes still on disk. A file that cannot be read at all is not
 * damaged, only held by somebody, so that is an error and not an empty list.
 */
export function readJson<T>(path: string, fallback: T): T {
  if (!existsSync(path)) return fallback;
  const raw = retrying(() => readFileSync(path, 'utf8'));
  try {
    return JSON.parse(raw) as T;
  } catch {
    retrying(() => renameSync(path, `${path}.corrupt-${Date.now()}`));
    return fallback;
  }
}

/** One JSON object per line. A torn last line, from a crash mid-append, is skipped. */
export function readLines<T>(path: string): T[] {
  if (!existsSync(path)) return [];
  const out: T[] = [];
  for (const line of retrying(() => readFileSync(path, 'utf8')).split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as T);
    } catch {
      /* torn */
    }
  }
  return out;
}
