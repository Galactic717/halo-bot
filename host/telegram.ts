import { randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { log } from './log.ts';

export interface TelegramPort {
  bots(): { id: string; name: string; status: 'idle' | 'working' | 'waiting' | 'sleeping' }[];
  send(botId: string, text: string, files: { path: string; name: string; size: number }[]): void;
  stop(botId: string): void;
  approvals(): { id: string; agentId: string; agentName: string; question: string; summary: string; detail: string; reason: string; rememberable: boolean }[];
  resolve(approvalId: string, decision: 'once' | 'always' | 'no'): void;
  inboxDir(botId: string): string;
}

export interface TelegramState {
  chatId?: number;
  offset?: number;
  botId?: string;
  pairingCode?: string;
  pairedName?: string;
}

export interface TelegramOptions {
  token: string;
  port: TelegramPort;
  load(): TelegramState;
  save(state: TelegramState): void;
  onStatus(status: {
    state: 'off' | 'connecting' | 'waiting_for_pairing' | 'connected' | 'error';
    botUsername?: string;
    pairingCode?: string;
    pairedName?: string;
    error?: string;
  }): void;
  apiBase?: string;
}

interface TgUser { id: number; is_bot?: boolean; first_name?: string; last_name?: string; username?: string }
interface TgMessage {
  message_id: number; from?: TgUser; chat: TgUser & { type: string };
  text?: string; caption?: string; reply_to_message?: { message_id: number };
  photo?: { file_id: string; file_size?: number; width?: number; height?: number }[];
  document?: { file_id: string; file_name?: string; file_size?: number };
  voice?: { file_id: string; file_size?: number };
  forward_origin?: { type: string; sender_user?: TgUser };
  forward_from?: TgUser; forward_from_chat?: { id: number }; forward_sender_name?: string; forward_date?: number;
}
interface TgUpdate { update_id: number; message?: TgMessage; callback_query?: { id: string; from?: TgUser; message?: TgMessage; data?: string } }
interface InlineKeyboard { inline_keyboard: { text: string; callback_data: string }[][] }
interface ApprovalCard { chatId: number; htmlBase: string; messageId?: number; decided?: string }
interface MediaRef { kind: 'photo' | 'doc' | 'voice'; fileId: string; fileSize?: number; senderName?: string; fallbackExt: string }

const QUEUE_INTERVAL_MS = 60;
const QUEUE_MAX_SIZE = 200;
const MAX_FILE_BYTES = 20 * 1024 * 1024;
// Omits 0/O and 1/I/L so the pairing code is easy to type accurately on a phone.
const PAIRING_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const BOT_COMMANDS = [
  { command: 'bots', description: 'List bots and pick the active one' },
  { command: 'stop', description: 'Stop the current bot' },
  { command: 'status', description: 'Show active bots and pending approvals' },
  { command: 'help', description: 'Show available commands' },
];

/** Replaces the bot token and any Telegram /bot<token> URL segment so secrets never leak. */
function scrubToken(text: string, token: string): string {
  const out = token ? text.replaceAll(token, '[token withheld]').replaceAll(encodeURIComponent(token), '[token withheld]') : text;
  return out.replace(/(\/file)?\/bot[^/\s"'`<>]+/gi, '$1/bot[token withheld]').replace(/\bbot\d+:[A-Za-z0-9_-]{10,}/g, 'bot[token withheld]');
}

function scrubError(err: unknown, token: string): string {
  if (!(err instanceof Error)) return scrubToken(String(err), token);
  const cause = (err as Error & { cause?: unknown }).cause;
  const extra = cause instanceof Error ? cause.message : typeof cause === 'string' ? cause : '';
  return scrubToken(extra && extra !== err.message ? `${err.message}: ${extra}` : err.message, token);
}

class TelegramApiError extends Error {
  readonly status: number;
  readonly description: string;
  readonly retryAfter?: number;
  constructor(status: number, description: string, token: string, retryAfter?: number) {
    const clean = scrubToken(description, token);
    super(`Telegram API error ${status}: ${clean}`);
    this.status = status;
    this.description = clean;
    if (retryAfter !== undefined) this.retryAfter = retryAfter;
  }
}

const escapeHtml = (text: string) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const htmlToPlainText = (html: string) =>
  html.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');

const isHttpUrl = (raw: string) =>
  Boolean(raw) && ![...raw].some((c) => c.charCodeAt(0) <= 0x20 || c.charCodeAt(0) === 0x7f) && /^https?:$/.test(URL.parse(raw)?.protocol ?? '');

const CODE_OR_ESCAPE_RE = /\\([\\`*_{}[\]()#+\-.!~|<>])|(?<!`)(`+)(?!`)(.+?)(?<!`)\2(?!`)/g;
const LINK_RE = /\[((?:[^[\]]|\[[^\]]*\])*)\]\(([^()\s]*(?:\([^()]*\)[^()\s]*)*)\)/g;
const INLINE_STYLES: [RegExp, boolean, boolean][] = [
  [/(?<!\*)\*\*\*(?!\s|\*)(.+?)(?<!\s)\*\*\*(?!\*)|(?<![A-Za-z0-9_])___(?!\s|_)(.+?)(?<!\s)___(?![A-Za-z0-9_])/g, true, true],
  [/(?<!\*)\*\*(?!\s|\*)(.+?)(?<!\s)\*\*(?!\*)|(?<![A-Za-z0-9_])__(?!\s|_)(.+?)(?<!\s)__(?![A-Za-z0-9_])/g, true, false],
  [/(?<!\*)\*(?!\s|\*)([^*\n]+?)(?<!\s)\*(?!\*)|(?<![A-Za-z0-9_])_(?!\s|_)([^_\n]+?)(?<!\s)_(?![A-Za-z0-9_])/g, false, true],
];

/**
 * Stashes each finished span as a placeholder before outer formatting runs, so tags can never cross.
 * One set of placeholders for the whole line: put back any earlier, a finished tag was escaped again
 * by the span around it.
 */
function renderInline(src: string, state: { b?: boolean; i?: boolean; a?: boolean } = {}, slots?: string[]): string {
  const outermost = !slots;
  const kept = slots ?? [];
  const stash = (html: string) => `\0${kept.push(html) - 1}\0`;
  const restore = (s: string): string => s.replace(/\0(\d+)\0/g, (_, idx: string) => restore(kept[Number(idx)] ?? ''));

  let s = outermost ? src.replace(/\0/g, '') : src;
  s = s.replace(CODE_OR_ESCAPE_RE, (_, esc: string | undefined, _ticks: string | undefined, code: string | undefined) => {
    if (esc !== undefined) return stash(escapeHtml(esc));
    const trimmed = code!.length >= 2 && code!.startsWith(' ') && code!.endsWith(' ') && code!.trim() ? code!.slice(1, -1) : code!;
    return stash(`<code>${escapeHtml(trimmed)}</code>`);
  });

  if (!state.a) {
    s = s.replace(LINK_RE, (_, label: string, rawUrl: string) => {
      const inner = renderInline(label, { ...state, a: true }, kept);
      const url = restore(rawUrl).replace(/^<(.+)>$/, '$1').trim();
      return stash(isHttpUrl(url) ? `<a href="${escapeHtml(url).replace(/"/g, '&quot;')}">${inner || escapeHtml(url)}</a>` : inner);
    });
  }

  for (const [re, addB, addI] of INLINE_STYLES) {
    s = s.replace(re, (_, a: string | undefined, b: string | undefined) => {
      const inner = renderInline(a ?? b ?? '', { ...state, b: state.b || addB, i: state.i || addI }, kept);
      const withI = addI && !state.i ? `<i>${inner}</i>` : inner;
      return stash(addB && !state.b ? `<b>${withI}</b>` : withI);
    });
  }
  s = escapeHtml(s);
  return outermost ? restore(s) : s;
}

const splitTableRow = (line: string) =>
  line.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '').split(/(?<!\\)\|/).map((c) => c.replace(/\\\|/g, '|').trim());

function formatTable(header: string, body: string[]): string {
  const rows = [splitTableRow(header), ...body.map(splitTableRow)];
  const widths = Array.from({ length: Math.max(...rows.map((r) => r.length)) }, (_, c) => Math.max(3, ...rows.map((r) => (r[c] ?? '').length)));
  const render = (row: string[]) => widths.map((w, c) => (row[c] ?? '').padEnd(w)).join(' | ').trimEnd();
  return `<pre>${escapeHtml([render(rows[0] ?? []), widths.map((w) => '-'.repeat(w)).join(' | '), ...rows.slice(1).map(render)].join('\n'))}</pre>`;
}

/** Converts Markdown to well-formed Telegram HTML using only tags Telegram accepts. */
export function toTelegramHtml(markdown: string): string {
  const lines = markdown.replace(/\r\n?/g, '\n').split('\n');
  const out: string[] = [];
  for (let i = 0; i < lines.length; ) {
    const line = lines[i]!;
    const fence = /^\s{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence && (fence[1]![0] === '~' || !fence[2]!.includes('`'))) {
      const closeRe = new RegExp(`^\\s{0,3}${fence[1]![0]}{${fence[1]!.length},}\\s*$`);
      const code: string[] = [];
      for (i += 1; i < lines.length && !closeRe.test(lines[i]!); i++) code.push(lines[i]!);
      if (i < lines.length) i += 1;
      out.push(`<pre>${escapeHtml(code.join('\n'))}</pre>`);
      continue;
    }
    const nextLine = lines[i + 1];
    if (line.includes('|') && nextLine?.includes('|') && splitTableRow(nextLine).every((c) => /^:?-{1,}:?$/.test(c))) {
      const body: string[] = [];
      for (i += 2; i < lines.length && lines[i]!.includes('|') && lines[i]!.trim() && !/^\s{0,3}(`{3,}|~{3,})/.test(lines[i]!); i++) body.push(lines[i]!);
      out.push(formatTable(line, body));
      continue;
    }
    const heading = /^\s{0,3}#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
    const list = !heading ? /^(\s*)[-*+]\s+(.*)$/.exec(line) : null;
    out.push(heading ? `<b>${renderInline(heading[1]!, { b: true })}</b>` : list ? `${list[1]}• ${renderInline(list[2]!)}` : renderInline(line));
    i += 1;
  }
  return out.join('\n');
}

// Tags, entities and UTF-16 surrogate pairs are atomic tokens so a split never cuts inside them.
const HTML_TOKEN_RE = /<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s[^>]*)?>|&(?:#\d+|#x[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]{1,31});|[\uD800-\uDBFF][\uDC00-\uDFFF]|[\s\S]/g;
const tagName = (tag: string) => tag.replace(/^<\/?/, '').split(/[\s>]/, 1)[0]!.toLowerCase();

/** Splits Telegram HTML into chunks within `limit`, preserving valid tags and entities across parts. */
export function splitMessage(html: string, limit = 4096): string[] {
  if (!html) return [];
  if (html.length <= limit) return [html];

  const tokens = html.match(HTML_TOKEN_RE) ?? [];
  const parts: string[] = [];
  const closeFor = (s: string[]) => s.toReversed().map((t) => `</${tagName(t)}>`).join('');
  let cursor = 0;
  let openStack: string[] = [];

  while (cursor < tokens.length) {
    // Skip closing tags matching the reopened stack top to avoid empty tag wrappers.
    while (cursor < tokens.length && openStack.length > 0 && tokens[cursor]!.startsWith('</') && tagName(tokens[cursor]!) === tagName(openStack[openStack.length - 1]!)) {
      openStack.pop();
      cursor += 1;
    }
    if (cursor >= tokens.length) break;

    let buf = openStack.join('');
    let stack = [...openStack];
    let hasContent = false;
    // Priority: paragraph > line > space > hard token boundary.
    const picks: ({ chunk: string; resume: number; stack: string[] } | null)[] = [null, null, null, null];
    let i = cursor;

    while (i < tokens.length) {
      const tok = tokens[i]!;
      if (hasContent && buf.length + closeFor(stack).length <= limit) {
        const snap = (resume: number) => ({ chunk: buf + closeFor(stack), resume, stack: [...stack] });
        if (tok === '\n' && tokens[i + 1] === '\n') {
          let after = i + 2;
          while (tokens[after] === '\n') after += 1;
          picks[0] = snap(after);
        } else if (tok === '\n') picks[1] = snap(i + 1);
        else if (tok === ' ') picks[2] = snap(i + 1);
      }

      const isClose = tok.startsWith('</');
      const isOpen = !isClose && tok.startsWith('<') && tok.endsWith('>');
      const closeIdx = isClose ? stack.findLastIndex((t) => tagName(t) === tagName(tok)) : -1;
      const nextStack = closeIdx >= 0 ? stack.toSpliced(closeIdx, 1) : isOpen ? [...stack, tok] : stack;
      // Only break once at least one content token is in the chunk so tiny limits still make progress.
      if (hasContent && buf.length + tok.length + closeFor(nextStack).length > limit) break;
      buf += tok;
      stack = nextStack;
      if (!isOpen && !isClose) hasContent = true;
      i += 1;
      if (hasContent && !isOpen) picks[3] = { chunk: buf + closeFor(stack), resume: i, stack: [...stack] };
    }

    if (i >= tokens.length) { if (buf) parts.push(buf + closeFor(stack)); break; }
    const chosen = picks.find((p) => p !== null && p.resume > cursor)!;
    parts.push(chosen.chunk);
    cursor = chosen.resume;
    openStack = chosen.stack;
  }
  return parts;
}

function generatePairingCode(previous?: string): string {
  let code = '';
  while (!code || code === previous) code = Array.from({ length: 8 }, () => PAIRING_ALPHABET[randomInt(0, PAIRING_ALPHABET.length)]!).join('');
  return code;
}

function codesEqual(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8');
  const right = Buffer.from(b, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}

function isForwardedFromOther(msg: TgMessage, allowedUserId?: number): boolean {
  if (msg.forward_origin) return !(allowedUserId !== undefined && msg.forward_origin.type === 'user' && msg.forward_origin.sender_user?.id === allowedUserId);
  if (msg.forward_from_chat || msg.forward_sender_name) return true;
  if (msg.forward_from) return allowedUserId === undefined || msg.forward_from.id !== allowedUserId;
  return msg.forward_date !== undefined;
}

function safeInboxFile(dir: string, media: MediaRef, remotePath?: string): { path: string; name: string } {
  const ext = [media.senderName, remotePath]
    .map((s) => /[^.](\.[a-z0-9]{1,10})$/i.exec(s?.split(/[\\/]/).pop() ?? '')?.[1]?.toLowerCase())
    .find(Boolean) ?? media.fallbackExt;
  const name = `${media.kind}-${Date.now()}-${randomBytes(6).toString('hex')}${ext}`;
  const root = resolve(dir);
  const full = resolve(root, name);
  if (!full.startsWith(root.endsWith(sep) ? root : `${root}${sep}`)) throw new Error('Refused to write attachment outside inbox directory.');
  return { path: full, name };
}

const isHtmlParseError = (err: unknown) =>
  err instanceof TelegramApiError && err.status === 400 && /can't parse entities|parse entities|unsupported.*tag|can't find end tag/i.test(err.description);

const decidedText = (base: string, label: string) => `${base}\n\n<b>${escapeHtml(label)}</b>`;

const retryAfterMs = (err: unknown): number | null =>
  err instanceof TelegramApiError && err.status === 429 && err.retryAfter !== undefined ? Math.max(0, err.retryAfter) * 1000 : null;

async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms > 0 && !signal?.aborted) await delay(ms, undefined, { signal, ref: false }).catch(() => {});
}

/** Long-polling Telegram Bot API bridge connecting one paired private chat to Halo's bots. */
export class TelegramBridge {
  private readonly opts: TelegramOptions;
  private readonly apiBase: string;
  private state: TelegramState;
  private bootstrapped = false;
  private botUsername?: string;
  private abort: AbortController | null = null;
  private pollTask: Promise<void> | null = null;
  private drainTask: Promise<void> | null = null;
  private typingTask: Promise<void> | null = null;
  private drainWake: AbortController | null = null;
  private lastSentAt = 0;
  private wrongAttempts = 0;
  private lastStatusJson = '';
  private queue: ((signal: AbortSignal) => Promise<void>)[] = [];
  private droppedCount = 0;
  private sentByBot = new Map<number, string>();
  private approvalCards = new Map<string, ApprovalCard>();

  constructor(opts: TelegramOptions) {
    this.opts = opts;
    this.apiBase = (opts.apiBase ?? 'https://api.telegram.org').replace(/\/+$/, '');
    this.state = { ...opts.load() };
  }

  private get active(): boolean { return this.abort !== null && !this.abort.signal.aborted; }

  start(): void {
    if (this.active) return;
    this.bootstrapped = false;
    this.state = { ...this.opts.load() };
    this.abort = new AbortController();
    const signal = this.abort.signal;
    this.emitStatus({ state: 'connecting' });
    this.pollTask = this.pollLoop(signal).finally(() => { this.pollTask = null; });
    this.typingTask = this.typingLoop(signal).finally(() => { this.typingTask = null; });
  }

  async stop(): Promise<void> {
    this.drainWake?.abort();
    this.drainWake = null;
    this.abort?.abort();
    await Promise.allSettled([this.pollTask, this.drainTask, this.typingTask]);
    this.abort = null;
    this.emitStatus({ state: 'off' });
  }

  unpair(): void {
    const pairingCode = generatePairingCode(this.state.pairingCode);
    this.state = this.state.offset !== undefined ? { offset: this.state.offset, pairingCode } : { pairingCode };
    this.wrongAttempts = this.droppedCount = this.lastSentAt = 0;
    this.queue = [];
    this.sentByBot.clear();
    this.approvalCards.clear();
    this.drainWake?.abort();
    this.opts.save({ ...this.state });
    if (this.active && this.bootstrapped) this.emitHealthyStatus();
  }

  botMessage(botId: string, botName: string, text: string, images: { path: string }[]): void {
    const chatId = this.state.chatId;
    if (chatId === undefined || !this.active) return;
    const prefix = this.currentBot()?.id === botId ? '' : `<b>${escapeHtml(botName)}</b>`;
    const bodyHtml = text.trim() ? toTelegramHtml(text) : '';
    const combinedHtml = bodyHtml ? (prefix ? `${prefix}\n${bodyHtml}` : bodyHtml) : '';

    for (const chunk of splitMessage(combinedHtml)) this.enqueueHtml(chatId, 'sendMessage', {}, chunk, botId);
    images.forEach((img, idx) => this.enqueuePhoto(chatId, img.path, botId, !combinedHtml && idx === 0 && prefix ? prefix : undefined));
  }

  approvalAsked(id: string): void {
    const chatId = this.state.chatId;
    if (chatId === undefined || !this.active) return;
    const approval = this.opts.port.approvals().find((a) => a.id === id);
    if (!approval) return;

    const card: ApprovalCard = { chatId, htmlBase: this.formatApprovalBase(approval) };
    this.approvalCards.set(id, card);
    const row = [
      { text: 'Allow once', callback_data: `a:o:${approval.id}` },
      ...(approval.rememberable ? [{ text: 'Always', callback_data: `a:a:${approval.id}` }] : []),
      { text: "Don't allow", callback_data: `a:n:${approval.id}` },
    ];
    this.enqueue(async (signal) => {
      if (this.state.chatId !== chatId) return;
      const html = card.decided ? decidedText(card.htmlBase, card.decided) : card.htmlBase;
      const params = card.decided ? { chat_id: chatId } : { chat_id: chatId, reply_markup: { inline_keyboard: [row] } };
      const sent = await this.callHtml<TgMessage>('sendMessage', params, html, signal);
      if (sent) card.messageId = sent.message_id;
    });
  }

  approvalResolved(id: string, approved: boolean): void {
    const card = this.approvalCards.get(id);
    if (!card || card.decided !== undefined) return;
    card.decided = approved ? 'Approved in Halo.' : 'Not allowed (answered in Halo).';
    if (card.messageId !== undefined && this.state.chatId === card.chatId && this.active) {
      const extra = { message_id: card.messageId, reply_markup: { inline_keyboard: [] } };
      this.enqueueHtml(card.chatId, 'editMessageText', extra, decidedText(card.htmlBase, card.decided));
    }
  }

  private emitStatus(status: Parameters<TelegramOptions['onStatus']>[0]): void {
    const clean = status.error ? { ...status, error: scrubToken(status.error, this.opts.token) } : status;
    const serialized = JSON.stringify(clean);
    if (serialized === this.lastStatusJson) return;
    this.lastStatusJson = serialized;
    this.opts.onStatus(clean);
  }

  private emitHealthyStatus(): void {
    const base = this.botUsername ? { botUsername: this.botUsername } : {};
    if (this.state.chatId === undefined) {
      if (!this.state.pairingCode) {
        this.state.pairingCode = generatePairingCode();
        this.opts.save({ ...this.state });
      }
      return this.emitStatus({ state: 'waiting_for_pairing', ...base, pairingCode: this.state.pairingCode });
    }
    this.emitStatus({ state: 'connected', ...base, ...(this.state.pairedName ? { pairedName: this.state.pairedName } : {}) });
  }

  private currentBot() {
    const bots = this.opts.port.bots();
    return (this.state.botId ? bots.find((b) => b.id === this.state.botId) : undefined) ?? (bots.length === 1 ? bots[0] : undefined);
  }

  private recordSentBot(messageId: number, botId: string): void {
    this.sentByBot.set(messageId, botId);
    if (this.sentByBot.size > 500) this.sentByBot.delete(this.sentByBot.keys().next().value!);
  }

  private formatApprovalBase(approval: ReturnType<TelegramPort['approvals']>[number]): string {
    const prefix = [
      approval.agentName && `<b>${escapeHtml(approval.agentName)}</b>`,
      `<b>${escapeHtml(approval.question)}</b>`,
      approval.summary && escapeHtml(approval.summary),
      approval.reason && `<i>${escapeHtml(approval.reason)}</i>`,
    ].filter(Boolean).join('\n');
    const rawDetail = approval.detail.slice(0, 1500);
    if (!rawDetail) return prefix;

    // Reserve headroom so editing the card with a decision footer still fits within 4096 chars.
    const budget = Math.max(0, 4000 - prefix.length - 12);
    let cut = rawDetail.length;
    while (cut > 0 && escapeHtml(rawDetail.slice(0, cut)).length > budget) cut = Math.floor(cut * 0.85);
    return `${prefix}\n<pre>${escapeHtml(rawDetail.slice(0, cut))}</pre>`;
  }

  private botsKeyboard(bots: ReturnType<TelegramPort['bots']>, activeId?: string): InlineKeyboard {
    return { inline_keyboard: bots.map((b) => [{ text: `${b.name} (${b.status})${b.id === activeId ? ' [current]' : ''}`, callback_data: `b:${b.id}` }]) };
  }

  private async api<T>(method: string, body: Record<string, unknown> | FormData, signal: AbortSignal, timeoutMs = 30_000): Promise<T> {
    let failure: unknown;
    try {
      const res = await fetch(`${this.apiBase}/bot${this.opts.token}/${method}`, {
        method: 'POST',
        ...(body instanceof FormData ? { body } : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
      });
      const raw = await res.text();
      let data: { ok?: boolean; result?: T; error_code?: number; description?: string; parameters?: { retry_after?: number } } | undefined;
      try { data = JSON.parse(raw) as NonNullable<typeof data>; } catch { /* non-JSON gateway error */ }
      if (res.ok && data?.ok) return data.result as T;
      const headerRetry = Number(res.headers.get('retry-after'));
      const retryAfter = data?.parameters?.retry_after ?? (headerRetry > 0 ? headerRetry : undefined);
      throw new TelegramApiError(data?.error_code ?? res.status, data?.description ?? (raw.slice(0, 300) || res.statusText || 'request failed'), this.opts.token, retryAfter);
    } catch (err) {
      // Build a scrubbed error rather than chaining `cause`, which may hold the token URL.
      failure = err instanceof TelegramApiError || signal.aborted ? err : new Error(scrubError(err, this.opts.token));
    }
    throw failure;
  }

  private callHtml<T>(method: 'sendMessage' | 'editMessageText', params: Record<string, unknown>, html: string, signal: AbortSignal): Promise<T> {
    return this.api<T>(method, { ...params, text: html, parse_mode: 'HTML' }, signal).catch((err) => {
      if (!isHtmlParseError(err)) throw err;
      return this.api<T>(method, { ...params, text: htmlToPlainText(html) }, signal);
    });
  }

  private handleUnauthorized(err: TelegramApiError): void {
    this.drainWake?.abort();
    this.abort?.abort();
    log('error', 'telegram.unauthorized', { error: err.description });
    this.emitStatus({ state: 'error', error: 'Invalid Telegram bot token (401 Unauthorized). Check the token from @BotFather.' });
  }

  private async pollLoop(signal: AbortSignal): Promise<void> {
    if (!this.opts.token.trim()) {
      this.abort?.abort();
      return this.emitStatus({ state: 'error', error: 'Missing Telegram bot token.' });
    }

    let attempt = 0;
    while (!signal.aborted) {
      try {
        if (!this.bootstrapped) {
          this.botUsername = (await this.api<TgUser>('getMe', {}, signal)).username ?? this.botUsername;
          await this.api('setMyCommands', { commands: BOT_COMMANDS }, signal).catch((err) => {
            if (err instanceof TelegramApiError && err.status === 401) throw err;
            if (!signal.aborted) log('warn', 'telegram.set_commands_failed', { error: scrubError(err, this.opts.token) });
          });
          this.bootstrapped = true;
          attempt = 0;
          this.emitHealthyStatus();
        }

        const updates = await this.api<TgUpdate[]>('getUpdates', {
          timeout: 50,
          allowed_updates: ['message', 'callback_query'],
          ...(this.state.offset !== undefined ? { offset: this.state.offset } : {}),
        }, signal, 65_000);
        attempt = 0;
        this.emitHealthyStatus();
        this.drainWake?.abort();

        for (const update of updates) {
          if (signal.aborted) return;
          if (this.state.offset !== undefined && update.update_id < this.state.offset) continue;
          try {
            if (update.message && this.state.chatId === undefined) this.handleUnpairedMessage(update.message);
            else if (update.message) await this.handlePairedMessage(update.message, signal);
            else if (update.callback_query && this.state.chatId !== undefined) await this.handleCallbackQuery(update.callback_query, signal);
          } catch (err) {
            if (signal.aborted) return;
            log('warn', 'telegram.update_failed', { updateId: update.update_id, error: scrubError(err, this.opts.token) });
          }
          if (signal.aborted) return;
          // Persist offset only after handling finishes so restarts never skip or replay an update.
          this.state.offset = update.update_id + 1;
          this.opts.save({ ...this.state });
        }
      } catch (err) {
        if (signal.aborted) return;
        const code = err instanceof TelegramApiError ? err.status : 0;
        if (code === 401) return this.handleUnauthorized(err as TelegramApiError);
        const waitMs = retryAfterMs(err) ?? Math.min(60_000, 1_000 * 2 ** Math.min(attempt++, 6));
        const base = this.botUsername ? { botUsername: this.botUsername } : {};
        if (code === 409) {
          log('warn', 'telegram.conflict', { error: (err as TelegramApiError).description, retryInMs: waitMs });
          this.emitStatus({ state: 'error', ...base, error: 'Another Telegram poller is already running for this bot (409 conflict); retrying.' });
        } else if (code === 429) {
          log('warn', 'telegram.rate_limited', { retryInMs: waitMs });
        } else {
          log('warn', this.bootstrapped ? 'telegram.poll_failed' : 'telegram.bootstrap_failed', { error: scrubError(err, this.opts.token), retryInMs: waitMs });
          this.emitStatus({ state: 'connecting', ...base });
        }
        await sleep(waitMs, signal);
      }
    }
  }

  private async typingLoop(signal: AbortSignal): Promise<void> {
    let lastAt = 0;
    let lastChat: number | undefined;
    while (!signal.aborted) {
      const chatId = this.state.chatId;
      if (chatId !== lastChat) { lastChat = chatId; lastAt = 0; }
      if (this.bootstrapped && chatId !== undefined && this.currentBot()?.status === 'working' && Date.now() - lastAt >= 4_000) {
        lastAt = Date.now();
        await this.api('sendChatAction', { chat_id: chatId, action: 'typing' }, signal).catch((err) => {
          if (err instanceof TelegramApiError && err.status === 401) this.handleUnauthorized(err);
          else if (!signal.aborted) log('warn', 'telegram.typing_failed', { error: scrubError(err, this.opts.token) });
        });
      }
      await sleep(250, signal);
    }
  }

  private handleUnpairedMessage(msg: TgMessage): void {
    const expected = this.state.pairingCode;
    const isPrivateSelf = msg.chat.type === 'private' && msg.from && !msg.from.is_bot && msg.from.id === msg.chat.id && !isForwardedFromOther(msg);
    if (isPrivateSelf && expected && typeof msg.text === 'string' && codesEqual(msg.text, expected)) {
      const who = msg.from ?? msg.chat;
      const bots = this.opts.port.bots();
      const pairedName = [who.first_name, who.last_name].filter(Boolean).join(' ').trim() || (who.username ? `@${who.username}` : String(msg.chat.id));
      this.wrongAttempts = 0;
      this.state = { ...this.state, chatId: msg.chat.id, pairedName, ...(bots.length === 1 && !this.state.botId ? { botId: bots[0]!.id } : {}) };
      delete this.state.pairingCode;
      this.opts.save({ ...this.state });
      this.emitHealthyStatus();
      const active = this.currentBot();
      return this.enqueueHtml(msg.chat.id, 'sendMessage', {}, active
        ? `Paired with Halo Bot. Active bot: <b>${escapeHtml(active.name)}</b>. Send /help for commands.`
        : 'Paired with Halo Bot. Send /bots to pick a bot or /help for commands.');
    }

    // Wrong codes from anywhere share one counter so multiple accounts cannot brute-force it.
    if (++this.wrongAttempts >= 5) {
      this.wrongAttempts = 0;
      this.state.pairingCode = generatePairingCode(this.state.pairingCode);
      this.opts.save({ ...this.state });
      this.emitHealthyStatus();
    }
  }

  private async handlePairedMessage(msg: TgMessage, signal: AbortSignal): Promise<void> {
    const chatId = this.state.chatId;
    if (chatId === undefined || msg.chat.type !== 'private' || msg.chat.id !== chatId) return;
    if (!msg.from || msg.from.is_bot || msg.from.id !== chatId || isForwardedFromOther(msg, chatId)) return;

    const rawText = msg.text ?? msg.caption ?? '';
    const trimmed = rawText.trim();
    const cmd = msg.text !== undefined ? /^\/([a-z0-9_]+)(?:@([a-z0-9_]+))?(?:\s+[\s\S]*)?$/i.exec(trimmed) : null;
    if (cmd) {
      if (cmd[2] && this.botUsername && cmd[2].toLowerCase() !== this.botUsername.toLowerCase()) return;
      return this.handleCommand(chatId, cmd[1]!.toLowerCase());
    }

    const media = this.extractMedia(msg);
    if (!trimmed && !media) return;
    const target = this.resolveTarget(rawText, msg.reply_to_message?.message_id);
    if (!target) {
      const bots = this.opts.port.bots();
      return this.enqueueHtml(chatId, 'sendMessage', bots.length ? { reply_markup: this.botsKeyboard(bots) } : {},
        bots.length ? 'No active bot selected. Pick one below:' : 'No bots are set up in Halo yet.');
    }
    const downloaded = media ? await this.downloadMedia(chatId, target.bot.id, media, signal) : null;
    if (!media || downloaded) this.opts.port.send(target.bot.id, target.text, downloaded ? [downloaded] : []);
  }

  private handleCommand(chatId: number, command: string): void {
    const reply = (html: string, extra: Record<string, unknown> = {}) => this.enqueueHtml(chatId, 'sendMessage', extra, html);
    const botLine = (b: { name: string; status: string }, note = '') => `• <b>${escapeHtml(b.name)}</b> — ${escapeHtml(b.status)}${note}`;
    if (command === 'bots') {
      const bots = this.opts.port.bots();
      if (!bots.length) return reply('No bots are set up in Halo yet.');
      const active = this.currentBot();
      const lines = bots.map((b) => botLine(b, active?.id === b.id ? ' (current)' : ''));
      return reply(`<b>Bots</b>\n${lines.join('\n')}`, { reply_markup: this.botsKeyboard(bots, active?.id) });
    }
    if (command === 'stop') {
      const active = this.currentBot();
      if (!active) return reply('No active bot selected. Use /bots to pick one.');
      this.opts.port.stop(active.id);
      return reply(`Stopped <b>${escapeHtml(active.name)}</b>.`);
    }
    if (command === 'status') {
      const busy = this.opts.port.bots().filter((b) => b.status === 'working' || b.status === 'waiting');
      const approvals = this.opts.port.approvals();
      const botPart = busy.length ? `<b>Active bots</b>\n${busy.map((b) => botLine(b)).join('\n')}` : 'No bots are currently working or waiting.';
      const appPart = approvals.length
        ? `<b>Pending approvals (${approvals.length})</b>\n${approvals.map((a) => `• <b>${escapeHtml(a.agentName)}</b>: ${escapeHtml(a.summary || a.question)}`).join('\n')}`
        : 'No pending approvals.';
      return reply(`${botPart}\n\n${appPart}`);
    }
    if (command === 'help' || command === 'start') {
      const list = BOT_COMMANDS.map((c) => `• /${c.command} — ${c.description}`).join('\n');
      return reply(`<b>Halo Bot commands</b>\n${list}\n\nStart a message with <code>@Name </code> or reply to a bot message to talk to that bot without switching.`);
    }
    reply('Unknown command. Send /help to see available commands.');
  }

  private resolveTarget(text: string, replyToId?: number) {
    const bots = this.opts.port.bots();
    if (text.startsWith('@')) {
      const lower = text.toLowerCase();
      for (const bot of [...bots].sort((a, b) => b.name.length - a.name.length)) {
        const prefix = `@${bot.name.toLowerCase()}`;
        if (lower.startsWith(prefix) && /\s/.test(text[prefix.length] ?? '')) return { bot, text: text.slice(prefix.length).trimStart() };
      }
    }
    const chosen = (replyToId !== undefined ? bots.find((b) => b.id === this.sentByBot.get(replyToId)) : undefined) ?? this.currentBot();
    return chosen ? { bot: chosen, text } : null;
  }

  private extractMedia(msg: TgMessage): MediaRef | null {
    if (msg.photo?.length) {
      const area = (p: { width?: number; height?: number }) => (p.width ?? 0) * (p.height ?? 0);
      const best = msg.photo.reduce((a, b) => (area(b) > area(a) || (area(a) === 0 && area(b) === 0 && (b.file_size ?? 0) >= (a.file_size ?? 0)) ? b : a));
      return { kind: 'photo', fileId: best.file_id, fileSize: best.file_size, fallbackExt: '.jpg' };
    }
    if (msg.document) return { kind: 'doc', fileId: msg.document.file_id, fileSize: msg.document.file_size, senderName: msg.document.file_name, fallbackExt: '.bin' };
    return msg.voice ? { kind: 'voice', fileId: msg.voice.file_id, fileSize: msg.voice.file_size, fallbackExt: '.ogg' } : null;
  }

  private async downloadMedia(chatId: number, botId: string, media: MediaRef, signal: AbortSignal) {
    const reject = (msg: string) => { this.enqueueHtml(chatId, 'sendMessage', {}, msg); return null; };
    const tooLarge = 'That file is larger than the 20 MB limit and was not downloaded.';
    const over = (n?: number | null) => Number(n) > MAX_FILE_BYTES;
    if (over(media.fileSize)) return reject(tooLarge);

    try {
      const info = await this.api<{ file_size?: number; file_path?: string }>('getFile', { file_id: media.fileId }, signal);
      if (over(info.file_size)) return reject(tooLarge);
      const segments = (info.file_path ?? '').replace(/^\/+/, '').split('/').filter(Boolean);
      if (!segments.length || segments.some((s) => s === '.' || s === '..')) return reject('Telegram did not provide a valid download path for that file.');

      const url = `${this.apiBase}/file/bot${this.opts.token}/${segments.map(encodeURIComponent).join('/')}`;
      const res = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      if (over(Number(res.headers.get('content-length')))) { await res.body?.cancel().catch(() => {}); return reject(tooLarge); }

      const chunks: Uint8Array[] = [];
      let total = 0;
      for (const reader = res.body?.getReader(); reader; ) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && over((total += value.byteLength))) { await reader.cancel().catch(() => {}); return reject(tooLarge); }
        if (value) chunks.push(value);
      }
      const data = Buffer.concat(chunks, total);
      const dir = this.opts.port.inboxDir(botId);
      await mkdir(dir, { recursive: true });
      const target = safeInboxFile(dir, media, info.file_path);
      await writeFile(target.path, data, { flag: 'wx' });
      return { ...target, size: data.byteLength };
    } catch (err) {
      if (signal.aborted) return null;
      log('warn', 'telegram.download_failed', { error: scrubError(err, this.opts.token) });
      return reject('Could not download that file from Telegram.');
    }
  }

  private async handleCallbackQuery(cq: NonNullable<TgUpdate['callback_query']>, signal: AbortSignal): Promise<void> {
    const chatId = this.state.chatId;
    // Both the user pressing the button and the chat holding the message must be the paired private chat.
    if (chatId === undefined || !cq.from || cq.from.is_bot || cq.from.id !== chatId) return;
    if (!cq.message || cq.message.chat.type !== 'private' || cq.message.chat.id !== chatId) return;

    const answer = (text: string) => this.api('answerCallbackQuery', { callback_query_id: cq.id, text }, signal)
      .catch((err) => { if (!signal.aborted) log('warn', 'telegram.answer_callback_failed', { error: scrubError(err, this.opts.token) }); });
    const edit = (html: string, reply_markup: InlineKeyboard = { inline_keyboard: [] }) =>
      this.enqueueHtml(chatId, 'editMessageText', { message_id: cq.message!.message_id, reply_markup }, html);
    const data = cq.data ?? '';

    if (data.startsWith('b:')) {
      const bots = this.opts.port.bots();
      const chosen = bots.find((b) => b.id === data.slice(2));
      if (!chosen) {
        await answer('That bot is no longer available.');
        return edit('That bot is no longer available.');
      }
      this.state.botId = chosen.id;
      this.opts.save({ ...this.state });
      await answer(`Switched to ${chosen.name}`);
      return edit(`Active bot: <b>${escapeHtml(chosen.name)}</b> (${escapeHtml(chosen.status)})`, this.botsKeyboard(bots, chosen.id));
    }

    const match = /^a:([oan]):(.+)$/.exec(data);
    if (!match) return;
    const [decision, label] = ({ o: ['once', 'Allowed once.'], a: ['always', 'Always allowed.'], n: ['no', 'Not allowed.'] } as const)[match[1] as 'o' | 'a' | 'n'];
    const approvalId = match[2]!;
    const pending = this.opts.port.approvals().find((a) => a.id === approvalId);
    const existing = this.approvalCards.get(approvalId);

    if (!pending || existing?.decided !== undefined) {
      await answer('Already answered.');
      const base = existing?.htmlBase ?? (cq.message.text ? escapeHtml(cq.message.text.slice(0, 3500)) : 'Approval request');
      return edit(decidedText(base, existing?.decided ? `Already answered (${existing.decided})` : 'Already answered.'));
    }
    if (decision === 'always' && !pending.rememberable) return void await answer('This approval cannot be remembered.');

    const card: ApprovalCard = { ...(existing ?? { chatId, htmlBase: this.formatApprovalBase(pending) }), messageId: cq.message.message_id, decided: label };
    this.approvalCards.set(approvalId, card);
    this.opts.port.resolve(approvalId, decision);
    await answer(label);
    edit(decidedText(card.htmlBase, label));
  }

  private enqueue(run: (signal: AbortSignal) => Promise<void>): void {
    if (this.queue.length >= QUEUE_MAX_SIZE) {
      this.queue.shift();
      this.droppedCount += 1;
    }
    this.queue.push(run);
    if (!this.drainTask && this.active) this.drainTask = this.drainLoop(this.abort!.signal);
  }

  private enqueueHtml(chatId: number, method: 'sendMessage' | 'editMessageText', extra: Record<string, unknown>, html: string, botId?: string): void {
    this.enqueue(async (signal) => {
      if (this.state.chatId !== chatId) return;
      const sent = await this.callHtml<TgMessage>(method, { chat_id: chatId, ...extra }, html, signal);
      if (sent && botId) this.recordSentBot(sent.message_id, botId);
    });
  }

  private enqueuePhoto(chatId: number, filePath: string, botId: string, captionHtml?: string): void {
    this.enqueue(async (signal) => {
      if (this.state.chatId !== chatId) return;
      const bytes = await readFile(filePath).catch((err) => {
        log('warn', 'telegram.photo_read_failed', { error: scrubError(err, this.opts.token) });
        return null;
      });
      if (!bytes) return;
      const send = (plain: boolean) => {
        const form = new FormData();
        form.append('chat_id', String(chatId));
        form.append('photo', new Blob([new Uint8Array(bytes)]), basename(filePath) || 'image.png');
        if (captionHtml) form.append('caption', plain ? htmlToPlainText(captionHtml) : captionHtml);
        if (captionHtml && !plain) form.append('parse_mode', 'HTML');
        return this.api<TgMessage>('sendPhoto', form, signal);
      };
      const sent = await send(false).catch((err) => {
        if (!captionHtml || !isHtmlParseError(err)) throw err;
        return send(true);
      });
      if (sent?.message_id) this.recordSentBot(sent.message_id, botId);
    });
  }

  private async drainLoop(signal: AbortSignal): Promise<void> {
    let retryAttempt = 0;
    try {
      while (!signal.aborted && (this.droppedCount > 0 || this.queue.length > 0)) {
        for (let wait; !signal.aborted && (wait = QUEUE_INTERVAL_MS - (Date.now() - this.lastSentAt)) > 0; ) await sleep(wait, signal);
        if (signal.aborted) return;

        // Re-check after waiting so any overflow during the pause folds into one drop notice.
        const isNotice = this.droppedCount > 0 && this.state.chatId !== undefined;
        const dropped = isNotice ? this.droppedCount : 0;
        const current = isNotice ? null : (this.queue.shift() ?? null);
        if (!isNotice && !current) return;

        try {
          if (isNotice) {
            await this.api('sendMessage', { chat_id: this.state.chatId!, text: `${dropped} earlier ${dropped === 1 ? 'message was' : 'messages were'} dropped because the outgoing queue reached ${QUEUE_MAX_SIZE}.` }, signal);
            this.droppedCount = Math.max(0, this.droppedCount - dropped);
          } else {
            await current!(signal);
          }
          this.lastSentAt = Date.now();
          retryAttempt = 0;
        } catch (err) {
          if (signal.aborted) return;
          const code = err instanceof TelegramApiError ? err.status : 0;
          if (code === 401) return this.handleUnauthorized(err as TelegramApiError);
          if (code >= 400 && code < 500 && ![408, 409, 429].includes(code)) {
            log('warn', 'telegram.send_rejected', { error: scrubError(err, this.opts.token) });
            if (isNotice) this.droppedCount = Math.max(0, this.droppedCount - dropped);
            retryAttempt = 0;
            continue;
          }
          // Put the failed item back at the front unless unpair cleared the chat while it was in flight.
          if (current && this.state.chatId !== undefined) {
            if (this.queue.length >= QUEUE_MAX_SIZE) this.droppedCount += 1;
            else this.queue.unshift(current);
          }
          const waitMs = retryAfterMs(err) ?? Math.min(15_000, 250 * 2 ** Math.min(retryAttempt++, 6));
          log('warn', 'telegram.send_retry', { error: scrubError(err, this.opts.token), retryInMs: waitMs });
          this.drainWake = new AbortController();
          await sleep(waitMs, AbortSignal.any([signal, this.drainWake.signal]));
          this.drainWake = null;
        }
      }
    } finally {
      this.drainTask = null;
    }
  }
}
