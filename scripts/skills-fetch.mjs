/**
 * The skills that come with Halo, taken from where they were written, at the commit they were read at.
 *
 *   node scripts/skills-fetch.mjs            fetch every skill skills/SOURCES.json names, and its licence
 *   node scripts/skills-fetch.mjs --check    fetch nothing: say whether what is in skills/ is what was fetched
 *
 * A skill is text that goes into a model's instructions, so it is taken at a pinned commit and never at a
 * branch, with the licence of the repository beside it, and the hash of every file recorded. A change on
 * GitHub changes nothing here until somebody moves the commit, reads the difference, and fetches again.
 * host/skills.test.ts holds every file in skills/ to these hashes.
 *
 * Skills Halo wrote itself are in SOURCES.json as { "source": "halo" }: not fetched, and not held to a hash.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const ROOT = 'skills';
const SOURCES = join(ROOT, 'SOURCES.json');
const sources = JSON.parse(readFileSync(SOURCES, 'utf8'));
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const checkOnly = process.argv.includes('--check');

async function get(url) {
  const headers = { 'User-Agent': 'halo-bot-skills' };
  // A token only raises GitHub's rate limit for the tree listing; raw files need none.
  if (process.env.GITHUB_TOKEN && url.startsWith('https://api.github.com/')) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const res = await fetch(url, { headers });
  if (!res.ok) throw new Error(`${res.status} for ${url}`);
  return Buffer.from(await res.arrayBuffer());
}

let problems = 0;
const problem = (what) => {
  console.log(`  ${what}`);
  problems += 1;
};
if (checkOnly) {
  for (const entry of readdirSync(ROOT, { withFileTypes: true })) if (entry.isDirectory() && !sources[entry.name]) problem(`NOT LISTED  ${entry.name}`);
}
for (const [name, source] of Object.entries(sources)) {
  if (source.source === 'halo') continue;
  const dir = join(ROOT, name);
  if (checkOnly) {
    for (const [file, hash] of Object.entries(source.files ?? {})) {
      const path = join(dir, file);
      if (!existsSync(path) || sha(readFileSync(path)) !== hash) problem(`CHANGED  ${name}/${file}`);
    }
    const there = existsSync(dir) ? readdirSync(dir, { recursive: true, withFileTypes: true }).filter((f) => !f.isDirectory()) : [];
    for (const f of there) {
      const file = join(f.parentPath, f.name).slice(dir.length + 1).replaceAll('\\', '/');
      if (!source.files?.[file]) problem(`NOT LISTED  ${name}/${file}`);
    }
    continue;
  }
  if (!/^[0-9a-f]{40}$/.test(source.commit)) throw new Error(`${name}: a commit is 40 hex characters, not ${source.commit}`);
  const tree = JSON.parse(await get(`https://api.github.com/repos/${source.repo}/git/trees/${source.commit}?recursive=1`));
  if (tree.truncated) throw new Error(`${name}: GitHub cut the list of files of ${source.repo} short, and a file may be missing`);
  const prefix = `${source.path.replace(/\/$/, '')}/`;
  const wanted = tree.tree.filter((item) => item.type === 'blob' && item.path.startsWith(prefix) && !(source.skip ?? []).some((skip) => item.path.slice(prefix.length).startsWith(skip)));
  if (!wanted.some((item) => item.path === `${prefix}SKILL.md`)) throw new Error(`${name}: no SKILL.md under ${source.path} at ${source.commit}`);
  rmSync(dir, { recursive: true, force: true });
  const files = {};
  for (const item of wanted) {
    const bytes = await get(`https://raw.githubusercontent.com/${source.repo}/${source.commit}/${item.path}`);
    const file = item.path.slice(prefix.length);
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), bytes);
    files[file] = sha(bytes);
  }
  // The licence the repository gives, when the skill's folder does not carry its own.
  if (source.licenseFile && !files[source.licenseFile.split('/').pop()]) {
    const bytes = await get(`https://raw.githubusercontent.com/${source.repo}/${source.commit}/${source.licenseFile}`);
    writeFileSync(join(dir, 'LICENSE'), bytes);
    files.LICENSE = sha(bytes);
  }
  source.files = Object.fromEntries(Object.entries(files).sort());
  console.log(`  ${name}: ${Object.keys(files).length} files from ${source.repo}@${source.commit.slice(0, 7)}`);
}
if (checkOnly) {
  console.log(problems ? `${problems} difference(s) from what was fetched.` : 'Every fetched skill is as it was fetched.');
  process.exit(problems ? 1 : 0);
}
writeFileSync(SOURCES, `${JSON.stringify(sources, null, 2)}\n`);
