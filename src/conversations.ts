// What is on screen of each conversation, kept outside React. A bot that streams changes one message
// several times a second; held in the root component, each change drew the whole window again.
import { useEffect, useSyncExternalStore } from 'react';
import type { HaloEvent, Message } from '../host/types';

export interface View {
  messages: Message[];
  /** Whether there is more above the first message shown. */
  more: boolean;
  /** Whether it was read off disk. A bot in the background writes into a view nobody has opened. */
  loaded: boolean;
  /** The model's reasoning while there is nothing else to show. */
  thinking: string;
}

export interface Preview {
  text: string;
  at: number;
  fromAgentId?: string;
}

const EMPTY: View = { messages: [], more: false, loaded: false, thinking: '' };
/** What stays in memory of a conversation once another one is open. */
const KEPT = 60;

const views = new Map<string, View>();
const previews = new Map<string, Preview>();
const watchers = new Map<string, Set<() => void>>();
const changed = new Set<string>();
let scheduled = false;

const previewKey = (id: string) => `preview:${id}`;

function watch(key: string, listener: () => void) {
  const set = watchers.get(key) ?? new Set();
  watchers.set(key, set.add(listener));
  return () => {
    set.delete(listener);
    if (set.size === 0) watchers.delete(key);
  };
}

/** Tells whoever is looking, at most once per frame however many events came in. */
function announce(key: string) {
  changed.add(key);
  if (scheduled) return;
  scheduled = true;
  const tell = () => {
    scheduled = false;
    const keys = [...changed];
    changed.clear();
    for (const k of keys) for (const listener of [...(watchers.get(k) ?? [])]) listener();
  };
  // A hidden window has no frames, and must still be right when it comes back.
  if (document.hidden) setTimeout(tell, 200);
  else requestAnimationFrame(tell);
}

function set(id: string, patch: Partial<View>) {
  views.set(id, { ...(views.get(id) ?? EMPTY), ...patch });
  announce(id);
}

function setPreview(id: string, preview: Preview) {
  previews.set(id, preview);
  announce(previewKey(id));
}

function change(id: string, messageId: string, edit: (message: Message) => Message) {
  const view = views.get(id);
  const at = view?.messages.findLastIndex((m) => m.id === messageId) ?? -1;
  if (!view || at < 0) return undefined;
  const messages = view.messages.slice();
  messages[at] = edit(messages[at]!);
  set(id, { messages });
  return messages[at];
}

/** Takes in what happened to a conversation; says whether the event was about one. */
export function hear(event: HaloEvent): boolean {
  switch (event.type) {
    case 'message': {
      const { message } = event;
      const { messages } = views.get(message.agentId) ?? EMPTY;
      if (!messages.some((m) => m.id === message.id)) set(message.agentId, { messages: [...messages, message], ...(message.text ? { thinking: '' } : {}) });
      if (message.text.trim() && !message.event) setPreview(message.agentId, { text: message.text.slice(0, 200), at: message.createdAt, ...(message.fromAgentId ? { fromAgentId: message.fromAgentId } : {}) });
      return true;
    }
    case 'message.patch': {
      const next = change(event.agentId, event.messageId, (m) => ({
        ...m,
        ...(event.text !== undefined ? { text: event.text } : {}),
        ...(event.reactions ? { reactions: event.reactions } : {}),
        ...(event.widget ? { widget: event.widget } : {}),
      }));
      if (next && event.text?.trim()) setPreview(event.agentId, { text: event.text.slice(0, 200), at: next.createdAt, ...(next.fromAgentId ? { fromAgentId: next.fromAgentId } : {}) });
      return true;
    }
    case 'message.removed': {
      const view = views.get(event.agentId);
      if (view) set(event.agentId, { messages: view.messages.filter((m) => m.id !== event.messageId) });
      return true;
    }
    case 'tool':
      change(event.agentId, event.messageId, (m) => {
        const calls = m.toolCalls ?? [];
        const known = calls.some((c) => c.id === event.call.id);
        return { ...m, toolCalls: known ? calls.map((c) => (c.id === event.call.id ? event.call : c)) : [...calls, event.call] };
      });
      return true;
    case 'thinking':
      if (views.get(event.agentId)?.loaded) set(event.agentId, { thinking: event.text });
      return true;
    default:
      return false;
  }
}

const reading = new Set<string>();

/** Reads the latest messages, or the ones above those already here. */
export async function loadMore(id: string): Promise<void> {
  const view = views.get(id) ?? EMPTY;
  if (reading.has(id) || (view.loaded && !view.more)) return;
  reading.add(id);
  try {
    const before = view.loaded ? view.messages[0]?.id : undefined;
    const page = await window.halo.transcript(id, before);
    // Left and trimmed meanwhile: these would go in above a gap. Scrolling up asks again.
    if (before && views.get(id)?.messages[0]?.id !== before) return;
    // What arrived while the file was being read is kept, not overwritten.
    const live = views.get(id)?.messages ?? [];
    const known = new Set(page.messages.map((m) => m.id));
    set(id, { messages: [...page.messages, ...live.filter((m) => !known.has(m.id))], more: page.more, loaded: true });
  } finally {
    reading.delete(id);
  }
}

export function forgetConversation(id: string) {
  views.delete(id);
  previews.delete(id);
}

export async function loadPreviews(): Promise<void> {
  for (const [id, preview] of Object.entries(await window.halo.previews())) if (!previews.has(id)) setPreview(id, preview);
}

/** The conversation as it is on screen, kept up to date. */
export function useConversation(id: string): View {
  const view = useSyncExternalStore(
    (listener) => watch(id, listener),
    () => views.get(id) ?? EMPTY,
  );
  useEffect(() => {
    if (!id) return undefined;
    if (!views.get(id)?.loaded) void loadMore(id);
    return () => {
      // Left behind: keep the end of it, so twenty long conversations are not all held at once.
      const left = views.get(id);
      if (left && left.messages.length > KEPT) views.set(id, { ...left, messages: left.messages.slice(-KEPT), more: true });
    };
  }, [id]);
  return view;
}

export function usePreview(id: string): Preview | undefined {
  return useSyncExternalStore(
    (listener) => watch(previewKey(id), listener),
    () => previews.get(id),
  );
}
