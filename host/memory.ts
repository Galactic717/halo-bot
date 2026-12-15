import { existsSync, mkdirSync, readFileSync, appendFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { complete, type ChatMessage } from './provider.ts';
import { readLines, writeFileSafe } from './files.ts';
import type { Store } from './store.ts';
import type { Settings } from './types.ts';

export type MemoryTier = 'profile' | 'log' | 'note';

export interface MemoryFact {
  tier: MemoryTier;
  text: string;
  createdAt: number;
}

const MAX_FACT_CHARS = 500;
const PROMPT_RECENT_LIMIT = 30;
const PROMPT_CHAR_BUDGET = 4000;
const PROFILE_LIMIT = 100;
const PROFILE_CHAR_BUDGET = 6000;
const HALF_LIFE_DAYS = 30;
const DAY_MS = 86_400_000;

const IMPORTANCE: Record<MemoryTier, number> = { profile: 1.5, log: 1, note: 0.5 };

/** Small talk is not worth a model call, let alone a memory. */
const TRIVIAL = new Set([
  'hi', 'hey', 'hello', 'yo', 'sup', 'thanks', 'thank you', 'ty', 'thx', 'ok', 'okay', 'k', 'kk',
  'cool', 'nice', 'great', 'awesome', 'perfect', 'yes', 'yep', 'yeah', 'no', 'nope', 'sure',
  'got it', 'gotcha', 'lol', 'haha', 'np', 'done', 'good', 'bye', 'ага', 'ок', 'добре', 'дякую',
]);

export function isMemorable(userMessage: string): boolean {
  const text = userMessage.trim();
  if (text.length === 0) return false;
  if (text.length > 40 || text.includes('?')) return true;
  const normalized = text.toLowerCase().replace(/[\s!.…,~)\]]+$/g, '').replace(/\s+/g, ' ');
  return !TRIVIAL.has(normalized);
}

/** One thing the user said and what came back, waiting to be read for anything worth keeping. */
export interface Exchange {
  user: string;
  assistant: string;
}

export class MemoryStore {
  private dir: string;
  private store: Store;
  private agentId: string;

  constructor(store: Store, agentId: string) {
    this.store = store;
    this.agentId = agentId;
    this.dir = join(store.agentDir(agentId), 'memory');
    mkdirSync(join(this.dir, 'log'), { recursive: true });
    this.migrateLegacyFile();
  }

  private profilePath() { return join(this.dir, 'profile.md'); }
  private logPath() { return join(this.dir, 'log', 'facts.jsonl'); }

  /**
   * Older builds kept a single `memory.md` next to the agent, which nothing ever read back into
   * the prompt. Anything a user typed there is folded in once, then the file goes away.
   */
  private migrateLegacyFile() {
    const legacy = join(this.store.agentDir(this.agentId), 'memory.md');
    if (!existsSync(legacy)) return;
    try {
      for (const raw of readFileSync(legacy, 'utf8').split('\n')) {
        const line = raw.replace(/^\s*[-*]\s+/, '').trim();
        if (!line || line.startsWith('#')) continue;
        this.add('log', line.replace(/^\(\d{4}-\d{2}-\d{2}\)\s*/, ''));
      }
      rmSync(legacy, { force: true });
    } catch { /* leave the file alone rather than lose it */ }
  }

  list(): MemoryFact[] {
    const out: MemoryFact[] = [];
    if (existsSync(this.profilePath())) {
      for (const line of readFileSync(this.profilePath(), 'utf8').split('\n')) {
        const m = /^- \((\d{4}-\d{2}-\d{2})\) (.+)$/.exec(line.trim());
        if (m) out.push({ tier: 'profile', text: m[2]!, createdAt: Date.parse(m[1]!) });
      }
    }
    for (const fact of readLines<MemoryFact>(this.logPath())) if (fact.text) out.push(fact);
    return out;
  }

  add(tier: MemoryTier, text: string, now = Date.now()) {
    const clean = text.trim().slice(0, MAX_FACT_CHARS);
    if (!clean) return;
    // Memory extraction runs after the turn, and the bot can be deleted in between. Writing then would
    // either throw (the folder is gone) or bring a deleted bot's memory back from the dead.
    if (!existsSync(join(this.dir, 'log'))) return;
    const existing = this.list();
    if (existing.some((f) => f.text.toLowerCase() === clean.toLowerCase())) return;
    if (tier === 'profile') {
      this.writeProfile([...existing.filter((f) => f.tier === 'profile'), { tier, text: clean, createdAt: now }]);
      return;
    }
    appendFileSync(this.logPath(), `${JSON.stringify({ tier, text: clean, createdAt: now })}\n`, 'utf8');
  }

  private writeProfile(facts: MemoryFact[]) {
    const lines = facts.slice(-PROFILE_LIMIT).map((f) => `- (${new Date(f.createdAt).toISOString().slice(0, 10)}) ${f.text}`);
    writeFileSafe(this.profilePath(), `# Profile\n\n${lines.join('\n')}\n`);
  }

  private replaceAll(facts: MemoryFact[]) {
    this.writeProfile(facts.filter((f) => f.tier === 'profile'));
    writeFileSafe(this.logPath(), facts.filter((f) => f.tier !== 'profile').map((f) => `${JSON.stringify(f)}\n`).join(''));
  }

  private queuePath() { return join(this.dir, 'pending.jsonl'); }

  /** Sets an exchange aside to be read for memories once the bot is idle. On disk, so quitting loses none. */
  queue(exchange: Exchange) {
    if (!isMemorable(exchange.user) || !existsSync(this.dir)) return;
    appendFileSync(this.queuePath(), `${JSON.stringify({ user: exchange.user.slice(0, 4000), assistant: exchange.assistant.slice(0, 4000) })}\n`, 'utf8');
  }

  queued(): Exchange[] {
    return readLines<Exchange>(this.queuePath());
  }

  /** Takes the first `count` off the queue and leaves what came after them. */
  dequeue(count: number) {
    const rest = this.queued().slice(count);
    if (rest.length) writeFileSafe(this.queuePath(), rest.map((e) => `${JSON.stringify(e)}\n`).join(''));
    else rmSync(this.queuePath(), { force: true });
  }

  forget(text: string) {
    const target = text.trim().toLowerCase();
    this.replaceAll(this.list().filter((f) => f.text.toLowerCase() !== target));
  }

  /**
   * Importance decayed by a 30-day half-life: log2(importance * 2^(-age/halfLife)).
   * Written as a subtraction so the age term cannot dwarf importance the way a raw timestamp does.
   */
  private rank(fact: MemoryFact, now = Date.now()): number {
    const ageDays = Math.max(0, now - fact.createdAt) / DAY_MS;
    return Math.log2(IMPORTANCE[fact.tier]) - ageDays / HALF_LIFE_DAYS;
  }

  /** The whole memory as editable text — one `tier: fact` per line. What Settings shows and export carries. */
  exportText(): string {
    const lines = this.list().map((f) => `${f.tier}: ${f.text}`);
    return lines.length ? `${lines.join('\n')}\n` : '';
  }

  /**
   * Replaces the whole memory from the text form. Unknown lines are kept as log facts, and a fact that
   * was there before keeps the day it was learned: editing one line used to make everything look new.
   */
  importText(text: string) {
    const learned = new Map(this.list().map((f) => [f.text.toLowerCase(), f.createdAt]));
    const facts = new Map<string, MemoryFact>();
    for (const raw of text.split('\n')) {
      const line = raw.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '').trim();
      if (!line || line.startsWith('#')) continue;
      const m = /^(profile|log|note)\s*:\s*(.+)$/i.exec(line);
      const fact = (m ? m[2]! : line.replace(/^\(\d{4}-\d{2}-\d{2}\)\s*/, '')).trim().slice(0, MAX_FACT_CHARS);
      const key = fact.toLowerCase();
      if (fact && !facts.has(key)) facts.set(key, { tier: (m ? m[1]!.toLowerCase() : 'log') as MemoryTier, text: fact, createdAt: learned.get(key) ?? Date.now() });
    }
    this.replaceAll([...facts.values()]);
  }

  render(): string {
    const all = this.list();
    if (all.length === 0) return '';
    const now = Date.now();
    const profile = all.filter((f) => f.tier === 'profile');
    const rest = all.filter((f) => f.tier !== 'profile').sort((a, b) => this.rank(b, now) - this.rank(a, now));

    const lines = [
      'Memory: durable facts you have learned about the user and their world.',
      'This is the recent part. SearchMemory finds older facts and anything said in this chat before.',
    ];
    if (profile.length > 0) {
      // A hundred facts of five hundred characters would be most of a small model's window. The newest
      // ones stay, in the order they were learned.
      let room = PROFILE_CHAR_BUDGET;
      const shown = profile.filter((_, i) => (room -= profile.at(-1 - i)!.text.length) >= 0 || i === 0).length;
      if (shown < profile.length) lines.push('', `(${profile.length - shown} older facts about the user; SearchMemory finds them.)`);
      lines.push('', 'About the user:');
      for (const f of profile.slice(-shown)) lines.push(factLine(f));
    }
    if (rest.length > 0) {
      lines.push('', 'Recently:');
      let budget = PROMPT_CHAR_BUDGET;
      let shown = 0;
      for (const f of rest.slice(0, PROMPT_RECENT_LIMIT)) {
        const line = factLine(f);
        if (shown > 0 && line.length > budget) break;
        lines.push(line);
        budget -= line.length;
        shown += 1;
      }
      const omitted = rest.length - shown;
      if (omitted > 0) lines.push(`(${omitted} more; SearchMemory finds them.)`);
    }
    return lines.join('\n');
  }
}

function factLine(fact: MemoryFact): string {
  return `- (learned ${new Date(fact.createdAt).toISOString().slice(0, 10)}) ${fact.text}`;
}

const EXTRACTION_SYSTEM = [
  'You maintain the long-term memory of a personal assistant. Read the latest exchange and decide what, if anything,',
  'is worth remembering for future, unrelated conversations.',
  '',
  'Tag each fact you keep with a category:',
  '- "profile": enduring facts about who the user is and how to work with them — name, role, location, languages,',
  '  lasting preferences and constraints, important people. Kept indefinitely.',
  '- "log": substantive history — ongoing projects, decisions, commitments, time-bound details.',
  '- "note": minor details that might help someday but are not worth keeping in mind every turn.',
  '',
  'Do NOT record one-off request mechanics, what the assistant did this turn, general knowledge, or anything already',
  'in the existing memory list.',
  '',
  'If the exchange contradicts an existing fact, output "remove: <the exact existing fact text>" and then add the',
  'corrected fact. Only remove facts that appear verbatim in the existing list.',
  '',
  'Write one fact per line: "profile: <fact>", "log: <fact>", "note: <fact>", or "remove: <existing fact>".',
  'Output exactly NONE (and nothing else) when there is nothing to add or remove.',
].join('\n');

const LINE = /^(profile|log|note|remove)\s*:\s*(.+)$/i;

/** More than this in one go and a small model starts mixing them up. */
export const EXCHANGES_AT_ONCE = 8;

/**
 * Reads what was said since last time for anything worth keeping. Throws when the model cannot be
 * reached, so the caller keeps the queue and tries again later.
 */
export async function extractMemories(provider: Settings['provider'], memory: MemoryStore, exchanges: Exchange[]): Promise<number> {
  if (exchanges.length === 0) return 0;
  const existing = memory.list().map((f) => f.text);
  const messages: ChatMessage[] = [
    { role: 'system', content: EXTRACTION_SYSTEM },
    {
      role: 'user',
      content: [
        'Existing memory:',
        // The newest facts are the ones a new exchange repeats or corrects.
        existing.length ? existing.slice(-120).map((t) => `- ${t}`).join('\n') : '(empty)',
        '',
        exchanges.length > 1 ? `The latest ${Math.min(exchanges.length, EXCHANGES_AT_ONCE)} exchanges, oldest first:` : 'Latest exchange:',
        ...exchanges.slice(-EXCHANGES_AT_ONCE).map((e) => `User: ${e.user.trim() || '(no message)'}\nAssistant: ${e.assistant.trim() || '(no message)'}\n`),
      ].join('\n'),
    },
  ];

  const trimmed = (await complete(provider, messages)).trim();
  if (!trimmed || trimmed.toUpperCase().startsWith('NONE')) return 0;

  let changes = 0;
  for (const rawLine of trimmed.split('\n')) {
    const line = rawLine.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '').trim();
    const m = LINE.exec(line);
    if (!m) continue;
    const kind = m[1]!.toLowerCase();
    const text = m[2]!.trim();
    if (!text) continue;
    if (kind === 'remove') memory.forget(text);
    else memory.add(kind as MemoryTier, text);
    changes += 1;
  }
  return changes;
}
