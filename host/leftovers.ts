// What a turn left behind, read off the disk and not off what the bot says: whether anything in its box
// changed, and which files it was shown and never opened.
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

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
      } else found.push({ path, name: entry.name, at: statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0 });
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
