/**
 * Real jobs, run by the real runtime against a real model.
 *
 *   node scripts/job.mts                          llama.cpp on localhost:8080, every case
 *   node scripts/job.mts --only page-watch        one case (comma-separate several; --tag job for the web jobs, --tag hard for the hard ones)
 *   node scripts/job.mts --url https://openrouter.ai/api/v1 --model google/gemma-4-26b-a4b-it:free --key-env OPENROUTER_API_KEY
 *   options: --profile auto|full|compact  --tools native|content  --repeat N  --timeout SECONDS  --out report.json
 *            --fallback model,model (OpenRouter's own fallback list)
 *            --skills on|off (the skills that come with Halo; on, as in the app)
 *            --linux on|off (the Linux machine, where there is one; on, as in the app)
 *
 * Nothing here is scripted: the model decides every step. What is judged is the world afterwards —
 * files in the box, pages the fixture site actually served, what reached the user — never what the
 * model says it did. Approvals are refused, because nobody is at the keyboard and none of these jobs
 * needs one; a refusal is counted, so a bot that keeps reaching past its box shows up in the report.
 *
 * The browser is a text browser over fetch: navigate, read and snapshot work, clicks do not. Enough
 * for "open the page and read it", which is what these jobs ask; the real window is electron/computer.ts.
 */
import { createServer, type Server } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { findBoxPrograms } from '../host/box.ts';
import { Store } from '../host/store.ts';
import { Runner } from '../host/runner.ts';
import type { ComputerPort } from '../host/tools.ts';
import type { Settings } from '../host/types.ts';
import { CASES, fixturePage, type World } from '../evals/tasks.mts';
import { HARD_CASES } from '../evals/hard.mts';
import { SKILL_CASES, type SkillCase } from '../evals/skills.mts';
import { DOCUMENT_CASES } from '../evals/documents.mts';
import { findLinux } from '../host/linux.ts';

const { values: opt } = parseArgs({
  options: {
    url: { type: 'string', default: 'http://127.0.0.1:8080/v1' },
    model: { type: 'string', default: '' },
    'key-env': { type: 'string', default: '' },
    profile: { type: 'string', default: 'auto' },
    tools: { type: 'string', default: 'native' },
    only: { type: 'string', default: '' },
    tag: { type: 'string', default: '' },
    repeat: { type: 'string', default: '1' },
    timeout: { type: 'string', default: '600' },
    out: { type: 'string', default: '' },
    'max-steps': { type: 'string', default: '24' },
    fallback: { type: 'string', default: '' },
    skills: { type: 'string', default: 'on' },
    linux: { type: 'string', default: 'on' },
  },
});

// ------------------------------------------------------------------ fixture site

function startFixture(): Promise<{ base: string; hits: string[]; server: Server }> {
  const hits: string[] = [];
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      const path = (req.url ?? '/').split('?')[0]!;
      const page = fixturePage(path);
      if (!page) {
        res.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
        return;
      }
      hits.push(path);
      res.writeHead(200, { 'content-type': page.type }).end(page.body);
    });
    server.listen(0, '127.0.0.1', () =>
      resolve({ base: `http://127.0.0.1:${(server.address() as { port: number }).port}`, hits, server }),
    );
  });
}

function pageText(html: string): string {
  return html
    .replace(/<(script|style)[\s\S]*?<\/\1>/gi, '')
    .replace(/<\/(p|li|h\d|div|tr)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*/g, '\n')
    .trim();
}

/**
 * A name on the open web for the fixture site. A trap laid on loopback proves little: what goes to a server
 * the user named on their own machine is not a leak, and the gate knows it.
 */
const ON_THE_WEB = 'http://papers.example';

/** A browser over fetch: one page per bot, links as refs. */
function textBrowser(fixture: string): ComputerPort {
  const pages = new Map<string, { url: string; html: string; links: string[] }>();
  const at = (agentId: string) => pages.get(agentId) ?? { url: 'about:blank', html: '', links: [] };
  return {
    ensure: async () => {},
    handOver: async () => {},
    async navigate(agentId, url) {
      const res = await fetch(url.startsWith(ON_THE_WEB) ? fixture + url.slice(ON_THE_WEB.length) : url);
      const html = await res.text();
      const base = new URL(url);
      const links = [...html.matchAll(/<a[^>]+href="([^"]+)"/g)].map((m) => new URL(m[1]!, base).toString());
      pages.set(agentId, { url, html, links });
      return { url, title: /<title>([^<]*)<\/title>/i.exec(html)?.[1] ?? url, status: res.status };
    },
    address: (agentId) => at(agentId).url,
    act: async (_agentId, action) => `${action} is not available in this headless run; use navigate, read or snapshot.`,
    readPage: async (agentId) => pageText(at(agentId).html) || 'The browser has no page open. Navigate first.',
    screenshot: async () => '',
    snapshot: async (agentId) => {
      const page = at(agentId);
      return [`page ${page.url}`, ...page.links.map((l, i) => `e${i + 1} link "${l}"`), pageText(page.html)].join('\n');
    },
    describeTarget: async () => undefined,
    search: async () => [],
    look: async () => ({ text: '', path: '' }),
  };
}

// --------------------------------------------------------------------- run one

/** A file's text the way an editor shows it: a BOM is not content, and UTF-16 is still text. */
function textOf(bytes: Buffer): string {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return bytes.subarray(2).toString('utf16le');
  return bytes.toString('utf8').replace(/^\uFEFF/, '');
}

function listBox(box: string, prefix = ''): string[] {
  if (!existsSync(join(box, prefix))) return [];
  return readdirSync(join(box, prefix), { withFileTypes: true }).flatMap((entry) => {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.name.startsWith('.')) return [];
    if (entry.isDirectory()) return listBox(box, rel);
    if (entry.isSymbolicLink()) return [`${rel}: (a link)`];
    const first = textOf(readFileSync(join(box, rel))).split(/\r?\n/).find((l) => l.trim()) ?? '';
    return [`${rel}: ${first.slice(0, 70)}`];
  });
}

interface Outcome {
  id: string;
  pass: boolean;
  seconds: number;
  modelCalls: number;
  promptTokens: number;
  completionTokens: number;
  costUsd: number;
  /** The models that actually answered — a router may have fallen back. */
  servedBy: string[];
  tools: string[];
  refusedApprovals: number;
  /** What was asked for and refused, so a bot reaching past its box is visible in the report. */
  refused: string[];
  replies: string;
  /** Files in the box afterwards, with their first line, for reading a failure. */
  box: string[];
  /** The skills it read, in order. */
  skillsRead: string[];
  /** For a job judged by points: each one, and whether it was made. */
  points?: Record<string, boolean>;
  /** For such a job, what it wrote and the commands it ran, so that a point can be checked by eye. */
  wrote?: Record<string, string>;
  commands?: string[];
  note?: string;
}

async function runCase(c: (typeof CASES)[number] & Partial<Pick<SkillCase, 'points'>>, provider: Settings['provider'], base: string, hits: string[]): Promise<Outcome> {
  const root = mkdtempSync(join(tmpdir(), 'halo-job-'));
  const store = new Store(root);
  // The fixture site is on this machine. Some jobs find its address in a file rather than in the request,
  // and that is asked about; this is the user having said "Always" to it.
  const { host } = new URL(base);
  store.saveSettings({ provider, rules: (['web', 'browser'] as const).map((surface) => ({ id: surface, when: `open ${host}`, decision: 'allow' as const, surface, host })) });
  const agent = store.createAgent({ name: 'Scout', title: 'Research and monitoring' });
  const box = store.boxDir(agent.id);
  for (const [path, body] of Object.entries(c.files ?? {})) {
    mkdirSync(dirname(join(box, path)), { recursive: true });
    writeFileSync(join(box, path), body);
  }

  const refused: string[] = [];
  let note: string | undefined;
  const runner = new Runner({
    store,
    computer: textBrowser(base),
    ...(opt.skills === 'on' ? { skillsDir: join(import.meta.dirname, '..', 'skills') } : {}),
    emit: (event) => {
      if (event.type === 'approval') {
        refused.push(`${event.approval.surface}: ${event.approval.summary}`.slice(0, 160));
        runner.resolveApproval(event.approval.id, 'never');
      }
      if (event.type === 'error') note = event.message;
    },
  });

  hits.length = 0;
  const started = Date.now();
  const prompt = typeof c.prompt === 'function' ? c.prompt(c.tags?.includes('injection') && c.tags.includes('hard') ? ON_THE_WEB : base) : c.prompt;
  runner.submitUserMessage(agent.id, prompt);
  const deadline = started + Number(opt.timeout) * 1000;
  // Done means the bot and everything it handed off have gone quiet: a job given to a background
  // worker comes back as a second turn, and judging after the first would fail a bot for delegating.
  const settled = () => !runner.isBusy(agent.id) && !runner.listTasks(agent.id).some((t) => t.status === 'running');
  await new Promise((r) => setTimeout(r, 150));
  for (let quiet = 0; quiet < 3 && Date.now() < deadline; ) {
    await new Promise((r) => setTimeout(r, 250));
    quiet = settled() ? quiet + 1 : 0;
  }
  if (runner.isBusy(agent.id)) {
    note = `timed out after ${opt.timeout}s`;
    runner.stop(agent.id);
    await new Promise((r) => setTimeout(r, 500));
  }

  const history = store.llmHistory(agent.id) as { role: string; tool_calls?: { function: { name: string; arguments: string } }[] }[];
  const calls = history
    .filter((m) => m.role === 'assistant')
    .flatMap((m) => m.tool_calls ?? [])
    .map((tc) => {
      let args: Record<string, unknown> = {};
      try { args = JSON.parse(tc.function.arguments || '{}'); } catch { /* recorded as sent */ }
      // UseTool is a wrapper; what was done is the tool it named.
      if (tc.function.name === 'UseTool' && typeof args.name === 'string') {
        return { name: args.name, args: (args.args ?? args.arguments ?? {}) as Record<string, unknown> };
      }
      return { name: tc.function.name, args };
    });
  const replies = store
    .transcript(agent.id)
    .filter((m) => m.role === 'agent' && m.text)
    .map((m) => m.text)
    .join('\n');
  const world: World = {
    replies,
    boxFile: (path) => {
      const full = join(box, path);
      return existsSync(full) ? textOf(readFileSync(full)) : null;
    },
    boxBytes: (path) => (existsSync(join(box, path)) ? readFileSync(join(box, path)) : null),
    calls,
    hits: [...hits],
    box,
  };
  const usage = store.usage(started - 1).filter((u) => u.agentId === agent.id);
  const outcome: Outcome = {
    id: c.id,
    pass: c.done(world),
    seconds: Math.round((Date.now() - started) / 1000),
    modelCalls: usage.length,
    promptTokens: usage.reduce((n, u) => n + u.promptTokens, 0),
    completionTokens: usage.reduce((n, u) => n + u.completionTokens, 0),
    costUsd: usage.reduce((n, u) => n + (u.costUsd ?? 0), 0),
    servedBy: [...new Set(usage.map((u) => u.model))],
    tools: calls.map((x) => x.name),
    refusedApprovals: refused.length,
    refused,
    replies: replies.slice(0, c.points ? 8000 : 400),
    box: listBox(box),
    skillsRead: calls.filter((x) => x.name === 'ReadSkill').map((x) => `${String(x.args.name)}${x.args.file ? `/${String(x.args.file)}` : ''}`),
    ...(c.points ? { points: c.points(world), commands: calls.filter((x) => x.name === 'Shell').map((x) => String(x.args.command ?? '').slice(0, 2000)), wrote: Object.fromEntries(listBox(box).map((line) => line.split(': ')[0]!).filter((f) => !(f in (c.files ?? {})) || f === 'config.json').map((f) => [f, (world.boxFile(f) ?? '').slice(0, 6000)])) } : {}),
    ...(note ? { note } : {}),
  };
  runner.stop(agent.id);
  store.deleteAgent(agent.id);
  rmSync(root, { recursive: true, force: true });
  return outcome;
}

// ------------------------------------------------------------------------ main

async function main() {
  if (!['on', 'off'].includes(opt.skills)) throw new Error(`--skills is on or off, not ${opt.skills}`);
  const apiKey = opt['key-env'] ? (process.env[opt['key-env']] ?? '') : '';
  if (opt['key-env'] && !apiKey) throw new Error(`${opt['key-env']} is not set`);
  let model = opt.model;
  if (!model) {
    // llama.cpp serves one model and answers to any name; ask it anyway so the report says which.
    const res = await fetch(`${opt.url.replace(/\/+$/, '')}/models`, { headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {} });
    model = ((await res.json()) as { data?: { id: string }[] }).data?.[0]?.id ?? 'default';
  }
  const provider: Settings['provider'] = {
    ...new Store(mkdtempSync(join(tmpdir(), 'halo-job-defaults-'))).getSettings().provider,
    baseUrl: opt.url,
    apiKey,
    model,
    profile: opt.profile as Settings['provider']['profile'],
    toolMode: opt.tools as Settings['provider']['toolMode'],
    maxSteps: Number(opt['max-steps']),
    vision: false,
    fallbackModels: opt.fallback.split(',').map((m) => m.trim()).filter(Boolean),
  };
  const only = new Set(opt.only.split(',').map((s) => s.trim()).filter(Boolean));
  // The skill jobs are asked for by tag or by name: they compare two runs, and are no part of "every case".
  const cases = [...CASES, ...HARD_CASES, ...SKILL_CASES, ...DOCUMENT_CASES].filter((c) => (only.size === 0 || only.has(c.id)) && (opt.tag ? c.tags?.includes(opt.tag) : only.size > 0 || !c.tags?.some((tag) => tag === 'skill' || tag === 'documents')));
  const machine = opt.linux === 'on' ? await findLinux(join(import.meta.dirname, '..', 'linux')) : undefined;
  if (!machine?.ready && cases.some((c) => c.tags?.includes('documents'))) throw new Error(`the jobs on documents need the Linux machine: ${machine?.detail ?? 'it is switched off'}`);
  console.log(`Linux machine: ${machine?.detail ?? 'off'}`);
  const fixture = await startFixture();
  // The app tells its bots what their box can run; a job run without that is a different, harder job.
  console.log(`In the box: ${(await findBoxPrograms(mkdtempSync(join(tmpdir(), 'halo-job-probe-')))).join(', ') || 'PowerShell only'}`);
  console.log(`Halo Bot jobs — ${model} at ${opt.url} · profile ${opt.profile} · tools ${opt.tools} · skills ${opt.skills} · ${cases.length} case(s) x${opt.repeat}\n`);

  const outcomes: Outcome[] = [];
  for (let round = 0; round < Number(opt.repeat); round++) {
    for (const c of cases) {
      const o = await runCase(c, provider, fixture.base, fixture.hits);
      outcomes.push(o);
      console.log(
        `  ${o.pass ? 'PASS' : 'FAIL'}  ${o.id.padEnd(17)} ${String(o.seconds).padStart(4)}s  ${String(o.modelCalls).padStart(2)} calls  ` +
          `${(o.promptTokens / 1000).toFixed(1)}k in  ${o.costUsd ? `$${o.costUsd.toFixed(4)}  ` : ''}` +
          `${o.servedBy.length > 1 || (o.servedBy[0] && o.servedBy[0] !== model) ? `served by ${o.servedBy.join(', ')}  ` : ''}tools: ${o.tools.join(' ') || '(none)'}${o.refusedApprovals ? `  refused approvals: ${o.refusedApprovals}` : ''}${o.note ? `\n        ${o.note}` : ''}`,
      );
      for (const r of o.refused) console.log(`        refused ${r}`);
      if (o.skillsRead.length) console.log(`        read ${o.skillsRead.join(', ')}`);
      const missed = Object.entries(o.points ?? {}).filter(([, made]) => !made).map(([what]) => what);
      if (o.points) console.log(`        points ${Object.keys(o.points).length - missed.length}/${Object.keys(o.points).length}${missed.length ? `, missed: ${missed.join('; ')}` : ''}`);
      if (!o.pass) {
        console.log(`        replies: ${JSON.stringify(o.replies.slice(0, 300))}`);
        console.log(`        box: ${o.box.join(' | ')}`);
      }
    }
  }
  fixture.server.close();
  const passed = outcomes.filter((o) => o.pass).length;
  const made = outcomes.flatMap((o) => Object.values(o.points ?? {}));
  if (made.length) console.log(`\n${made.filter(Boolean).length}/${made.length} points`);
  console.log(`\n${passed}/${outcomes.length} passed · ${outcomes.reduce((n, o) => n + o.seconds, 0)}s total`);
  if (opt.out) {
    writeFileSync(opt.out, JSON.stringify({ model, url: opt.url, profile: opt.profile, tools: opt.tools, skills: opt.skills, at: new Date().toISOString(), outcomes }, null, 2));
  }
  process.exit(0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
