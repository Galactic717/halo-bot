// The model's side of a conversation: how big it is, whether it is well formed, and how it is made to fit.
import { complete, type ChatMessage } from './provider.ts';
import { omit } from './omit.ts';
import type { Settings } from './types.ts';

/** What one attached picture costs, roughly. Vision models charge a few hundred to a thousand tokens. */
const IMAGE_TOKENS = 1000;

/**
 * Four characters a token holds for English and code and is badly wrong for everything else: the same
 * rule undercounts Ukrainian by a third (3,700 characters are 1,201 Gemma tokens, not 925), and an
 * undercounted conversation is the one that overflows.
 */
export function textTokens(text: string): number {
  let ascii = 0;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) < 128) ascii++;
  return Math.ceil(ascii / 4 + (text.length - ascii) / 2.8);
}

export function estimateTokens(messages: ChatMessage[]): number {
  let tokens = 0;
  for (const message of messages) {
    tokens += 6 + textTokens(message.content ?? '') + (message.images?.length ?? 0) * IMAGE_TOKENS;
    for (const call of message.tool_calls ?? []) tokens += 8 + textTokens(call.function.name + call.function.arguments);
  }
  return tokens;
}

const INTERRUPTED = '(interrupted before it finished; there is no result)';

/**
 * Every tool call answered, every answer asked for.
 *
 * Stop pressed between two calls, a crash, or a message that arrived in the middle leaves a call with
 * no result. A strict server answers that with a 400 on every later turn, and the bot is dead until
 * somebody deletes its history; a lenient one lets the model wait for a result that never comes.
 */
export function repairHistory(messages: ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]!;
    if (message.role === 'tool') continue; // taken with its call below, or orphaned
    out.push(message);
    if (message.role !== 'assistant' || !message.tool_calls?.length) continue;
    const results = new Map<string, ChatMessage>();
    for (let j = i + 1; j < messages.length && messages[j]!.role !== 'assistant'; j++) {
      const later = messages[j]!;
      if (later.role === 'tool' && later.tool_call_id && !results.has(later.tool_call_id)) results.set(later.tool_call_id, later);
    }
    for (const call of message.tool_calls) {
      out.push(results.get(call.id) ?? { role: 'tool', tool_call_id: call.id, name: call.function.name, content: INTERRUPTED });
    }
  }
  return out;
}

/** Tool results this recent are left alone: the model is still working with them. */
const KEEP_RESULTS = 6;
const LONG_RESULT = 1500;
const KEPT_HEAD = 400;

/**
 * Shortens what old tools brought back, without asking a model anything.
 *
 * Most of a long job is pages and files the bot has already used. Dropping their bodies keeps every
 * step it took and every conclusion it wrote down, and a page can be opened again.
 */
export function trimOldResults(messages: ChatMessage[]): { messages: ChatMessage[]; trimmed: number } {
  let seen = 0;
  let trimmed = 0;
  const out = [...messages];
  for (let i = out.length - 1; i >= 0; i--) {
    const message = out[i]!;
    const bulky = message.role === 'tool' ? message.content.length > LONG_RESULT : Boolean(message.images?.length);
    if (message.role === 'tool' || message.images?.length) seen++;
    if (seen <= KEEP_RESULTS || !bulky) continue;
    trimmed++;
    if (message.role === 'tool') {
      const dropped = message.content.length - KEPT_HEAD;
      out[i] = { ...message, content: `${message.content.slice(0, KEPT_HEAD)}\n[… ${dropped} more characters dropped to save room. Open it again if you need it.]` };
    } else {
      out[i] = { ...omit(message, 'images'), content: `${message.content}\n[a picture was here; take another if you need it]`.trim() };
    }
  }
  return { messages: out, trimmed };
}

const SUMMARY_MARKER = '[conversation so far]';

export function isSummary(message: ChatMessage): boolean {
  return message.role !== 'assistant' && message.content.startsWith(SUMMARY_MARKER);
}

/** Something the user said, as opposed to a summary, a picture or a nudge that travels in the same role. */
function isRequest(message: ChatMessage): boolean {
  return message.role === 'user' && !isSummary(message) && !/^\[(?:Halo\]|What that looked like)/.test(message.content);
}

const SUMMARY_SYSTEM = [
  'You compact an assistant conversation so it can keep going in a smaller context.',
  'Write a dense summary of what happened, in this order:',
  '1. What the user asked for and any standing preferences or constraints they stated.',
  '2. What was actually done, with concrete results: file paths, urls, names, numbers, commands that worked.',
  '3. What is still open or was promised, and the very next step.',
  'Keep every fact that a future turn would need. Drop pleasantries, retries and dead ends.',
  'No preamble, no headings, under 500 words.',
].join('\n');

export interface CompactionResult {
  messages: ChatMessage[];
  compacted: boolean;
}

/** The beginning and the end of a long transcript: what was asked, and where things stand. */
function bothEnds(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.25);
  return `${text.slice(0, head)}\n[…]\n${text.slice(head - max)}`;
}

/**
 * Keeps the tail verbatim and folds everything older into one summary.
 *
 * The request being worked on always survives word for word. In one long job it is the oldest message
 * there is, and folding it away left the model with a summary and nobody asking for anything.
 */
export async function compactHistory(
  provider: Settings['provider'],
  messages: ChatMessage[],
  options: { keepLast: number; maxChars?: number; signal?: AbortSignal },
): Promise<CompactionResult> {
  let cut = messages.length - options.keepLast;
  // The tail starts on a turn, never on the results of a call that was folded away.
  while (cut > 0 && messages[cut]?.role === 'tool') cut--;
  if (cut < 2) return { messages, compacted: false };

  const older = messages.slice(0, cut);
  const tail = messages.slice(cut);
  const previous = older.find(isSummary)?.content.slice(SUMMARY_MARKER.length).trim() ?? '';
  const request = tail.some(isRequest) ? undefined : older.findLast(isRequest);

  const transcript = older
    .filter((m) => !isSummary(m))
    .map((m) => {
      if (m.role === 'tool') return `tool(${m.name ?? 'result'}): ${m.content.slice(0, 500)}`;
      const calls = (m.tool_calls ?? []).map((c) => `${c.function.name}(${c.function.arguments.slice(0, 300)})`).join(' ');
      return `${m.role}: ${m.content.slice(0, 1500)}${calls ? ` [called ${calls}]` : ''}`;
    })
    .join('\n');

  let summary: string;
  try {
    summary = await complete(
      provider,
      [
        { role: 'system', content: SUMMARY_SYSTEM },
        {
          role: 'user',
          content: [previous ? `Earlier summary:\n${previous}\n` : '', 'Conversation to compact:', bothEnds(transcript, options.maxChars ?? 24_000)].join('\n'),
        },
      ],
      options.signal,
    );
  } catch {
    // Without a summary, dropping history would lose facts silently — keep it as is.
    return { messages, compacted: false };
  }
  if (!summary.trim()) return { messages, compacted: false };

  // A user message, not a second system one: some chat templates allow only one, and only first.
  const note = `${SUMMARY_MARKER}\n${summary.trim()}${request ? `\n\n[what the user asked for, word for word]\n${request.content}` : ''}`;
  return { messages: [{ role: 'user', content: note }, ...tail], compacted: true };
}

/**
 * Last resort when even a summary cannot be had: the oldest part goes, in whole turns, and says so.
 * Losing the beginning is bad; a bot that can never answer again is worse.
 */
export function dropOldest(messages: ChatMessage[], budget: number): ChatMessage[] {
  // What was asked for stays, in a part of the room there is: it is not worth losing the rest over.
  const head = (cut: number): ChatMessage[] => {
    if (cut === 0) return [];
    const request = messages.slice(0, cut).findLast(isRequest)?.content.slice(0, Math.min(4000, Math.floor(budget * 0.8)));
    return [{ role: 'user', content: `${SUMMARY_MARKER}\n(The beginning was dropped to make room.)${request ? `\n${request}` : ''}` }];
  };
  const size = (cut: number) => estimateTokens(head(cut)) + estimateTokens(messages.slice(cut));
  let cut = 0;
  while (cut < messages.length - 2 && size(cut) > budget) {
    cut++;
    while (cut < messages.length - 2 && messages[cut]!.role === 'tool') cut++;
  }
  // Results without the call they answer are thrown away on the next step, so the call stays with them.
  while (cut > 0 && messages[cut]!.role === 'tool') cut--;
  if (size(cut) <= budget) return [...head(cut), ...messages.slice(cut)];

  // One step alone can be too much: then its pictures go, and every part of it is cut to its share.
  const start = head(cut);
  const kept = messages.slice(cut).map((m): ChatMessage => ({ ...omit(m, 'images'), content: m.images?.length ? `${m.content}\n[a picture, dropped to make room]` : m.content }));
  const share = Math.max(60, Math.floor(((budget - estimateTokens(start)) * 2) / kept.length) - 60);
  return [
    ...start,
    ...kept.map((m) => ({
      ...m,
      content: bothEnds(m.content, share),
      ...(m.tool_calls ? { tool_calls: m.tool_calls.map((c) => (c.function.arguments.length > share * 2 ? { ...c, function: { ...c.function, arguments: '{"dropped":"to make room"}' } } : c)) } : {}),
    })),
  ];
}
