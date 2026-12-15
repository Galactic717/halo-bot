// What one request to the model is made of, kept inside its window and kept the same from call to call.
import { complete, forgetServerInfo, knownServerInfo, isLocalKind, providerKind, type ChatMessage } from './provider.ts';
import { compactHistory, dropOldest, estimateTokens, repairHistory, trimOldResults } from './history.ts';
import { log } from './log.ts';
import type { Settings } from './types.ts';

type Provider = Settings['provider'];

/** The cheap model for chores when one is set, the bot's own otherwise. */
export function helperOf(provider: Provider): Provider {
  return provider.helperModel ? { ...provider, model: provider.helperModel } : provider;
}

const UNKNOWN_LOCAL_WINDOW = 16_384;
const UNKNOWN_HOSTED_WINDOW = 64_000;
/** More than this is slower and dearer without making the answers better; old results go first anyway. */
const MOST_HISTORY = { local: 48_000, hosted: 100_000 };
/** Room for the answer itself. */
const ANSWER_ROOM = 4096;

/**
 * How many tokens of conversation to keep for this model.
 *
 * Read off the server unless the user set a number. A fixed 12,000 made a model with a window of
 * 114,688 forget its work ten times over, and overflowed one that was started with 8,192.
 */
export async function historyBudget(provider: Provider, fixedTokens: number): Promise<number> {
  if (provider.contextBudget > 0) return provider.contextBudget;
  const local = isLocalKind(providerKind(provider.baseUrl));
  const window = (await knownServerInfo(provider)).contextWindow ?? (local ? UNKNOWN_LOCAL_WINDOW : UNKNOWN_HOSTED_WINDOW);
  const room = window - fixedTokens - Math.min(ANSWER_ROOM, window * 0.2);
  return Math.max(1500, Math.floor(Math.min(room * 0.9, local ? MOST_HISTORY.local : MOST_HISTORY.hosted)));
}

/** Whether pictures should be sent: the user's switch, and a model that can see. */
export async function canSee(provider: Provider): Promise<boolean> {
  return provider.vision && (await knownServerInfo(provider)).vision !== false;
}

/**
 * Makes a conversation fit, doing the least that works: nothing, then shortening what old tools
 * brought back, then folding old turns into a summary, then dropping the oldest.
 *
 * Returns the same array when nothing had to change. When something does, it goes well below the
 * budget, not just under it: every change costs a local server a full re-read of the prompt, so it
 * should happen once in a long while and not on every step from here on.
 */
export async function fitHistory(
  provider: Provider,
  messages: ChatMessage[],
  opts: { fixedTokens: number; signal?: AbortSignal; /** The server has already refused the length, so the estimate is wrong about it. */ refused?: boolean },
): Promise<{ messages: ChatMessage[]; did: 'nothing' | 'trimmed' | 'summarised' | 'dropped' }> {
  if (opts.refused) forgetServerInfo();
  const budget = await historyBudget(provider, opts.fixedTokens);
  const size = estimateTokens(messages);
  if (!opts.refused && size <= budget) return { messages, did: 'nothing' };
  // The server's word against the estimate: aim for what it would have accepted, with room to spare.
  const target = Math.floor((opts.refused ? Math.min(budget, size) * 0.6 : budget) * 0.6);

  const shorter = trimOldResults(messages);
  if (shorter.trimmed > 0 && estimateTokens(shorter.messages) <= target) return { messages: shorter.messages, did: 'trimmed' };

  for (const keepLast of [12, 6]) {
    const folded = await compactHistory(helperOf(provider), shorter.messages, {
      keepLast,
      maxChars: Math.max(12_000, Math.min(60_000, budget * 2)),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    // After a refusal the budget is known to be wrong, and only the target means anything.
    if (folded.compacted && estimateTokens(folded.messages) <= (opts.refused ? target : Math.max(target, budget * 0.8))) return { messages: folded.messages, did: 'summarised' };
  }
  log('warn', 'history.dropped', { tokens: size, budget });
  return { messages: dropOldest(shorter.messages, target), did: 'dropped' };
}

export { complete, estimateTokens, repairHistory };
