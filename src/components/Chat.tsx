import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { Agent, ApprovalRequest, Channel, Message } from '../../host/types';
import { loadMore, useConversation } from '../conversations';
import { ApprovalDock } from './ApprovalDock';
import { Avatar } from './Avatar';
import { Composer } from './Composer';
import { ChevronsRightIcon, ListIcon, MonitorIcon } from './Icons';
import { MessageView } from './MessageView';
import { duration, when } from './ui';

interface ChatProps {
  conversationId: string;
  agent: Agent | null;
  channel: Channel | null;
  members: Agent[];
  allAgents: Agent[];
  approvals: ApprovalRequest[];
  /** What the bot says it is doing right now. */
  note?: string;
  computerOpen: boolean;
  /** A message to scroll to, when the chat was opened from a search. */
  goTo?: string;
  onArrived: () => void;
  onToggleComputer: () => void;
  onOpenDetails: () => void;
}

const IDEAS = [
  'Search the web for X and send me a short sourced summary.',
  'Open a page, pull out the numbers I need and save them as a table.',
  'Every weekday at 09:00, check X and send me one line if it changed.',
];

export function Chat({ conversationId, agent, channel, members, allAgents, approvals, note, computerOpen, goTo, onArrived, onToggleComputer, onOpenDetails }: ChatProps) {
  const { messages, more, loaded, thinking } = useConversation(conversationId);
  const [showSteps, setShowSteps] = useState(false);
  const [insert, setInsert] = useState<string>();
  const name = channel?.name ?? agent?.name ?? '';
  // Waiting for an answer is still in the middle of something, and can be stopped.
  const busy = (channel ? members : agent ? [agent] : []).filter((a) => a.status === 'working' || a.status === 'waiting');

  const send = useCallback(async (text: string, files: NonNullable<Message['attachments']> = []) => void (await window.halo.send(conversationId, text, files)), [conversationId]);
  const quote = useCallback((text: string) => setInsert(`> ${text.slice(0, 500).replace(/\n/g, '\n> ')}\n`), []);
  const inserted = useCallback(() => setInsert(undefined), []);

  return (
    <main className="chat">
      <header className="chat__header">
        <button className="header-agent" onClick={onOpenDetails} aria-label={`About ${name}`}>
          {agent ? <Avatar agent={agent} size={20} /> : <span className="avatar-stack">{members.slice(0, 3).map((m) => <Avatar key={m.id} agent={m} size={18} />)}</span>}
          <span>{name}</span>
        </button>
        <div className="header-actions">
          <button className="icon-button" data-active={showSteps} aria-pressed={showSteps} onClick={() => setShowSteps((v) => !v)} aria-label="Show every step" title="Show every step">
            <ListIcon />
          </button>
          {agent && (
            <button className="icon-button" data-active={computerOpen} aria-pressed={computerOpen} onClick={onToggleComputer} aria-label={`${agent.name}'s browser`} title={`${agent.name}'s browser`}>
              <MonitorIcon />
            </button>
          )}
          <button className="icon-button" onClick={onOpenDetails} aria-label="Toggle details" title="Details">
            <ChevronsRightIcon />
          </button>
        </div>
      </header>

      <Transcript
        conversationId={conversationId}
        messages={messages}
        more={more}
        agent={agent}
        inChannel={Boolean(channel)}
        allAgents={allAgents}
        showSteps={showSteps}
        goTo={goTo}
        onArrived={onArrived}
        onAnswer={send}
        onQuote={quote}
      >
        {loaded && messages.length === 0 && busy.length === 0 && (
          <div className="chat-empty">
            {agent && <Avatar agent={agent} size={44} />}
            <div className="chat-empty__title">{name} is ready</div>
            <div className="chat-empty__hint">Give it something concrete. It works in the background and comes back when it matters.</div>
            <div className="chat-empty__ideas">
              {IDEAS.map((idea) => (
                <button key={idea} className="chat-empty__idea" onClick={() => setInsert(idea)}>
                  {idea}
                </button>
              ))}
            </div>
          </div>
        )}
        {busy.length > 0 && <Working who={busy.map((a) => a.name).join(', ')} note={channel ? undefined : note} thinking={thinking} />}
      </Transcript>

      {approvals[0] && <ApprovalDock key={approvals[0].id} approval={approvals[0]} waiting={approvals.length} />}

      <Composer key={conversationId} conversationId={conversationId} name={name} working={busy.length > 0} onSend={send} onStop={() => void window.halo.stop(conversationId)} insert={insert} onInserted={inserted} />
    </main>
  );
}

/** That something is happening, for how long, and what the model is thinking about while it has nothing to show. */
function Working({ who, note, thinking }: { who: string; note?: string; thinking: string }) {
  const [since] = useState(Date.now);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const seconds = (now - since) / 1000;
  return (
    <div className="status-block" role="status">
      <div className="status-line">
        <span className="spinner" />
        <span className="shimmer">{note ?? `${who} is working`}</span>
        {seconds >= 5 && <span className="status-line__time">{duration(seconds)}</span>}
      </div>
      {thinking && <div className="thinking">{thinking}</div>}
    </div>
  );
}

const dayOf = (at: number) => new Date(at).toDateString();

function Transcript({
  conversationId,
  messages,
  more,
  agent,
  inChannel,
  allAgents,
  showSteps,
  goTo,
  onArrived,
  onAnswer,
  onQuote,
  children,
}: {
  conversationId: string;
  messages: Message[];
  more: boolean;
  agent: Agent | null;
  inChannel: boolean;
  allAgents: Agent[];
  showSteps: boolean;
  goTo?: string;
  onArrived: () => void;
  onAnswer: (value: string) => void;
  onQuote: (text: string) => void;
  children: React.ReactNode;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  /** Whether the end is in view, and so should stay in view as more arrives. */
  const follow = useRef(true);
  const [away, setAway] = useState(false);
  /** The message at the top before older ones went in above it, and where it was. */
  const anchor = useRef<{ id: string; top: number } | null>(null);
  const agentsById = useMemo(() => new Map(allAgents.map((a) => [a.id, a])), [allAgents]);

  const toEnd = useCallback(() => {
    const el = scroller.current!;
    el.scrollTop = el.scrollHeight;
    follow.current = true;
    setAway(false);
  }, []);

  useLayoutEffect(toEnd, [conversationId, toEnd]);

  // Text streams in, pictures load, a card opens: whatever makes the conversation taller, its end stays put.
  useEffect(() => {
    const observer = new ResizeObserver(() => {
      if (follow.current) scroller.current!.scrollTop = scroller.current!.scrollHeight;
    });
    observer.observe(inner.current!);
    observer.observe(scroller.current!);
    return () => observer.disconnect();
  }, []);

  const find = (id: string) => inner.current!.querySelector<HTMLElement>(`[data-message="${CSS.escape(id)}"]`);

  useLayoutEffect(() => {
    const held = anchor.current;
    if (!held || messages[0]?.id === held.id) return;
    anchor.current = null;
    const el = find(held.id);
    if (el) scroller.current!.scrollTop += el.getBoundingClientRect().top - held.top;
  }, [messages]);

  const older = useCallback(() => {
    const first = messages[0];
    if (!more || !first || anchor.current) return;
    anchor.current = { id: first.id, top: find(first.id)?.getBoundingClientRect().top ?? 0 };
    void loadMore(conversationId);
  }, [conversationId, messages, more]);

  // Opened from a search: read back until the message is here, then show it.
  useEffect(() => {
    if (!goTo || messages.length === 0) return;
    const el = find(goTo);
    if (el) {
      follow.current = false;
      el.scrollIntoView({ block: 'center' });
      el.dataset.found = 'true';
      setTimeout(() => delete el.dataset.found, 2000);
      onArrived();
    } else if (more) void loadMore(conversationId);
    else onArrived();
  }, [goTo, messages, more, conversationId, onArrived]);

  // A step that says nothing and shows nothing is not worth an empty line.
  const visible = messages.filter((m) => m.text.trim() || m.event || m.widget || m.toolCalls?.length || m.images?.length || m.attachments?.length);

  return (
    <div className="transcript-wrap">
      <div
        className="transcript"
        ref={scroller}
        role="log"
        aria-label="Conversation"
        tabIndex={0}
        onScroll={(e) => {
          const el = e.currentTarget;
          follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
          setAway(!follow.current);
          if (el.scrollTop < 400) older();
        }}
      >
        <div className="transcript__inner" ref={inner}>
          {more && (
            <button className="btn transcript__older" data-variant="quiet" onClick={older}>
              Earlier messages
            </button>
          )}
          {visible.map((message, i) => (
            <MessageView
              key={message.id}
              message={message}
              {...(i === 0 || dayOf(visible[i - 1]!.createdAt) !== dayOf(message.createdAt) ? { day: when(message.createdAt) } : {})}
              sender={message.fromAgentId ? (agentsById.get(message.fromAgentId) ?? null) : agent}
              inChannel={inChannel}
              agentsById={agentsById}
              showSteps={showSteps}
              onAnswer={onAnswer}
              onQuote={onQuote}
            />
          ))}
          {children}
        </div>
      </div>
      {away && (
        <button className="btn transcript__end" onClick={toEnd}>
          ↓ Latest
        </button>
      )}
    </div>
  );
}
