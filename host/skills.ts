import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { writeFileSafe } from './files.ts';
import type { Store } from './store.ts';
import type { Skill } from './types.ts';

/**
 * Skills are reusable recipes ("use this when …"), separate from routines:
 * a routine fires on a schedule, a skill is looked up when it applies.
 */
export class SkillStore {
  private dir: string;

  constructor(store: Store, agentId: string) {
    this.dir = join(store.agentDir(agentId), 'skills');
    mkdirSync(this.dir, { recursive: true });
  }

  private slug(name: string): string {
    // Letters of any alphabet: with Latin ones only, every Ukrainian skill was called "skill" and each
    // new one replaced the last.
    return name.trim().toLowerCase().normalize('NFC').replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '').slice(0, 60) || 'skill';
  }

  list(): Skill[] {
    if (!existsSync(this.dir)) return [];
    return readdirSync(this.dir)
      .filter((f) => f.endsWith('.md'))
      .map((file) => {
        const raw = readFileSync(join(this.dir, file), 'utf8');
        // The name and the line about it are at the top. Further down, `#` and `>` are the recipe's own.
        const head = /^\s*#[ \t]+(.+)(?:\s*\n[ \t]*>[ \t]*(.*))?/.exec(raw);
        const name = head?.[1]?.trim() ?? file.replace(/\.md$/, '');
        const description = head?.[2]?.trim() ?? '';
        const body = raw.slice(head?.[0].length ?? 0).trim();
        return { id: file.replace(/\.md$/, ''), name, description, body, updatedAt: 0 };
      });
  }

  read(nameOrId: string): Skill | undefined {
    const key = this.slug(nameOrId);
    return this.list().find((s) => s.id === key || this.slug(s.name) === key);
  }

  write(name: string, description: string, body: string): Skill {
    const id = this.slug(name);
    const content = `# ${name.trim()}\n> ${description.trim()}\n\n${body.trim()}\n`;
    writeFileSafe(join(this.dir, `${id}.md`), content);
    return { id, name: name.trim(), description: description.trim(), body: body.trim(), updatedAt: Date.now() };
  }

  delete(nameOrId: string): boolean {
    const skill = this.read(nameOrId);
    if (!skill) return false;
    rmSync(join(this.dir, `${skill.id}.md`), { force: true });
    return true;
  }
}
