import { existsSync, mkdirSync, appendFileSync, readdirSync, rmSync, cpSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { Agent, Channel, Message, Routine, Settings, Todo, UsageRow } from './types.ts';
import { forgetBox } from './box.ts';
import { omit } from './omit.ts';
import { readJson, readLastLines, readLines, writeFileSafe, writeJson } from './files.ts';
import { log } from './log.ts';

// ponytail: flat JSON + JSONL transcripts. One user, a few thousand messages.
// Swap in SQLite only when a single agent's transcript stops fitting in memory.

export const DEFAULT_SETTINGS: Settings = {
  provider: {
    baseUrl: 'http://localhost:8080/v1',
    apiKey: '',
    model: '',
    toolMode: 'native',
    profile: 'auto',
    fallbackModels: [],
    maxSteps: 60,
    helperModel: '',
    contextBudget: 0,
    thinking: 'auto',
    vision: true,
    imageBaseUrl: '',
    imageModel: '',
  },
  theme: 'system',
  replyLanguage: 'match',
  timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
  localExecution: 'ask',
  autoReview: true,
  autoReviewMode: 'smart',
  policyMode: 'enforce',
  startAtLogin: false,
  onboarded: false,
  minimizeToTray: true,
  rules: [],
  webSearch: { enabled: true, endpoint: '' },
  n8n: { enabled: false, baseUrl: 'http://localhost:5678', apiKey: '' },
  telegram: { enabled: false, token: '' },
  localModels: { dir: '', autoStart: false, last: '' },
  plugins: [],
  sections: [],
};

/**
 * Encrypts the few fields worth protecting at rest. Supplied by the Electron layer, which has the
 * OS keychain; without one the settings file stays plain, exactly as before.
 */
export interface SecretCodec {
  encrypt(value: string): string;
  decrypt(value: string): string;
}

const SEALED = 'enc:v1:';

/** Conversations kept in memory. Everything is on disk, so eviction only costs a re-read. */
const TRANSCRIPT_CACHE_LIMIT = 12;
/** Tool cards tick several times a second, and every message touches its bot; both are written in batches. */
const FLUSH_DELAY_MS = 200;
/** Once this many lines of a transcript are corrections to earlier ones, the file is written afresh. */
const PATCHES_BEFORE_REWRITE = 400;

/** A correction to an earlier message, appended to the transcript instead of rewriting it. */
interface MessagePatch {
  patch: string;
  set: Partial<Message>;
}

export class Store {
  readonly root: string;
  private settings: Settings;
  private agents = new Map<string, Agent>();
  private routines = new Map<string, Routine>();
  private transcripts = new Map<string, Message[]>();
  private llm = new Map<string, Record<string, unknown>[]>();
  private channels = new Map<string, Channel>();
  /** Corrections not on disk yet, per conversation and message. */
  private patches = new Map<string, Map<string, Partial<Message>>>();
  private patchLines = new Map<string, number>();
  /** Bots and rooms whose last-activity time changed since it was last written. */
  private touched = new Set<string>();
  private channelsTouched = false;
  /** Sealed values this profile could not open, kept as they were so a bad moment does not erase a key. */
  private unopened = new Map<string, string>();
  private flushTimer: NodeJS.Timeout | null = null;
  private secrets: SecretCodec | undefined;

  // Plain fields, not parameter properties: node runs these files by stripping types, and it cannot strip those.
  constructor(root: string, secrets?: SecretCodec) {
    this.root = root;
    this.secrets = secrets;
    mkdirSync(this.agentsDir, { recursive: true });
    const stored = readJson<Partial<Settings>>(this.settingsPath, {});
    // Merged before anything looks inside, so a file from an older build, or one edited by hand, lacks
    // nothing the rest of this class counts on.
    this.settings = this.unseal({
      ...DEFAULT_SETTINGS,
      ...stored,
      provider: { ...DEFAULT_SETTINGS.provider, ...stored.provider },
      n8n: { ...DEFAULT_SETTINGS.n8n, ...stored.n8n },
      telegram: { ...DEFAULT_SETTINGS.telegram, ...stored.telegram },
      localModels: { ...DEFAULT_SETTINGS.localModels, ...stored.localModels },
      webSearch: { enabled: stored.webSearch?.enabled ?? true, endpoint: /duckduckgo\.com/.test(stored.webSearch?.endpoint ?? '') ? '' : (stored.webSearch?.endpoint ?? '') },
      rules: stored.rules ?? [],
      plugins: stored.plugins ?? [],
      sections: stored.sections ?? [],
    });
    // Seal on the first run that has a keychain, so a key written before this existed does not stay in the clear.
    if (this.secrets && existsSync(this.settingsPath)) writeJson(this.settingsPath, this.seal(this.settings));
    for (const r of readJson<Routine[]>(this.routinesPath, [])) this.routines.set(r.id, r);
    for (const c of readJson<Channel[]>(this.channelsPath, [])) this.channels.set(c.id, c);
    for (const id of this.listAgentIds()) {
      const a = readJson<Agent | null>(join(this.agentsDir, id, 'agent.json'), null);
      if (a) this.agents.set(a.id, { ...a, status: 'idle', ...this.unsealAgent(a) });
    }
  }

  get agentsDir() { return join(this.root, 'agents'); }
  private get settingsPath() { return join(this.root, 'settings.json'); }
  private get routinesPath() { return join(this.root, 'routines.json'); }
  private get channelsPath() { return join(this.root, 'channels.json'); }

  agentDir(id: string) { return join(this.agentsDir, id); }
  boxDir(id: string) { return join(this.agentDir(id), 'box'); }
  private transcriptPath(id: string) { return join(this.agentDir(id), 'transcript.jsonl'); }

  private listAgentIds(): string[] {
    if (!existsSync(this.agentsDir)) return [];
    return readdirSync(this.agentsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  }

  // ---- settings ----
  getSettings(): Settings { return this.settings; }
  saveSettings(next: Partial<Settings>): Settings {
    this.settings = {
      ...this.settings,
      ...next,
      provider: { ...this.settings.provider, ...(next.provider ?? {}) },
      n8n: { ...this.settings.n8n, ...(next.n8n ?? {}) },
      telegram: { ...this.settings.telegram, ...(next.telegram ?? {}) },
      localModels: { ...this.settings.localModels, ...(next.localModels ?? {}) },
    };
    writeJson(this.settingsPath, this.seal(this.settings));
    return this.settings;
  }

  private mapSecrets(settings: Settings, fn: (value: string, where: string) => string): Settings {
    if (!this.secrets) return settings;
    const mapAll = (values: Record<string, string>, where: string) =>
      Object.fromEntries(Object.entries(values).map(([k, v]) => [k, fn(v, `${where}.${k}`)]));
    return {
      ...settings,
      provider: { ...settings.provider, apiKey: fn(settings.provider.apiKey, 'provider') },
      n8n: { ...settings.n8n, apiKey: fn(settings.n8n.apiKey, 'n8n') },
      telegram: { ...settings.telegram, token: fn(settings.telegram.token, 'telegram') },
      plugins: settings.plugins.map((plugin) => ({
        ...plugin,
        ...(plugin.env ? { env: mapAll(plugin.env, `plugin.${plugin.id}`) } : {}),
        ...(plugin.headers ? { headers: mapAll(plugin.headers, `plugin.${plugin.id}.header`) } : {}),
      })),
    };
  }

  /** API keys and plugin credentials go to disk sealed; everything else stays readable. */
  private seal(settings: Settings): Settings {
    return this.mapSecrets(settings, (value, where) => {
      if (value.startsWith(SEALED)) return value;
      // Still unopened and nobody typed a new one: the sealed original goes back, not an empty string.
      if (!value) return this.unopened.get(where) ?? value;
      try {
        const sealed = `${SEALED}${this.secrets!.encrypt(value)}`;
        // Replaced: clearing the new one later must not bring the old one back.
        this.unopened.delete(where);
        return sealed;
      } catch {
        return value;
      }
    });
  }

  private unseal(settings: Settings): Settings {
    return this.mapSecrets(settings, (value, where) => {
      if (!value.startsWith(SEALED)) return value;
      try {
        return this.secrets!.decrypt(value.slice(SEALED.length));
      } catch {
        // Sealed on another machine or profile, or the keychain is not ready yet. It reads as empty, so
        // Settings asks for it again, and the sealed text stays on disk in case this was only a bad moment.
        this.unopened.set(where, value);
        log('warn', 'secret.unreadable', { where });
        return '';
      }
    });
  }

  // ---- agents ----
  listAgents(): Agent[] {
    return [...this.agents.values()].sort(
      (a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || b.lastActivityAt - a.lastActivityAt,
    );
  }

  /** A copy with the same profile, settings and skills but a fresh, empty history. */
  duplicateAgent(id: string): Agent | undefined {
    const source = this.agents.get(id);
    if (!source) return undefined;
    const copy = this.createAgent({
      name: `${source.name} copy`,
      title: source.title,
      description: source.description,
      avatar: source.avatar,
      notifications: source.notifications,
      ...(source.model ? { model: source.model } : {}),
      ...(source.localExecution ? { localExecution: source.localExecution } : {}),
      ...(source.allowedPaths ? { allowedPaths: [...source.allowedPaths] } : {}),
      ...(source.asksBeforeNewSites ? { asksBeforeNewSites: true } : {}),
      ...(source.allowedDomains ? { allowedDomains: [...source.allowedDomains] } : {}),
      ...(source.personaId ? { personaId: source.personaId } : {}),
      ...(source.persona ? { persona: source.persona } : {}),
    });
    try {
      cpSync(join(this.agentDir(id), 'skills'), join(this.agentDir(copy.id), 'skills'), { recursive: true });
    } catch { /* no skills to carry over */ }
    return copy;
  }
  getAgent(id: string): Agent | undefined { return this.agents.get(id); }

  createAgent(input: Partial<Agent> & { name: string }): Agent {
    const id = input.id ?? randomUUID();
    const agent: Agent = {
      id,
      name: input.name,
      title: input.title ?? '',
      description: input.description ?? '',
      avatar: input.avatar ?? { color: 'blue', face: 0 },
      notifications: input.notifications ?? true,
      createdAt: Date.now(),
      status: 'idle',
      lastActivityAt: Date.now(),
      // carried through so an imported or duplicated bot keeps its model and its permissions
      ...(input.model ? { model: input.model } : {}),
      ...(input.localExecution ? { localExecution: input.localExecution } : {}),
      ...(input.allowedPaths?.length ? { allowedPaths: [...input.allowedPaths] } : {}),
      ...(input.asksBeforeNewSites ? { asksBeforeNewSites: true } : {}),
      ...(input.allowedDomains?.length ? { allowedDomains: [...input.allowedDomains] } : {}),
      ...(input.endpoint ? { endpoint: input.endpoint } : {}),
      ...(input.endpointAuth ? { endpointAuth: input.endpointAuth } : {}),
      ...(input.personaId ? { personaId: input.personaId } : {}),
      ...(input.persona ? { persona: input.persona } : {}),
      ...(input.pinned ? { pinned: true } : {}),
      ...(input.hidden ? { hidden: true } : {}),
    };
    mkdirSync(this.boxDir(id), { recursive: true });
    this.agents.set(id, agent);
    this.persistAgent(agent);
    return agent;
  }

  updateAgent(id: string, patch: Partial<Agent>): Agent | undefined {
    const cur = this.agents.get(id);
    if (!cur) return undefined;
    const next = { ...cur, ...patch, id: cur.id };
    this.agents.set(id, next);
    // Status lives in memory only; a bot going from idle to working is not a change to its file.
    if (Object.keys(patch).some((key) => key !== 'status')) this.persistAgent(next);
    return next;
  }

  deleteAgent(id: string) {
    this.patches.delete(id);
    this.touched.delete(id);
    this.agents.delete(id);
    this.transcripts.delete(id);
    // Its model history too, including the per-room copies. A cached one left behind would be written
    // back out by the next append and recreate the folder this call is deleting.
    for (const key of [...this.llm.keys()]) if (key === id || key.endsWith(`#${id}`)) this.llm.delete(key);
    // Its side of every room it was in: the room stays, the bot's own copy of it does not.
    for (const channel of this.channels.values()) {
      rmSync(this.llmPath(channel.id, id), { force: true });
      channel.memberIds = channel.memberIds.filter((member) => member !== id);
    }
    this.saveChannels();
    for (const r of [...this.routines.values()]) if (r.agentId === id) this.routines.delete(r.id);
    this.saveRoutines();
    forgetBox(this.boxDir(id));
    // A command of its that was just stopped can hold the folder for a moment longer.
    rmSync(this.agentDir(id), { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  }

  private persistAgent(agent: Agent) {
    mkdirSync(this.agentDir(agent.id), { recursive: true });
    const rest = omit(agent, 'status');
    // The endpoint's Authorization header is a credential like any other: sealed before it reaches
    // disk, and re-sealed on every write so one written before a keychain existed does not stay clear.
    writeJson(join(this.agentDir(agent.id), 'agent.json'), { ...rest, ...this.sealAgent(rest) });
  }

  private sealAgent(agent: Partial<Agent>): Partial<Agent> {
    const value = agent.endpointAuth;
    if (!this.secrets || !value || value.startsWith(SEALED)) return {};
    try {
      return { endpointAuth: `${SEALED}${this.secrets.encrypt(value)}` };
    } catch {
      return {};
    }
  }

  private unsealAgent(agent: Partial<Agent>): Partial<Agent> {
    const value = agent.endpointAuth;
    if (!this.secrets || !value || !value.startsWith(SEALED)) return {};
    try {
      return { endpointAuth: this.secrets.decrypt(value.slice(SEALED.length)) };
    } catch {
      // Sealed on another machine or profile: unrecoverable, and an empty one asks to be re-entered.
      return { endpointAuth: '' };
    }
  }

  touchAgent(id: string) {
    const a = this.agents.get(id);
    if (!a) return;
    a.lastActivityAt = Date.now();
    this.touched.add(id);
    this.flushSoon();
  }

  // ---- transcript ----
  /** The messages in a transcript file, with the corrections appended after them applied. */
  private parseTranscript(path: string): { messages: Message[]; patchLines: number } {
    const messages: Message[] = [];
    const at = new Map<string, number>();
    let patchLines = 0;
    for (const line of readLines<Message | MessagePatch>(path)) {
      if ('patch' in line) {
        patchLines++;
        const i = at.get(line.patch);
        if (i !== undefined) messages[i] = { ...messages[i]!, ...line.set };
      } else {
        at.set(line.id, messages.length);
        messages.push(line);
      }
    }
    // Nothing is running in a file. What says so was cut short with the app, and would spin for good.
    messages.forEach((m, i) => {
      if (m.toolCalls?.some((c) => c.status === 'running')) messages[i] = { ...m, toolCalls: m.toolCalls.map((c) => (c.status === 'running' ? { ...c, status: 'error', error: 'Halo was closed before it finished.' } : c)) };
    });
    return { messages, patchLines };
  }

  transcript(agentId: string): Message[] {
    const cached = this.transcripts.get(agentId);
    if (cached) {
      // touch for LRU: re-inserting moves the key to the end of the Map's order
      this.transcripts.delete(agentId);
      this.transcripts.set(agentId, cached);
      return cached;
    }
    const { messages, patchLines } = this.parseTranscript(this.transcriptPath(agentId));
    this.transcripts.set(agentId, messages);
    this.patchLines.set(agentId, patchLines);
    this.evictTranscripts();
    return messages;
  }

  private evictTranscripts() {
    while (this.transcripts.size > TRANSCRIPT_CACHE_LIMIT) {
      const oldest = [...this.transcripts.keys()].find((id) => !this.patches.has(id));
      if (!oldest) return;
      this.transcripts.delete(oldest);
    }
  }

  /** The last `limit` messages, or the ones just before a message already shown. */
  page(conversationId: string, limit: number, before?: string): { messages: Message[]; more: boolean } {
    const all = this.transcript(conversationId);
    const found = before ? all.findIndex((m) => m.id === before) : -1;
    const end = found >= 0 ? found : all.length;
    const start = Math.max(0, end - limit);
    return { messages: all.slice(start, end), more: start > 0 };
  }

  /**
   * The last thing said in a conversation, for the list beside it. Read from the end of the file: the
   * list used to parse every conversation in full before the window showed anything.
   */
  lastMessage(conversationId: string): Message | undefined {
    const worthShowing = (m: Message) => Boolean(m.text.trim()) && !m.event;
    const open = this.transcripts.get(conversationId);
    if (open) return open.findLast(worthShowing);
    const path = this.transcriptPath(conversationId);
    for (const size of [32_768, 1_048_576]) {
      // A reply that was streamed is an empty message and then a correction with the words in it.
      const seen = new Map<string, Message>();
      for (const line of readLastLines<Message | MessagePatch>(path, size)) {
        if (!('patch' in line)) seen.set(line.id, line);
        else if (seen.has(line.patch)) seen.set(line.patch, { ...seen.get(line.patch)!, ...line.set });
      }
      const last = [...seen.values()].findLast(worthShowing);
      if (last) return last;
    }
    return undefined;
  }

  /** A bot still finishing in a room that was deleted must not bring its folder back. */
  private exists(conversationId: string) {
    return this.agents.has(conversationId) || this.channels.has(conversationId);
  }

  appendMessage(msg: Message): Message {
    if (!this.exists(msg.agentId)) return msg;
    const list = this.transcript(msg.agentId);
    list.push(msg);
    mkdirSync(this.agentDir(msg.agentId), { recursive: true });
    appendFileSync(this.transcriptPath(msg.agentId), `${JSON.stringify(msg)}\n`, 'utf8');
    if (this.agents.has(msg.agentId)) this.touchAgent(msg.agentId);
    else if (this.channels.has(msg.agentId)) this.touchChannel(msg.agentId);
    return msg;
  }

  /**
   * Corrects a message that is already in the transcript: a tool card that finished, a reaction.
   *
   * The correction is appended, in batches, rather than the file rewritten: a running tool card ticks
   * several times a second, and rewriting months of conversation for each tick is both the slowest
   * thing this app did and the moment a crash could cost all of it.
   */
  updateMessage(agentId: string, messageId: string, patch: Partial<Message>) {
    if (!this.exists(agentId)) return;
    const list = this.transcript(agentId);
    const i = list.findLastIndex((m) => m.id === messageId);
    if (i < 0) return;
    list[i] = { ...list[i]!, ...patch };
    const pending = this.patches.get(agentId) ?? new Map<string, Partial<Message>>();
    pending.set(messageId, { ...pending.get(messageId), ...patch });
    this.patches.set(agentId, pending);
    this.flushSoon();
  }

  private flushSoon() {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => this.flush(), FLUSH_DELAY_MS);
    this.flushTimer.unref?.();
  }

  /** Writes out everything that was batched. Safe to call at any time. */
  flush() {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    for (const [id, pending] of this.patches) {
      const lines = (this.patchLines.get(id) ?? 0) + pending.size;
      if (lines > PATCHES_BEFORE_REWRITE) {
        this.rewriteTranscript(id);
        continue;
      }
      const text = [...pending].map(([patch, set]) => JSON.stringify({ patch, set } satisfies MessagePatch)).join('\n');
      mkdirSync(this.agentDir(id), { recursive: true });
      appendFileSync(this.transcriptPath(id), `${text}\n`, 'utf8');
      this.patchLines.set(id, lines);
    }
    this.patches.clear();
    for (const id of this.touched) {
      const agent = this.agents.get(id);
      if (agent) this.persistAgent(agent);
    }
    this.touched.clear();
    if (this.channelsTouched) this.saveChannels();
  }

  private rewriteTranscript(conversationId: string) {
    const list = this.transcripts.get(conversationId);
    if (!list) return;
    mkdirSync(this.agentDir(conversationId), { recursive: true });
    writeFileSafe(this.transcriptPath(conversationId), list.map((m) => `${JSON.stringify(m)}\n`).join(''));
    this.patchLines.set(conversationId, 0);
  }

  // ---- the plan a bot keeps ----
  private todosPath(id: string) { return join(this.agentDir(id), 'todos.json'); }
  todos(agentId: string): Todo[] { return readJson<Todo[]>(this.todosPath(agentId), []); }
  saveTodos(agentId: string, todos: Todo[]) { writeJson(this.todosPath(agentId), todos); }

  // ---- usage ----
  private get usagePath() { return join(this.root, 'usage.jsonl'); }

  recordUsage(row: UsageRow) {
    if (row.promptTokens === 0 && row.completionTokens === 0) return;
    appendFileSync(this.usagePath, `${JSON.stringify(row)}\n`, 'utf8');
  }

  usage(sinceMs: number): UsageRow[] {
    return readLines<UsageRow>(this.usagePath).filter((row) => row.at >= sinceMs);
  }

  /** Drops rows older than the longest period Usage can show, once there are enough to matter. */
  trimUsage(maxBytes = 4 * 1024 * 1024) {
    if (!existsSync(this.usagePath) || statSync(this.usagePath).size < maxBytes) return;
    const kept = this.usage(Date.now() - 92 * 86_400_000);
    writeFileSafe(this.usagePath, kept.map((row) => `${JSON.stringify(row)}\n`).join(''));
  }

  deleteMessage(conversationId: string, messageId: string) {
    const list = this.transcript(conversationId).filter((m) => m.id !== messageId);
    this.transcripts.set(conversationId, list);
    this.patches.delete(conversationId);
    this.rewriteTranscript(conversationId);
  }

  /**
   * Full-text scan across every conversation. Reads straight from disk for anything not already
   * open, so searching does not pull every transcript into memory for good.
   */
  search(query: string, limit = 40): { conversationId: string; message: Message }[] {
    const needle = query.trim().toLowerCase();
    if (needle.length < 2) return [];
    const ids = [...this.agents.keys(), ...this.channels.keys()];
    const hits: { conversationId: string; message: Message }[] = [];
    for (const id of ids) {
      const messages = this.transcripts.get(id) ?? this.parseTranscript(this.transcriptPath(id)).messages;
      for (const message of messages) {
        if (!message.text.toLowerCase().includes(needle)) continue;
        hits.push({ conversationId: id, message });
        if (hits.length >= limit * 4) break;
      }
    }
    return hits.sort((a, b) => b.message.createdAt - a.message.createdAt).slice(0, limit);
  }

  // ---- raw model conversation (tool calls need to survive restarts intact) ----
  private llmPath(id: string, suffix?: string) {
    return join(this.agentDir(id), suffix ? `llm-${suffix}.jsonl` : 'llm.jsonl');
  }

  llmHistory(agentId: string, suffix?: string): Record<string, unknown>[] {
    const key = suffix ? `${agentId}#${suffix}` : agentId;
    const cached = this.llm.get(key);
    if (cached) return cached;
    const out = readLines<Record<string, unknown>>(this.llmPath(agentId, suffix));
    this.llm.set(key, out);
    return out;
  }

  /** Replaces a conversation's model history, used after compaction. */
  replaceLlmHistory(agentId: string, messages: Record<string, unknown>[], suffix?: string) {
    if (!this.exists(agentId)) return;
    const key = suffix ? `${agentId}#${suffix}` : agentId;
    this.llm.set(key, [...messages]);
    mkdirSync(this.agentDir(agentId), { recursive: true });
    writeFileSafe(this.llmPath(agentId, suffix), messages.map((m) => `${JSON.stringify(m)}\n`).join(''));
  }

  appendLlm(agentId: string, msg: Record<string, unknown>, suffix?: string) {
    if (!this.exists(agentId)) return;
    this.llmHistory(agentId, suffix).push(msg);
    mkdirSync(this.agentDir(agentId), { recursive: true });
    appendFileSync(this.llmPath(agentId, suffix), `${JSON.stringify(msg)}\n`, 'utf8');
  }

  // ---- channels ----
  listChannels(): Channel[] {
    return [...this.channels.values()].sort((a, b) => b.lastActivityAt - a.lastActivityAt);
  }

  getChannel(id: string): Channel | undefined { return this.channels.get(id); }

  createChannel(name: string, memberIds: string[]): Channel {
    const channel: Channel = {
      id: randomUUID(),
      name: name.trim() || 'New channel',
      memberIds: [...new Set(memberIds)],
      createdAt: Date.now(),
      lastActivityAt: Date.now(),
    };
    mkdirSync(this.agentDir(channel.id), { recursive: true });
    this.channels.set(channel.id, channel);
    this.saveChannels();
    return channel;
  }

  updateChannel(id: string, patch: Partial<Channel>): Channel | undefined {
    const cur = this.channels.get(id);
    if (!cur) return undefined;
    const next = { ...cur, ...patch, id: cur.id };
    this.channels.set(id, next);
    this.saveChannels();
    return next;
  }

  deleteChannel(id: string) {
    this.patches.delete(id);
    this.channels.delete(id);
    this.transcripts.delete(id);
    for (const key of [...this.llm.keys()]) if (key.startsWith(`${id}#`)) this.llm.delete(key);
    this.saveChannels();
    rmSync(this.agentDir(id), { recursive: true, force: true });
  }

  touchChannel(id: string) {
    const c = this.channels.get(id);
    if (!c) return;
    c.lastActivityAt = Date.now();
    this.channelsTouched = true;
    this.flushSoon();
  }

  private saveChannels() {
    this.channelsTouched = false;
    writeJson(this.channelsPath, [...this.channels.values()]);
  }

  // ---- routines ----
  listRoutines(): Routine[] { return [...this.routines.values()]; }
  getRoutine(id: string): Routine | undefined { return this.routines.get(id); }
  saveRoutine(r: Routine): Routine {
    this.routines.set(r.id, r);
    this.saveRoutines();
    return r;
  }
  deleteRoutine(id: string) { this.routines.delete(id); this.saveRoutines(); }
  private saveRoutines() { writeJson(this.routinesPath, [...this.routines.values()]); }
}
