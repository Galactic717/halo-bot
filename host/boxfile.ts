// What Halo itself does to the files in a bot's box, and how it makes sure they are in the box.
//
// The tools run with the user's rights, so the container that holds a bot's commands does not hold them.
// They used to look where a path led and then open it by the same words. A command running in the box
// could put a link where a folder had been in between: one read in nine came back with the user's file.
// Windows does not let a box make a link to a place it cannot write to, but it does let it rename one the
// user left there. So a file is opened first, and then the open file is asked where it is.
import { spawn } from 'node:child_process';
import { closeSync, existsSync, fstatSync, ftruncateSync, futimesSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, normalize, relative, resolve } from 'node:path';
import { boxHelper } from './box.ts';
import { isInside } from './policy.ts';

/** Nearest ancestor that is there at all, so a path being created can still be resolved for real. */
function nearestExisting(p: string): string {
  let cur = p;
  // lstat, not exists: a link whose target is missing does not "exist", yet writing through it lands there.
  for (let i = 0; i < 64 && !lstatSync(cur, { throwIfNoEntry: false }); i++) {
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return cur;
}

const outside = (path: string) =>
  new Error(`Path is outside your box: ${path}. Use ExternalRead/ExternalShell for the user's machine, or CopyToBox first.`);

/**
 * A path as the full one in this box; throws when it leads out of it.
 *
 * True of the moment it is asked. What is opened afterwards goes through `withBoxFile`.
 */
export function pathInBox(box: string, path: string): string {
  mkdirSync(box, { recursive: true });
  const full = isAbsolute(path) ? normalize(path) : resolve(box, path);
  if (!isInside(box, full)) throw outside(path);
  // A junction or symlink planted inside the box would otherwise be a way straight out of it.
  let real: string;
  try {
    real = realpathSync(nearestExisting(full));
  } catch {
    // A link that leads nowhere now can lead out of the box by the time something is written through it.
    throw outside(path);
  }
  if (!isInside(realpathSync(box), real)) throw outside(path);
  return full;
}

/** Asks the helper about the file that is open here. */
function askAbout(fd: number, what: '--where' | '--entries'): Promise<string[]> {
  return new Promise((answer, fail) => {
    const child = spawn(boxHelper(process.resourcesPath)!, [what], { stdio: [fd, 'pipe', 'ignore'], windowsHide: true, timeout: 10_000 });
    let out = '';
    child.stdout!.setEncoding('utf8').on('data', (text: string) => (out += text));
    child.on('error', fail);
    child.on('close', (code) => (code === 0 ? answer(out.split(/\r?\n/).filter(Boolean)) : fail(new Error('Halo could not make sure that file is in your box, so it did not touch it.'))));
  });
}

/** Where the open file is, as the system spells it. */
async function whereIs(fd: number, path: string): Promise<string> {
  // Without the helper no command runs in a box either, so there is nobody there to swap anything.
  if (!boxHelper(process.resourcesPath)) return realpathSync.native(path);
  const [at] = await askAbout(fd, '--where');
  if (!at) throw new Error('Halo could not tell where that file is, so it did not touch it.');
  return at.replace(/^\\\\\?\\(UNC\\)?/, (_, share) => (share ? '\\\\' : ''));
}

/**
 * Opens a file in a box and lends it out, once it is certain that the open file is in the box.
 *
 * `w` makes the file and its folders when they are missing, and empties it only after it has been looked
 * at. All that can have been made elsewhere by then is an empty file, which is taken away again, and the
 * empty folders in front of it.
 */
export async function withBoxFile<T>(box: string, path: string, how: 'r' | 'r+' | 'w', use: (fd: number, /** Its path in the box, in the one spelling it has. */ at: string) => T | Promise<T>): Promise<T> {
  const full = pathInBox(box, path);
  let made = false;
  let fd: number;
  if (how === 'w') {
    mkdirSync(dirname(full), { recursive: true });
    try {
      fd = openSync(full, 'r+');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      fd = openSync(full, 'wx+');
      made = true;
    }
  } else fd = openSync(full, how);
  try {
    const [root, at] = [realpathSync.native(box), await whereIs(fd, full)];
    if (!isInside(root, at)) {
      if (made) rmSync(at, { force: true });
      throw outside(path);
    }
    if (how === 'w') ftruncateSync(fd);
    return await use(fd, relative(root, at));
  } finally {
    closeSync(fd);
  }
}

/** Makes this the whole content of an open file. */
export function fill(fd: number, data: string | Buffer) {
  const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
  ftruncateSync(fd);
  for (let at = 0; at < bytes.length; ) at += writeSync(fd, bytes, at, bytes.length - at, at);
}

/** Copies one open file into another. When it was written goes along: a copy is not something new. */
function pour(from: number, to: number) {
  const chunk = Buffer.allocUnsafe(1 << 20);
  for (let got; (got = readSync(from, chunk, 0, chunk.length, null)) > 0; ) for (let at = 0; at < got; ) at += writeSync(to, chunk, at, got - at);
  const { atime, mtime } = fstatSync(from);
  futimesSync(to, atime, mtime);
}

/** A folder opens like a file does, and by the time reading it fails the copy has emptied what it was to replace. */
function mustBeFile(fd: number, path: string) {
  if (!fstatSync(fd).isFile()) throw new Error(`${path} is a folder, not a file.`);
}

/** `tool.exe::$DATA` is tool.exe by another name, and the mark is not found under it. */
function mustBeWhole(path: string) {
  if (basename(path).includes(':')) throw new Error(`${path} is a part of a file. Give the name of the file.`);
}

/**
 * Where Windows notes that a file came from the internet, so that it is careful about running it. It goes
 * where the file goes, and is looked for under the file's one real name: `tool.exe\\` opens tool.exe too.
 */
const MARK = ':Zone.Identifier';
/** For a note that somebody has made too long to be one. */
const PLAIN_MARK = Buffer.from('[ZoneTransfer]\r\nZoneId=3\r\n');

const readMark = (fd: number): Buffer => (fstatSync(fd).size > 64 * 1024 ? PLAIN_MARK : readFileSync(fd));

/** Copies a file from anywhere on this computer into a box. */
export async function copyIntoBox(box: string, from: string, to: string) {
  [from, to].forEach(mustBeWhole);
  const source = openSync(from, 'r');
  try {
    mustBeFile(source, from);
    const landed = await withBoxFile(box, to, 'w', (fd, at) => (pour(source, fd), at));
    const mark = `${realpathSync.native(from)}${MARK}`;
    if (existsSync(mark)) await withBoxFile(box, `${landed}${MARK}`, 'w', (fd) => fill(fd, readFileSync(mark)));
  } finally {
    closeSync(source);
  }
}

/** Copies a file out of a box to anywhere on this computer. */
export async function copyOutOfBox(box: string, from: string, to: string) {
  [from, to].forEach(mustBeWhole);
  const source = await withBoxFile(box, from, 'r', (fd, at) => {
    mustBeFile(fd, from);
    mkdirSync(dirname(to), { recursive: true });
    const copy = openSync(to, 'w');
    try {
      pour(fd, copy);
    } finally {
      closeSync(copy);
    }
    return at;
  });
  const mark = await withBoxFile(box, `${source}${MARK}`, 'r', readMark).catch(() => null);
  if (mark) writeFileSync(`${realpathSync.native(to)}${MARK}`, mark);
}

/** Puts a file of Halo's own making into a box: a screenshot, a picture, a download. Returns its full path. */
export async function putInBox(box: string, path: string, data: Buffer): Promise<string> {
  await withBoxFile(box, path, 'w', (fd) => fill(fd, data));
  return resolve(box, path);
}

export interface BoxEntry {
  name: string;
  kind: 'folder' | 'file' | 'link';
  size: number;
}

/** What is in an open folder, read from the folder itself and not from its path. */
export async function entriesOf(fd: number, path: string): Promise<BoxEntry[]> {
  if (!boxHelper(process.resourcesPath)) {
    return readdirSync(path, { withFileTypes: true }).map((d) => ({
      name: d.name,
      kind: d.isDirectory() ? 'folder' : d.isFile() ? 'file' : 'link',
      size: d.isFile() ? statSync(join(path, d.name)).size : 0,
    }));
  }
  return (await askAbout(fd, '--entries')).map((line) => {
    const [, kind, size, name = ''] = /^(\w)\t(\d+)\t(.*)$/.exec(line) ?? [];
    return { name, kind: kind === 'd' ? 'folder' : kind === 'l' ? 'link' : 'file', size: Number(size) };
  });
}
