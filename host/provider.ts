// The failure-reason vocabulary and retry policy are adapted from Hermes Agent (MIT, (c) 2025 Nous
// Research). See NOTICE.
import type { Settings } from './types.ts';
import { log } from './log.ts';
import { isPrivateHost } from './net.ts';
import { omit } from './omit.ts';
import { watchRunaway } from './runaway.ts';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
  name?: string;
  /** data: URLs the model should look at; only sent when the model supports vision. */
  images?: string[];
}

/** Expands our simple message shape into the OpenAI content-parts form when images are attached. */
export function wireMessages(messages: ChatMessage[]): Record<string, unknown>[] {
  return messages.map((message) => {
    const { images, ...rest } = message;
    if (!images || images.length === 0) return rest as unknown as Record<string, unknown>;
    return {
      ...rest,
      content: [
        ...(message.content ? [{ type: 'text', text: message.content }] : []),
        ...images.map((url) => ({ type: 'image_url', image_url: { url } })),
      ],
    };
  });
}

/**
 * The model one bot runs on: its own when it has one, the global default otherwise.
 *
 * One function rather than the same three lines at each call site — the second copy was in the
 * subagent loop and had been written as "the global model", so a bot the user had deliberately put on
 * a bigger model handed its background work to a smaller one.
 */
export function providerFor(provider: Settings['provider'], agent?: { model?: string } | null): Settings['provider'] {
  const model = agent?.model?.trim();
  return model ? { ...provider, model } : provider;
}

export interface ToolSchema {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ChatResult {
  text: string;
  toolCalls: { id: string; name: string; args: Record<string, unknown> }[];
  finishReason: string;
  usage: { promptTokens: number; completionTokens: number; costUsd?: number; cachedTokens?: number };
  /** The model that actually answered, when the server says — a router may have fallen back. */
  model?: string;
}

/**
 * Why a model call failed, as a code rather than a sentence.
 *
 * A caller has to branch on this — a rate limit is worth waiting out, an expired key never is, and
 * a context overflow is fixed by compacting rather than by trying again — and branching on the text
 * of somebody's error message is how that goes subtly wrong the next time a provider rewords one.
 * The vocabulary and the precedence are Hermes's: auth wins over quota, because a real 401 body
 * often mentions funds and must not be misread as a quota problem.
 */
export type FailureReason =
  | 'provider_auth_or_access'
  | 'provider_quota_limit'
  | 'provider_rate_limit'
  | 'provider_server_error'
  | 'context_overflow'
  | 'missing_config'
  | 'model_unavailable'
  | 'network'
  | 'unknown';

/** The reasons a retry can help with on its own, without changing anything first. */
const TRANSIENT: ReadonlySet<FailureReason> = new Set(['provider_rate_limit', 'provider_server_error', 'network']);

export function classifyProviderError(error: unknown): FailureReason {
  const status = error instanceof ProviderError ? error.status : undefined;
  const text = String((error as Error)?.message ?? error).toLowerCase();

  // First, because it arrives as a plain 400 and llama.cpp words it unlike everybody else:
  // "request (130014 tokens) exceeds the available context size (114688 tokens)".
  if (/context length|context_length|maximum context|context size|exceed_context|context window|too many tokens|(?:prompt|input) is too long|reduce the length/.test(text)) return 'context_overflow';
  if (status === 401 || status === 403 || /invalid api key|unauthor|forbidden|authentication/.test(text)) return 'provider_auth_or_access';
  if (status === 402 || /out of funds|quota|insufficient|billing|credit balance/.test(text)) return 'provider_quota_limit';
  if (status === 429 || /rate limit|too many requests/.test(text)) return 'provider_rate_limit';
  if ((status !== undefined && status >= 500) || /server error|overloaded|bad gateway|service unavailable/.test(text)) {
    return 'provider_server_error';
  }
  if (/no model|model not found|does not exist|unknown model/.test(text)) return 'model_unavailable';
  if (/no api key|missing|not configured/.test(text)) return 'missing_config';
  if (/econnreset|econnrefused|etimedout|epipe|fetch failed|socket hang up|network|stopped responding/.test(text)) return 'network';
  return 'unknown';
}

export function isRetryable(reason: FailureReason): boolean {
  return TRANSIENT.has(reason);
}

/** What to tell the user, per reason. Short, and it says what would fix it. */
export function describeFailure(reason: FailureReason, message: string): string {
  switch (reason) {
    case 'provider_auth_or_access':
      return 'The model server rejected the API key. Put a working one in Settings → Model.';
    case 'provider_quota_limit':
      return 'The model account is out of credit or over its quota.';
    case 'provider_rate_limit':
      return 'The model server is rate limiting this key; it kept refusing after retries.';
    case 'provider_server_error':
      return 'The model server is failing on its side and did not recover on retry.';
    case 'context_overflow':
      return 'The conversation outgrew the model context even after compacting.';
    case 'model_unavailable':
      return `That model is not available on this server: ${message}`;
    case 'missing_config':
      // Every missing_config message names the thing that is missing and the screen that fixes it,
      // which is more use than a generic line about the model.
      return message || 'The model is not configured. Pick one in Settings → Model.';
    case 'network':
      return 'The model server could not be reached — check it is running at the address in Settings → Model.';
    default:
      return `Model request failed: ${message}`;
  }
}

export class ProviderError extends Error {
  status?: number;
  readonly reason: FailureReason;
  constructor(message: string, status?: number) {
    super(message);
    this.status = status;
    this.reason = classifyProviderError(this);
  }
}

/** The model was going round in circles and was cut off. */
class Runaway extends ProviderError {
  constructor() {
    super('the model kept going round in circles and was stopped');
  }
}

function parseArgs(raw: string): Record<string, unknown> {
  if (!raw || !raw.trim()) return {};
  try {
    const v = JSON.parse(raw);
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : { value: v };
  } catch {
    // models sometimes emit trailing prose after the JSON object
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try { return JSON.parse(raw.slice(start, end + 1)) as Record<string, unknown>; } catch { /* fall through */ }
    }
    return { _raw: raw };
  }
}

const RETRY_DELAYS_MS = [800, 2500];
/** A single model call that has produced nothing for this long is treated as hung. */
const CALL_TIMEOUT_MS = 10 * 60_000;

/**
 * Whether trying the same call again could help.
 *
 * An expired key, a model that does not exist and a prompt that is too long all fail the same way
 * three times in a row; retrying them costs the user a minute and tells them nothing. Only the
 * genuinely transient classes are retried here — a context overflow is handled a level up, by
 * compacting first, which is the one thing that actually changes the outcome.
 */
function isTransient(error: unknown): boolean {
  return isRetryable(classifyProviderError(error));
}

// ------------------------------------------------------------------ kinds of server

/**
 * Which server is on the other end, read off the address.
 *
 * They all speak /chat/completions, and they all differ in the parts that decide whether a bot can
 * act: OpenRouter wants to be told who is calling and can report what a call cost, llama.cpp only
 * parses tool calls with --jinja and older builds reject stream_options, Ollama answers a model that
 * cannot take tools with a 400. Treating them as one server is how a Setup label passed for support.
 */
export type ProviderKind = 'llamacpp' | 'ollama' | 'lmstudio' | 'openrouter' | 'openai';

export function providerKind(baseUrl: string): ProviderKind {
  const url = URL.parse(baseUrl.trim());
  if (!url) return 'openai';
  if (/(?:^|\.)openrouter\.ai$/.test(url.hostname)) return 'openrouter';
  if (url.port === '11434') return 'ollama';
  if (url.port === '1234') return 'lmstudio';
  // Anything else on this machine or the local network is a llama.cpp until it turns out not to be.
  return url.port === '8080' || isPrivateHost(url.hostname) ? 'llamacpp' : 'openai';
}

/** A server on this machine, where every token is free and the window is whatever the user loaded. */
export function isLocalKind(kind: ProviderKind): boolean {
  return kind === 'llamacpp' || kind === 'ollama' || kind === 'lmstudio';
}

/** Where OpenRouter's app attribution points. It shows up on their dashboard next to the spend. */
const APP_URL = 'https://github.com/Galactic717/halo-bot';

export function requestHeaders(settings: Settings['provider']): Record<string, string> {
  return {
    'content-type': 'application/json',
    ...(settings.apiKey ? { authorization: `Bearer ${settings.apiKey}` } : {}),
    // OpenRouter's app attribution: the Referer is the identifier, the title is the display name.
    // X-OpenRouter-Title is the current name; X-Title the one older docs and gateways still read.
    ...(providerKind(settings.baseUrl) === 'openrouter'
      ? { 'HTTP-Referer': APP_URL, 'X-OpenRouter-Title': 'Halo Bot', 'X-Title': 'Halo Bot' }
      : {}),
  };
}

/**
 * What one server has been caught refusing, so the next call does not ask again.
 * Keyed by address and model: one llama.cpp build rejects stream_options, the next one does not.
 */
interface Quirks {
  noStreamOptions?: boolean;
  /** The server rejected the `tools` field; calls go through the content protocol instead. */
  contentTools?: boolean;
}
const quirks = new Map<string, Quirks>();
const quirkKey = (settings: Settings['provider']) => `${settings.baseUrl.trim().replace(/\/+$/, '')}|${settings.model}`;
function quirksOf(settings: Settings['provider']): Quirks {
  const key = quirkKey(settings);
  let q = quirks.get(key);
  if (!q) quirks.set(key, (q = {}));
  return q;
}
/** For tests: forget what servers were caught doing. */
export function resetQuirks() {
  quirks.clear();
}

/** A 4xx that names stream_options: the server does not know the field, not a broken request. */
function rejectsStreamOptions(error: unknown): boolean {
  return error instanceof ProviderError && (error.status ?? 0) >= 400 && /stream_options/i.test(error.message);
}

/**
 * A server or model that will not take the `tools` field at all.
 * Ollama: "does not support tools". OpenRouter: "No endpoints found that support tool use".
 * llama.cpp without --jinja: "tools param requires --jinja flag".
 */
function rejectsTools(error: unknown): boolean {
  if (!(error instanceof ProviderError) || (error.status ?? 0) < 400) return false;
  return /tool/i.test(error.message) && /support|require|jinja|not allowed|no endpoints|unsupported|unrecognized|unknown/i.test(error.message);
}

/** Whether this call goes out with a `tools` field, or with the catalog written into the prompt. */
export function usesContentTools(settings: Settings['provider']): boolean {
  return settings.toolMode === 'content' || quirksOf(settings).contentTools === true;
}

/**
 * Streams one completion, retrying transient failures.
 * A retry only happens before any text has been streamed, so the user never sees a doubled answer.
 *
 * Tool calling has two wires and one result. Natively, the schemas go in `tools` and calls come back
 * as `tool_calls` — and when a model writes its call into the text instead, which small models and
 * half-configured servers both do, it is picked up from there rather than delivered as prose that
 * never reaches anyone. Through the content protocol the catalog is written into the system prompt,
 * the history is rewritten into plain turns, and calls are parsed out of the reply. The caller sees
 * the same ChatResult either way.
 */
export async function chat(
  settings: Settings['provider'],
  messages: ChatMessage[],
  tools: ToolSchema[],
  onDelta: (chunk: string) => void,
  signal?: AbortSignal,
  /** The model's reasoning as it streams, for a live line in the window. Never stored, never replayed. */
  onThinking: (chunk: string) => void = () => {},
): Promise<ChatResult> {
  let lastError: unknown;
  /*
   * Fallback models, tried in order when the current one is rate limited, missing or failing.
   * OpenRouter's own `models` list does not cover this: on 27 September both free models asked for
   * came back "temporarily rate-limited upstream" as a plain 429, and the fallback in the request
   * was never tried. So Halo moves down the list itself.
   */
  let current = settings;
  let fallbacks = (settings.fallbackModels ?? []).map((m) => m.trim()).filter((m) => m && m !== settings.model);
  let ranAway = false;
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    let streamedAnything = false;
    const content = tools.length > 0 && usesContentTools(current);
    try {
      const result = await chatOnce(
        current,
        content ? toContentProtocol(messages, tools) : messages,
        content ? [] : tools,
        (chunk) => {
          streamedAnything = true;
          onDelta(chunk);
        },
        signal,
        onThinking,
      );
      if (result.toolCalls.length === 0 && tools.length > 0) {
        const parsed = parseContentToolCalls(result.text, tools.map((t) => t.name));
        if (parsed.calls.length > 0) return { ...result, text: parsed.rest, toolCalls: parsed.calls, finishReason: 'tool_calls' };
      }
      return result;
    } catch (error) {
      lastError = error;
      if (signal?.aborted || streamedAnything) throw error;
      // Lost in thought. Asked once more without any, it says or does the thing.
      if (error instanceof Runaway && !ranAway) {
        ranAway = true;
        log('warn', 'model.ran_away', { model: current.model });
        current = { ...current, thinking: 'off' };
        attempt--;
        continue;
      }
      // Two refusals that are about the request's shape, not the moment: fix the shape, go again, and
      // remember it so the next call does not pay for the same 400.
      if (rejectsStreamOptions(error) && !quirksOf(current).noStreamOptions) {
        quirksOf(current).noStreamOptions = true;
        attempt--;
        continue;
      }
      if (!content && tools.length > 0 && rejectsTools(error)) {
        quirksOf(current).contentTools = true;
        attempt--;
        continue;
      }
      const reason = classifyProviderError(error);
      if (fallbacks.length > 0 && (isRetryable(reason) || reason === 'model_unavailable')) {
        const [next, ...rest] = fallbacks;
        fallbacks = rest;
        current = { ...current, model: next!, fallbackModels: rest };
        attempt = -1;
        continue;
      }
      if (!isTransient(error) || attempt === RETRY_DELAYS_MS.length) throw error;
      await pause(RETRY_DELAYS_MS[attempt]!, signal);
      if (signal?.aborted) throw error;
    }
  }
  throw lastError;
}

/** Waits, or returns at once when Stop is pressed. */
function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
    if (signal?.aborted) done();
  });
}

/**
 * Asks for reasoning or for none, in the words this server understands.
 *
 * A reasoning model thinks by default, and on a one-line chore that is the whole cost: Gemma 4 spent
 * 400 tokens deciding that there was nothing to remember. Helper calls therefore never think. An
 * unknown server is sent nothing: a field it does not know can be a 400.
 */
function reasoningFields(settings: Settings['provider'], mode: 'on' | 'off' | 'auto'): Record<string, unknown> {
  if (mode === 'auto') return {};
  const kind = providerKind(settings.baseUrl);
  // gpt-oss cannot stop thinking; low is as little as it goes.
  if (/gpt-oss/i.test(settings.model)) return isLocalKind(kind) || kind === 'openrouter' ? { reasoning_effort: mode === 'on' ? 'medium' : 'low' } : {};
  if (kind === 'llamacpp') return { chat_template_kwargs: { enable_thinking: mode === 'on' } };
  if (kind === 'ollama') return { reasoning_effort: mode === 'on' ? 'medium' : 'none' };
  if (kind === 'openrouter') return { reasoning: { enabled: mode === 'on' } };
  return {};
}

// --------------------------------------------------------- the content protocol

/** `Name(a: string, b?: number) — first sentence of the description.` One line a small model can read. */
export function catalogLine(schema: ToolSchema): string {
  const props = (schema.parameters.properties ?? {}) as Record<string, { type?: string; enum?: unknown[] }>;
  const required = new Set((schema.parameters.required as string[] | undefined) ?? []);
  const params = Object.entries(props)
    .map(([name, p]) => `${name}${required.has(name) ? '' : '?'}: ${p.enum ? p.enum.map((v) => JSON.stringify(v)).join('|') : (p.type ?? 'any')}`)
    .join(', ');
  const first = schema.description.split(/(?<=\.)\s/)[0]?.trim() ?? '';
  return `- ${schema.name}(${params}) — ${first.slice(0, 200)}`;
}

export function contentProtocolRules(tools: ToolSchema[]): string {
  return `# Calling tools
You act by calling tools, never by describing what you would do. To call one, write a JSON block like this:
\`\`\`json
{"tool": "Write", "args": {"path": "notes.md", "content": "first line"}}
\`\`\`
Several blocks in one reply run in order. Each result comes back in the next message; then carry on.
Use only these tools, with exactly these argument names:
${tools.map(catalogLine).join('\n')}`;
}

/**
 * Rewrites a native tool-calling history into plain turns, for a server that is not sent `tools`.
 *
 * Such a server either rejects `tool` roles and `tool_calls` fields or renders them into a template
 * the model was never trained on. So an assistant call becomes the JSON block the model is told to
 * write, a result becomes a user turn that says whose result it is, and consecutive turns of one role
 * are merged — Gemma's chat template refuses two user turns in a row.
 */
export function toContentProtocol(messages: ChatMessage[], tools: ToolSchema[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  const push = (m: ChatMessage) => {
    const last = out[out.length - 1];
    if (last && last.role === m.role && m.role !== 'system') {
      last.content = [last.content, m.content].filter(Boolean).join('\n\n');
      if (m.images?.length) last.images = [...(last.images ?? []), ...m.images];
      return;
    }
    out.push({ ...m });
  };
  let systemDone = false;
  for (const m of messages) {
    if (m.role === 'system' && !systemDone) {
      push({ role: 'system', content: `${m.content}\n\n${contentProtocolRules(tools)}` });
      systemDone = true;
    } else if (m.role === 'assistant') {
      const blocks = (m.tool_calls ?? []).map((c) => {
        let args: unknown;
        try { args = JSON.parse(c.function.arguments || '{}'); } catch { args = c.function.arguments; }
        return '```json\n' + JSON.stringify({ tool: c.function.name, args }) + '\n```';
      });
      push({ role: 'assistant', content: [m.content, ...blocks].filter((s) => s && s.trim()).join('\n') || '(no reply)' });
    } else if (m.role === 'tool') {
      push({ role: 'user', content: `Result of ${m.name ?? 'the tool'}:\n${m.content}` });
    } else {
      push(omit(m, 'tool_calls', 'tool_call_id', 'name'));
    }
  }
  if (!systemDone) out.unshift({ role: 'system', content: contentProtocolRules(tools) });
  return out;
}

/** Every balanced `{...}` in the text, outermost only, with where it sat. Strings are respected. */
function objectSpans(text: string): { start: number; end: number }[] {
  const spans: { start: number; end: number }[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === '\\') i++;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = depth > 0;
    else if (ch === '{') {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === '}' && depth > 0) {
      depth--;
      if (depth === 0) spans.push({ start, end: i + 1 });
    }
  }
  return spans;
}

/** Gemma's own quotation marks turned into JSON's, with whatever is between them escaped. */
const plainQuotes = (text: string) => text.replace(/<\|"\|>([\s\S]*?)<\|"\|>/g, (_, inner: string) => JSON.stringify(inner));

/** JSON, or the looser dialect Gemma leaks when its template is not applied: bare keys, <|"|> quotes. */
function parseLoose(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    // Text in quotes is passed over whole: "Done, note: see the report" has no key in it.
    const fixed = plainQuotes(raw)
      .replace(/"(?:\\.|[^"\\])*"|([{,]\s*)([A-Za-z_][\w-]*)\s*:/g, (all, before?: string, key?: string) => (key ? `${before}"${key}":` : all))
      .replace(/"(?:\\.|[^"\\])*"|,\s*([}\]])/g, (all, close?: string) => close ?? all);
    try { return JSON.parse(fixed); } catch { return undefined; }
  }
}

/**
 * Tool calls a model wrote into its reply instead of the tool_calls field.
 *
 * Accepts the shapes models actually produce: our `{"tool","args"}` block, OpenAI's
 * `{"name","arguments"}`, Hermes-style `<tool_call>` tags, Gemma's `call:Name{...}`, and lists of
 * any of them. Only names in `known` count, so a reply that merely contains some JSON — a file it
 * is quoting, `{"name": "Olena"}` — is never mistaken for a call. What is left is the prose around them.
 */
export function parseContentToolCalls(
  text: string,
  known: string[],
): { calls: { id: string; name: string; args: Record<string, unknown> }[]; rest: string } {
  const byLower = new Map(known.map((n) => [n.toLowerCase(), n]));
  const calls: { id: string; name: string; args: Record<string, unknown> }[] = [];
  const cut: { start: number; end: number }[] = [];
  const toArgs = (v: unknown): Record<string, unknown> =>
    typeof v === 'string' ? parseArgs(v) : v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  const take = (value: unknown): boolean => {
    if (!value || typeof value !== 'object') return false;
    if (Array.isArray(value)) return value.map(take).some(Boolean);
    const o = value as {
      tool_calls?: unknown; tool?: unknown; name?: unknown; tool_name?: unknown;
      args?: unknown; arguments?: unknown; parameters?: unknown; input?: unknown;
      function?: { name?: unknown; arguments?: unknown };
    };
    if (Array.isArray(o.tool_calls)) return take(o.tool_calls);
    const rawName = o.tool ?? o.name ?? o.tool_name ?? o.function?.name;
    const name = typeof rawName === 'string' ? byLower.get(rawName.trim().toLowerCase()) : undefined;
    if (!name) return false;
    const args = o.args ?? o.arguments ?? o.parameters ?? o.input ?? o.function?.arguments ?? {};
    calls.push({ id: `call_${globalThis.crypto.randomUUID().slice(0, 8)}`, name, args: toArgs(args) });
    return true;
  };

  // Gemma's own call syntax, when the server did not turn it into tool_calls. The braces are matched, not
  // searched for: two calls in a row used to be read as one, with nothing in it.
  const said = plainQuotes(text);
  const objects = objectSpans(said);
  for (const m of said.matchAll(/(?:<\|tool_call>\s*)?call:([A-Za-z_]\w*)\s*(?=\{)/g)) {
    // Inside what another call says or writes it is only text: "to see the files, run call:ListFiles{}".
    if (objects.some((o) => m.index > o.start && m.index < o.end)) continue;
    const name = byLower.get(m[1]!.toLowerCase());
    const from = m.index + m[0].length;
    const body = name ? objectSpans(said.slice(from))[0] : undefined;
    if (!name || !body || body.start !== 0) continue;
    calls.push({ id: `call_${globalThis.crypto.randomUUID().slice(0, 8)}`, name, args: toArgs(parseLoose(said.slice(from, from + body.end))) });
    const end = from + body.end;
    cut.push({ start: m.index, end: end + (/^\s*<tool_call\|>/.exec(said.slice(end))?.[0].length ?? 0) });
  }
  if (calls.length > 0) text = said;
  if (calls.length === 0) {
    for (const span of objectSpans(text)) {
      if (take(parseLoose(text.slice(span.start, span.end)))) cut.push(span);
    }
  }
  if (calls.length === 0) return { calls, rest: text };

  let rest = '';
  let at = 0;
  for (const span of cut.sort((a, b) => a.start - b.start)) {
    rest += text.slice(at, span.start);
    at = Math.max(at, span.end);
  }
  rest += text.slice(at);
  rest = rest
    .replace(/```(?:json|tool_call|tool_code)?\s*```/g, '')
    .replace(/<\/?tool_call>/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { calls, rest };
}

/**
 * The address every request is built from, checked once here rather than at four call sites.
 *
 * An empty or malformed address is a configuration mistake, not a network failure, and `fetch`
 * reports it as "Failed to parse URL from /chat/completions" — which reads like a bug in Halo rather
 * than an empty box in Settings. Raised as a ProviderError here it classifies as missing_config and
 * says which screen fixes it.
 */
function endpoint(settings: Settings['provider'], path: string): string {
  const base = settings.baseUrl.trim().replace(/\/+$/, '');
  if (!base) throw new ProviderError('the model server address is not configured — set one in Settings → Model');
  if (!/^https?:\/\//i.test(base)) {
    throw new ProviderError(`the model server address is not configured correctly: "${base}" has to start with http:// or https://`);
  }
  return base + path;
}

async function chatOnce(
  settings: Settings['provider'],
  messages: ChatMessage[],
  tools: ToolSchema[],
  onDelta: (chunk: string) => void,
  signal: AbortSignal | undefined,
  onThinking: (chunk: string) => void,
): Promise<ChatResult> {
  const url = endpoint(settings, '/chat/completions');
  const kind = providerKind(settings.baseUrl);
  const body: Record<string, unknown> = {
    model: settings.model,
    messages: wireMessages(messages),
    stream: true,
    ...reasoningFields(settings, settings.thinking ?? 'auto'),
  };
  // Most OpenAI-compatible servers send a final usage chunk when asked; an older llama.cpp 400s on it.
  if (!quirksOf(settings).noStreamOptions) body.stream_options = { include_usage: true };
  if (kind === 'openrouter') {
    // Its last chunk always carries usage with `cost`; `models` is OpenRouter's own fallback list.
    const fallbacks = (settings.fallbackModels ?? []).map((m) => m.trim()).filter((m) => m && m !== settings.model);
    if (fallbacks.length) body.models = [settings.model, ...fallbacks];
  }
  if (tools.length > 0) {
    body.tools = tools.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
    body.tool_choice = 'auto';
  }

  // Two ways out: the caller aborting, or the server going quiet for too long.
  const guard = new AbortController();
  const onAbort = () => guard.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  let idleTimer = setTimeout(() => guard.abort(), CALL_TIMEOUT_MS);
  const touch = () => {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => guard.abort(), CALL_TIMEOUT_MS);
  };

  try {
    const res = await fetch(url, { method: 'POST', headers: requestHeaders(settings), body: JSON.stringify(body), signal: guard.signal });
    return await readStream(res, settings, touch, onDelta, onThinking);
  } catch (error) {
    if (guard.signal.aborted && !signal?.aborted) throw new ProviderError('the model server stopped responding');
    throw error;
  } finally {
    clearTimeout(idleTimer);
    // An answer given up on half way is one the server goes on writing until somebody hangs up.
    guard.abort();
    signal?.removeEventListener('abort', onAbort);
  }
}

async function readStream(
  res: Response,
  settings: Settings['provider'],
  touch: () => void,
  onDelta: (chunk: string) => void,
  onThinking: (chunk: string) => void,
): Promise<ChatResult> {
  if (!res.ok || !res.body) {
    const detail = await res.text().catch(() => '');
    throw new ProviderError(`${res.status} ${res.statusText}${detail ? ` — ${detail.slice(0, 400)}` : ''}`, res.status);
  }

  let text = '';
  let thoughts = '';
  const ranAway = watchRunaway(isLocalKind(providerKind(settings.baseUrl)));
  let finishReason = 'stop';
  let usage: ChatResult['usage'] = { promptTokens: 0, completionTokens: 0 };
  let servedBy: string | undefined;
  const calls = new Map<number, { id: string; name: string; args: string }>();

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let streamError: ProviderError | undefined;
  read: for (;;) {
    const { done, value } = await reader.read();
    touch();
    buffer += decoder.decode(value, { stream: !done });
    const lines = buffer.split('\n');
    // The last line is kept until its end arrives; at the end of the stream there is nothing to wait for.
    buffer = done ? '' : (lines.pop() ?? '');
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) continue;
      const payload = trimmed.slice(5).trim();
      if (payload === '[DONE]') continue;
      let json: StreamChunk;
      try { json = JSON.parse(payload); } catch { continue; }
      if (!json || typeof json !== 'object') continue;
      if (typeof json.model === 'string' && json.model) servedBy = json.model;
      if (json.usage) {
        usage = {
          promptTokens: json.usage.prompt_tokens ?? usage.promptTokens,
          completionTokens: json.usage.completion_tokens ?? usage.completionTokens,
          ...(typeof json.usage.cost === 'number' ? { costUsd: json.usage.cost } : usage.costUsd !== undefined ? { costUsd: usage.costUsd } : {}),
        };
      }
      // How much of the prompt the server already had. The number that says whether the prefix holds.
      const cached = json.timings?.cache_n ?? json.usage?.prompt_tokens_details?.cached_tokens;
      if (typeof cached === 'number') usage.cachedTokens = cached;
      // A mid-stream error: OpenRouter reports a provider failing after the 200 this way.
      if (json.error && !json.choices) {
        streamError = new ProviderError(String(json.error.message ?? JSON.stringify(json.error)), Number(json.error.code) || undefined);
        break read;
      }
      const choice = json.choices?.[0];
      if (!choice) continue;
      if (choice.finish_reason) finishReason = choice.finish_reason;
      const delta: StreamDelta = choice.delta ?? choice.message ?? {};
      if (typeof delta.content === 'string' && delta.content.length > 0) {
        text += delta.content;
        onDelta(delta.content);
      }
      const thought = delta.reasoning_content ?? delta.reasoning;
      if (typeof thought === 'string' && thought.length > 0) {
        thoughts += thought;
        onThinking(thought);
      }
      for (const tc of delta.tool_calls ?? []) {
        // Some servers leave the index out. A piece without one that brings no id of its own belongs to
        // the call before it.
        const idx = tc.index ?? (tc.id || calls.size === 0 ? calls.size : calls.size - 1);
        const cur = calls.get(idx) ?? { id: tc.id ?? `call_${idx}`, name: '', args: '' };
        if (tc.id) cur.id = tc.id;
        if (tc.function?.name) cur.name = tc.function.name;
        if (tc.function?.arguments) cur.args += tc.function.arguments;
        calls.set(idx, cur);
      }
    }
    if (done) break;
    if (ranAway(thoughts, text, () => [...calls.values()].map((c) => c.args))) throw new Runaway();
  }

  if (streamError) {
    await reader.cancel().catch(() => {});
    throw streamError;
  }

  return {
    text,
    finishReason,
    usage,
    model: servedBy ?? settings.model,
    toolCalls: [...calls.values()].filter((c) => c.name).map((c) => ({ id: c.id, name: c.name, args: parseArgs(c.args) })),
  };
}

/** A background job blocks a turn, so it gets a much shorter leash than a streamed answer. */
const HELPER_TIMEOUT_MS = 90_000;

/**
 * Non-streaming helper used for small background jobs (memory synthesis, risk review, compaction).
 * Always bounded: a helper that hangs would otherwise wedge the turn that is waiting on it.
 */
export async function complete(settings: Settings['provider'], messages: ChatMessage[], signal?: AbortSignal): Promise<string> {
  const url = endpoint(settings, '/chat/completions');
  const guard = new AbortController();
  const onAbort = () => guard.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => guard.abort(), HELPER_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: requestHeaders(settings),
      body: JSON.stringify({ model: settings.model, messages: wireMessages(messages), stream: false, ...reasoningFields(settings, 'off') }),
      signal: guard.signal,
    });
    if (!res.ok) throw new ProviderError(`${res.status} ${res.statusText}`, res.status);
    const json = (await res.json()) as { choices?: { message?: { content?: string } }[] };
    return json.choices?.[0]?.message?.content ?? '';
  } catch (error) {
    if (guard.signal.aborted && !signal?.aborted) throw new ProviderError('the model server stopped responding');
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

export interface ServerInfo {
  kind: ProviderKind;
  /** Tokens per request the server will hold, when it says. */
  contextWindow?: number;
  /** Whether its chat template can render tool calls; false means the content protocol is the only way. */
  nativeTools?: boolean;
  /** Whether the loaded model can look at pictures. */
  vision?: boolean;
}

async function getJson(url: string, settings: Settings['provider']): Promise<Record<string, unknown> | undefined> {
  const res = await fetch(url, { headers: requestHeaders(settings), signal: AbortSignal.timeout(3000) });
  return res.ok ? ((await res.json()) as Record<string, unknown>) : undefined;
}

/**
 * What a server says about itself beyond its model list: the window it was started with, whether its
 * chat template understands tools, whether it can see. Each one says it somewhere else.
 */
export async function serverInfo(settings: Settings['provider']): Promise<ServerInfo> {
  const kind = providerKind(settings.baseUrl);
  try {
    const root = endpoint(settings, '').replace(/\/v1$/, '');
    if (kind === 'llamacpp') {
      const json = (await getJson(`${root}/props`, settings)) as
        | { default_generation_settings?: { n_ctx?: number }; n_ctx?: number; chat_template_caps?: { supports_tool_calls?: unknown }; modalities?: { vision?: unknown } }
        | undefined;
      if (!json) return { kind };
      const n = Number(json.default_generation_settings?.n_ctx ?? json.n_ctx);
      const caps = json.chat_template_caps;
      return {
        kind,
        ...(n > 0 ? { contextWindow: n } : {}),
        ...(typeof caps?.supports_tool_calls === 'boolean' ? { nativeTools: caps.supports_tool_calls } : {}),
        ...(typeof json.modalities?.vision === 'boolean' ? { vision: json.modalities.vision } : {}),
      };
    }
    if (kind === 'ollama') {
      const json = (await getJson(`${root}/api/ps`, settings)) as { models?: { name?: string; context_length?: number }[] } | undefined;
      const n = Number(json?.models?.find((m) => m.name === settings.model)?.context_length);
      return { kind, ...(n > 0 ? { contextWindow: n } : {}) };
    }
    if (kind === 'lmstudio') {
      const json = (await getJson(`${root}/api/v0/models`, settings)) as { data?: { id?: string; type?: string; loaded_context_length?: number }[] } | undefined;
      const model = json?.data?.find((m) => m.id === settings.model);
      const n = Number(model?.loaded_context_length);
      return { kind, ...(n > 0 ? { contextWindow: n } : {}), ...(model?.type ? { vision: model.type === 'vlm' } : {}) };
    }
    if (kind === 'openrouter') {
      const json = (await getJson(`${endpoint(settings, '')}/models`, settings)) as
        | { data?: { id?: string; context_length?: number; architecture?: { input_modalities?: string[] } }[] }
        | undefined;
      const model = json?.data?.find((m) => m.id === settings.model);
      const n = Number(model?.context_length);
      const sees = model?.architecture?.input_modalities;
      return { kind, ...(n > 0 ? { contextWindow: n } : {}), ...(sees ? { vision: sees.includes('image') } : {}) };
    }
  } catch {
    /* a server that will not say is treated as one that did not say */
  }
  return { kind };
}

const INFO_TTL_MS = 5 * 60_000;
const infoCache = new Map<string, { at: number; info: Promise<ServerInfo> }>();

/** `serverInfo`, asked at most every few minutes per server and model. */
export function knownServerInfo(settings: Settings['provider']): Promise<ServerInfo> {
  const key = quirkKey(settings);
  const hit = infoCache.get(key);
  if (hit && Date.now() - hit.at < INFO_TTL_MS) return hit.info;
  const info = serverInfo(settings);
  const entry = { at: Date.now(), info };
  infoCache.set(key, entry);
  // A server that was still loading said nothing; ask again soon rather than in five minutes.
  void info.then((i) => {
    if (!i.contextWindow) entry.at -= INFO_TTL_MS - 15_000;
  });
  return info;
}

/** Forgets what a server said, after it was restarted with other flags or refused a length it claimed to hold. */
export function forgetServerInfo() {
  infoCache.clear();
}

/** The parts of an OpenAI-compatible stream chunk Halo reads. Servers add more, and none of it is trusted. */
interface StreamDelta {
  content?: unknown;
  /** llama.cpp, LM Studio and DeepSeek call it reasoning_content; OpenRouter and Ollama reasoning. */
  reasoning_content?: unknown;
  reasoning?: unknown;
  tool_calls?: { index?: number; id?: string; function?: { name?: string; arguments?: string } }[];
}
interface StreamChunk {
  model?: unknown;
  usage?: { prompt_tokens?: number; completion_tokens?: number; cost?: unknown; prompt_tokens_details?: { cached_tokens?: number } };
  timings?: { cache_n?: number };
  error?: { message?: unknown; code?: unknown };
  choices?: { finish_reason?: string | null; delta?: StreamDelta; message?: StreamDelta }[];
}

/** Asking what models there are is done while somebody looks at a spinner. */
const LIST_TIMEOUT_MS = 8000;

export interface ModelInfo {
  id: string;
  /** Bytes on disk, when the server tells us. */
  size?: number;
  parameterSize?: string;
  capabilities?: string[];
}

/**
 * Ollama exposes size and capabilities on its native endpoint, which is what makes it possible
 * to pick a model that actually fits the machine instead of the first one in the list.
 */
export async function listModelsDetailed(settings: Settings['provider']): Promise<ModelInfo[]> {
  const base = endpoint(settings, '');
  if (/:11434(\/|$)/.test(base) || base.includes('11434')) {
    const root = base.replace(/\/v1$/, '');
    try {
      const res = await fetch(`${root}/api/tags`, { signal: AbortSignal.timeout(LIST_TIMEOUT_MS) });
      if (res.ok) {
        const json = (await res.json()) as {
          models?: { name: string; size?: number; details?: { parameter_size?: string }; capabilities?: string[] }[];
        };
        const models: ModelInfo[] = (json.models ?? []).map((m) => ({
          id: m.name,
          size: m.size,
          parameterSize: m.details?.parameter_size,
          capabilities: m.capabilities ?? [],
        }));
        if (models.length > 0) return models;
      }
    } catch {
      /* fall through to the OpenAI-compatible listing */
    }
  }
  return (await listModels(settings)).map((id) => ({ id }));
}

/** Best local pick: supports tools, and the largest that still fits comfortably in memory. */
export function rankModels(models: ModelInfo[], memoryBytes: number): ModelInfo[] {
  const budget = memoryBytes * 0.55;
  return [...models]
    .filter((m) => !/embed|bge|nomic|reranker/i.test(m.id))
    .filter((m) => !m.capabilities || m.capabilities.length === 0 || m.capabilities.includes('tools'))
    .sort((a, b) => {
      const fitsA = (a.size ?? 0) <= budget ? 1 : 0;
      const fitsB = (b.size ?? 0) <= budget ? 1 : 0;
      if (fitsA !== fitsB) return fitsB - fitsA;
      return (b.size ?? 0) - (a.size ?? 0);
    });
}

export async function listModels(settings: Settings['provider']): Promise<string[]> {
  const url = endpoint(settings, '/models');
  const res = await fetch(url, { headers: requestHeaders(settings), signal: AbortSignal.timeout(LIST_TIMEOUT_MS) });
  if (!res.ok) throw new ProviderError(`${res.status} ${res.statusText}`, res.status);
  const json = (await res.json()) as { data?: { id?: unknown }[] };
  return (json.data ?? []).map((m) => m.id).filter((id): id is string => typeof id === 'string' && id.length > 0);
}
