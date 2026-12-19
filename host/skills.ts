import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { writeFileSafe } from './files.ts';
import { isInside } from './policy.ts';
import { complete } from './provider.ts';
import type { Store } from './store.ts';
import type { Settings, Skill } from './types.ts';

/**
 * Skills are reusable recipes ("use this when …"), separate from routines: a routine fires on a schedule,
 * a skill is looked up when it applies.
 *
 * Two shelves. A bot's own, in its folder, which it writes with SaveSkill and the user can delete. And the
 * ones that come with Halo, in the app's `skills/` folder: the same for every bot, read-only, each with the
 * licence and the commit it was taken from beside it (skills/SOURCES.json). Those keep their names: what a
 * bot saves may have come off a page, and must not take the place of one that Halo vouches for.
 *
 * A skill is a folder with SKILL.md, as the Agent Skills format has it: front matter with a name and a
 * description, the body, and files beside it that the body names, read when they are needed. Or, as every
 * bot's skill was before, one .md file; SaveSkill still writes one, with the same front matter, so that a
 * bot can be exported as it always was.
 */

/** A value as YAML may quote it: SaveSkill writes JSON strings, people write single quotes. */
function unquote(value: string): string {
  if (/^".*"$/.test(value)) {
    try {
      return String(JSON.parse(value));
    } catch {
      /* not JSON after all: taken as written, without the quotes */
    }
  }
  return value.replace(/^(['"])(.*)\1$/, '$2');
}

/** On one line and no longer than it needs to be: a name and a description go into the bot's instructions. */
const oneLine = (text: string, most: number) => text.replace(/\s+/g, ' ').trim().slice(0, most).trimEnd();
const NAME_MOST = 60;
const DESCRIPTION_MOST = 1024;

/** Front matter, or the old `# name` and `> description` lines, and the body after it. */
export function parseSkill(raw: string, fallbackName: string): { name: string; description: string; body: string } {
  const text = raw.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
  const front = /^---\n([\s\S]*?)\n---\n?/.exec(text);
  if (front) {
    const fields: Record<string, string> = {};
    let key = '';
    for (const line of front[1]!.split('\n')) {
      const field = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line);
      if (field) {
        key = field[1]!.toLowerCase();
        // `>` and `|` start a value on the lines below; quotes round a value are not part of it.
        fields[key] = /^[>|][-+]?$/.test(field[2]!.trim()) ? '' : unquote(field[2]!.trim());
      } else if (key && /^\s+\S/.test(line)) {
        fields[key] = `${fields[key] ? `${fields[key]} ` : ''}${line.trim()}`;
      }
    }
    return { name: oneLine(fields.name || fallbackName, NAME_MOST), description: oneLine(fields.description ?? '', DESCRIPTION_MOST), body: text.slice(front[0].length).trim() };
  }
  // The name and the line about it are at the top. Further down, `#` and `>` are the recipe's own.
  const head = /^\s*#[ \t]+(.+)(?:\s*\n[ \t]*>[ \t]*(.*))?/.exec(text);
  return { name: oneLine(head?.[1] ?? fallbackName, NAME_MOST), description: oneLine(head?.[2] ?? '', DESCRIPTION_MOST), body: text.slice(head?.[0].length ?? 0).trim() };
}

const isFolder = (path: string) => {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
};

/** Every skill on one shelf: a folder with SKILL.md, or a .md file of the old kind. */
function shelf(dir: string, builtIn: boolean): Skill[] {
  if (!isFolder(dir)) return [];
  const found: Skill[] = [];
  for (const entry of readdirSync(dir).sort()) {
    const path = join(dir, entry);
    if (isFolder(path) && existsSync(join(path, 'SKILL.md'))) {
      const files = readdirSync(path, { recursive: true })
        .map((f) => String(f).replaceAll('\\', '/'))
        // The licence is there for people; offered to a small model, it is a file to go and read.
        .filter((f) => f !== 'SKILL.md' && !/^LICENSE(?:\.\w+)?$/i.test(f) && !isFolder(join(path, f)));
      found.push({ id: entry, ...parseSkill(readFileSync(join(path, 'SKILL.md'), 'utf8'), entry), updatedAt: 0, ...(builtIn ? { builtIn } : {}), files });
    } else if (!builtIn && entry.endsWith('.md') && !isFolder(path)) {
      const id = entry.replace(/\.md$/, '');
      found.push({ id, ...parseSkill(readFileSync(path, 'utf8'), id), updatedAt: 0 });
    }
  }
  return found;
}

const CHOOSE_MOST_MS = 30_000;

/**
 * Which skill a request is for, asked of the model on its own, with nothing else in front of it.
 *
 * A small model told in its prompt to read the skill that fits does not: Gemma 4 26B opened none in nine
 * jobs out of nine, and with the list put at the end of the request, two. The same model asked only this
 * was right nine times out of nine. So Halo asks, and opens the skill itself.
 */
export async function chooseSkill(provider: Settings['provider'], skills: Skill[], request: string, signal?: AbortSignal): Promise<Skill | undefined> {
  if (skills.length === 0 || !request.trim()) return undefined;
  // The answer is one number. A model still talking after this long has not got one, and the user is waiting.
  const limit = AbortSignal.timeout(CHOOSE_MOST_MS);
  const menu = skills.map((s, i) => `${i + 1}. ${s.name}: ${s.description.slice(0, 300)}`).join('\n');
  const answer = await complete(
    provider,
    [
      {
        role: 'user',
        content: `A user wrote to their assistant:\n"""${request.trim().slice(0, 4000).replaceAll('"""', '"')}"""\n\nWritten guides the assistant can open first:\n${menu}\n0. none of them is for this\n\nMost everyday messages need no guide. Answer with the number only.`,
      },
    ],
    signal ? AbortSignal.any([signal, limit]) : limit,
  );
  // A number and nothing else. A model that started to explain has not chosen, and "no 1" is not 1.
  const number = /^[\s*_`#"'([]*(\d{1,3})[\s*_`"'.:)\]]*$/.exec(answer)?.[1];
  return number ? skills[Number(number) - 1] : undefined;
}

export class SkillStore {
  private dir: string;
  private builtInDir?: string;

  /** `builtInDir` is the app's own `skills/` folder; without one a bot has only the skills it wrote. */
  constructor(store: Store, agentId: string, builtInDir?: string) {
    this.dir = join(store.agentDir(agentId), 'skills');
    this.builtInDir = builtInDir;
    mkdirSync(this.dir, { recursive: true });
  }

  private slug(name: string): string {
    // Letters of any alphabet: with Latin ones only, every Ukrainian skill was called "skill" and each
    // new one replaced the last.
    return name.trim().toLowerCase().normalize('NFC').replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '').slice(0, 60) || 'skill';
  }

  /** The bot's own first, then the ones that come with Halo. One of its own by the name of one of Halo's is left out. */
  list(): Skill[] {
    const shipped = this.builtInDir ? shelf(this.builtInDir, true) : [];
    const taken = new Set(shipped.flatMap((s) => [s.id, this.slug(s.name)]));
    return [...shelf(this.dir, false).filter((s) => !taken.has(this.slug(s.id)) && !taken.has(this.slug(s.name))), ...shipped];
  }

  read(nameOrId: string): Skill | undefined {
    const key = this.slug(nameOrId);
    return this.list().find((s) => s.id === key || this.slug(s.id) === key || this.slug(s.name) === key);
  }

  /**
   * A file a skill names, beside its SKILL.md. Only inside that skill's folder, and only as text: the
   * name comes from a model that may have read a page telling it to ask for something else.
   */
  readFile(nameOrId: string, file: string): { text: string } | { error: string } {
    const skill = this.read(nameOrId);
    if (!skill) return { error: 'No skill by that name.' };
    const base = skill.builtIn ? join(this.builtInDir!, skill.id) : join(this.dir, skill.id);
    if (!isFolder(base)) return { error: `${skill.name} is one file and has nothing beside it.` };
    const path = join(base, file);
    // One of the files that were listed, and really there: a link in the folder may lead anywhere.
    if (!skill.files?.includes(file.replaceAll('\\', '/').replace(/^\.\//, '')) || !isInside(realpathSync.native(base), realpathSync.native(path))) {
      return { error: `${skill.name} has no file ${file}. It has: ${skill.files?.join(', ') || 'nothing but SKILL.md'}.` };
    }
    const bytes = readFileSync(path);
    if (bytes.includes(0)) return { error: `${file} is not text.` };
    return { text: bytes.toString('utf8') };
  }

  write(name: string, description: string, body: string): Skill {
    const id = this.slug(name);
    const skill = { id, name: oneLine(name, NAME_MOST), description: oneLine(description, DESCRIPTION_MOST), body: body.trim(), updatedAt: Date.now() };
    // A skill that is a folder already stays one, or there would be two by that name.
    const folder = join(this.dir, id);
    writeFileSafe(
      existsSync(join(folder, 'SKILL.md')) ? join(folder, 'SKILL.md') : join(this.dir, `${id}.md`),
      `---\nname: ${JSON.stringify(skill.name)}\ndescription: ${JSON.stringify(skill.description)}\n---\n\n${skill.body}\n`,
    );
    return skill;
  }

  /** Only a bot's own. The ones that come with Halo are the same for every bot and stay. */
  delete(nameOrId: string): boolean {
    const skill = this.read(nameOrId);
    if (!skill || skill.builtIn) return false;
    const folder = join(this.dir, skill.id);
    rmSync(isFolder(folder) ? folder : join(this.dir, `${skill.id}.md`), { recursive: true, force: true });
    return true;
  }
}
