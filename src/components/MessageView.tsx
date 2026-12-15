import { memo, useContext, useState, type ReactNode } from 'react';
import type { Agent, Message, ToolCallRecord, Widget } from '../../host/types';
import { Avatar } from './Avatar';
import { ClockIcon, CopyIcon, FileIcon, PaperclipIcon, ReplyIcon, SmileIcon, TrashIcon, WarningIcon } from './Icons';
import { Markdown, OpenFile, Speaker } from './Markdown';
import { clock } from './ui';

export interface MessageProps {
  message: Message;
  /** The day, above the first message of it. */
  day?: string;
  sender: Agent | null;
  inChannel: boolean;
  agentsById: Map<string, Agent>;
  showSteps: boolean;
  onAnswer: (value: string) => void;
  onQuote: (text: string) => void;
}

/** Drawn again only when the message itself changes, which is what keeps a long conversation quick. */
export const MessageView = memo(function MessageView(props: MessageProps) {
  const { message, day, sender, inChannel, agentsById, onAnswer } = props;
  const files = filesMade(message);
  return (
    <div className="msg-slot" data-message={message.id}>
      {day && <div className="day-divider">{day}</div>}
      {message.event ? (
        <EventLine message={message} agentsById={agentsById} />
      ) : (
        <div className="msg" data-role={message.role} aria-label={`${message.role === 'user' ? 'You' : (sender?.name ?? 'Bot')}, ${clock(message.createdAt)}`} role="group">
          {inChannel && message.role === 'agent' && sender && (
            <div className="msg__sender">
              <Avatar agent={sender} size={16} />
              <span>{sender.name}</span>
            </div>
          )}
          <Steps calls={message.toolCalls ?? []} open={props.showSteps} />
          {message.text.trim() && (
            <div className="bubble-row">
              <div className="bubble" data-role={message.role}>
                {message.role === 'agent' ? (
                  <Speaker.Provider value={message.fromAgentId}>
                    <Markdown text={message.text} />
                  </Speaker.Provider>
                ) : (
                  message.text
                )}
              </div>
              <Actions message={message} onQuote={props.onQuote} />
            </div>
          )}
          {files.length > 0 && <Files paths={files} {...(message.fromAgentId ? { agentId: message.fromAgentId } : {})} />}
          {message.widget && <Question widget={message.widget} conversationId={message.agentId} messageId={message.id} onAnswer={onAnswer} />}
          {message.images && message.images.length > 0 && (
            <div className="message-images" data-count={message.images.length}>
              {message.images.map((image) => (
                <button key={image.path} onClick={() => void window.halo.openPath(image.path)} aria-label={`Open picture${image.alt ? `: ${image.alt}` : ''}`}>
                  <img src={fileUrl(image.path)} alt={image.alt ?? ''} loading="lazy" />
                </button>
              ))}
            </div>
          )}
          {message.attachments && message.attachments.length > 0 && (
            <div className="attachments attachments--sent">
              {message.attachments.map((a) => (
                <button key={a.path} className="attachment" onClick={() => void window.halo.openPath(a.path)}>
                  <PaperclipIcon size={12} />
                  {a.name}
                </button>
              ))}
            </div>
          )}
          {message.reactions && message.reactions.length > 0 && (
            <div className="reactions">
              {message.reactions.map((r) => (
                <button className="reaction" key={r} title="Remove" onClick={() => void window.halo.reactToMessage(message.agentId, message.id, r)}>
                  {r}
                </button>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
});

export const fileUrl = (path: string) => `file://${encodeURI(path.replace(/\\/g, '/')).replace(/#/g, '%23').replace(/\?/g, '%3F')}`;

/** Files of its own box this message's work wrote, for opening straight from the chat. */
function filesMade(message: Message): string[] {
  const paths = (message.toolCalls ?? []).flatMap((call) =>
    call.files ??
    (call.status === 'done' && (call.name === 'Write' || call.name === 'Edit') && typeof call.args.path === 'string' && !/^([a-z]:|[\\/])/i.test(call.args.path) ? [call.args.path.replace(/\\/g, '/').replace(/^\.\//, '')] : []),
  );
  return [...new Set(paths)];
}

function Files({ paths, agentId }: { paths: string[]; agentId?: string }) {
  const openFile = useContext(OpenFile);
  return (
    <div className="made">
      {paths.slice(-6).map((path) => (
        <button className="made__file" key={path} onClick={() => openFile(path, agentId)} title={path}>
          <FileIcon size={14} />
          <span>{path.split('/').pop()}</span>
        </button>
      ))}
      {paths.length > 6 && <span className="made__more">and {paths.length - 6} more in Files</span>}
    </div>
  );
}

const EVENT_ICONS: Record<string, ReactNode> = { routine: <ClockIcon size={12} />, permission: <WarningIcon size={12} />, failure: <WarningIcon size={12} /> };

function EventLine({ message, agentsById }: { message: Message; agentsById: Map<string, Agent> }) {
  const event = message.event!;
  const [used, setUsed] = useState(false);
  const chipAgent = event.chipAgentId ? agentsById.get(event.chipAgentId) : undefined;
  return (
    <div className="system-event" data-kind={event.kind} {...(event.kind === 'failure' ? { role: 'alert' } : {})}>
      {EVENT_ICONS[event.kind]}
      <span>{event.label}</span>
      {event.chip && (
        <span className="system-event__chip" title={event.chip}>
          {chipAgent && <Avatar agent={chipAgent} size={13} />}
          {event.chip}
        </span>
      )}
      {event.action && !used && (
        <button
          className="btn system-event__action"
          onClick={() => {
            setUsed(true);
            void window.halo.resume(message.agentId);
          }}
        >
          {event.action.label}
        </button>
      )}
    </div>
  );
}

const QUICK_REACTIONS = ['👍', '🎉', '👀', '❤️', '😄'];

function Actions({ message, onQuote }: { message: Message; onQuote: (text: string) => void }) {
  const [picking, setPicking] = useState(false);
  const [copied, setCopied] = useState(false);
  const { agentId, id, text } = message;
  return (
    <div className="msg__meta">
      <span className="msg__actions">
        <span className="menu-anchor">
          <button className="icon-button icon-button--tiny" aria-label="Add reaction" aria-expanded={picking} onClick={() => setPicking((v) => !v)}>
            <SmileIcon size={13} />
          </button>
          {picking && (
            <>
              <span className="menu-scrim" onClick={() => setPicking(false)} />
              <span className="reaction-picker">
                {QUICK_REACTIONS.map((emoji) => (
                  <button
                    key={emoji}
                    onClick={() => {
                      void window.halo.reactToMessage(agentId, id, emoji);
                      setPicking(false);
                    }}
                  >
                    {emoji}
                  </button>
                ))}
              </span>
            </>
          )}
        </span>
        <button className="icon-button icon-button--tiny" aria-label="Quote in reply" title="Quote" onClick={() => onQuote(text)}>
          <ReplyIcon size={13} />
        </button>
        <button
          className="icon-button icon-button--tiny"
          aria-label="Copy message"
          title={copied ? 'Copied' : 'Copy'}
          data-active={copied}
          onClick={() => {
            void navigator.clipboard.writeText(text);
            setCopied(true);
            setTimeout(() => setCopied(false), 1200);
          }}
        >
          <CopyIcon size={13} />
        </button>
        <button className="icon-button icon-button--tiny" aria-label="Delete message" title="Delete" onClick={() => void window.halo.deleteMessage(agentId, id)}>
          <TrashIcon size={13} />
        </button>
      </span>
      <span>{clock(message.createdAt)}</span>
    </div>
  );
}

/** What was done, in one line that opens. */
function Steps({ calls, open }: { calls: ToolCallRecord[]; open: boolean }) {
  const [expanded, setExpanded] = useState(false);
  if (calls.length === 0) return null;
  const running = calls.findLast((c) => c.status === 'running');
  const failed = calls.filter((c) => c.status === 'error' || c.status === 'denied').length;
  const shown = open || expanded;
  return (
    <>
      {!open && (
        <button className="steps-chip" aria-expanded={expanded} onClick={() => setExpanded((v) => !v)}>
          {running ? describe(running) : `${calls.length} step${calls.length === 1 ? '' : 's'} · ${[...new Set(calls.map((c) => c.name))].slice(0, 4).join(', ')}`}
          {failed > 0 && <span className="steps-chip__failed">{failed} did not work</span>}
        </button>
      )}
      {shown && (
        <div className="tools">
          {calls.map((call) => (
            <ToolCard key={call.id} call={call} />
          ))}
        </div>
      )}
    </>
  );
}

const TELLING = ['command', 'url', 'path', 'query', 'text', 'name', 'selector', 'action', 'agent_id'];

function summary(call: ToolCallRecord): string {
  const args = call.args ?? {};
  const said = TELLING.map((key) => args[key]).find((v): v is string => typeof v === 'string' && v.trim() !== '');
  return (said ?? JSON.stringify(args)).replace(/\s+/g, ' ').slice(0, 140);
}

const describe = (call: ToolCallRecord) => `${call.name} ${summary(call)}`.slice(0, 90);
const STATUS = { running: 'running', done: 'done', error: 'failed', denied: 'not allowed' } as const;

function ToolCard({ call }: { call: ToolCallRecord }) {
  const [open, setOpen] = useState(false);
  const took = call.endedAt ? ` · ${Math.max(0.1, Math.round((call.endedAt - call.startedAt) / 100) / 10)} s` : '';
  return (
    <div className="tool-card" data-status={call.status}>
      <button className="tool-card__head" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        {call.status === 'running' && <span className="spinner" />}
        <span className="tool-card__name">{call.name}</span>
        <span className="tool-card__arg">{summary(call)}</span>
        <span className="tool-card__status">
          {STATUS[call.status]}
          {took}
        </span>
      </button>
      {open && (
        <div className="tool-card__body">
          <div className="tool-card__label">Asked for</div>
          {Object.entries(call.args ?? {}).map(([key, value]) => `${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`).join('\n') || '(nothing)'}
          {(call.error ?? call.result) && (
            <>
              <div className="tool-card__label">Got</div>
              {call.error ?? call.result}
            </>
          )}
        </div>
      )}
    </div>
  );
}

function Question({ widget, conversationId, messageId, onAnswer }: { widget: Widget; conversationId: string; messageId: string; onAnswer: (value: string) => void }) {
  const [custom, setCustom] = useState('');
  const [picked, setPicked] = useState('');
  const answered = widget.answered ?? picked;
  const own = answered && !widget.options.some((o) => o.value === answered);

  const pick = (value: string) => {
    if (answered) return;
    setPicked(value);
    // Written down, so the buttons do not come back when the chat is opened again.
    void window.halo.answerWidget(conversationId, messageId, value);
    onAnswer(value);
  };

  return (
    <div className="widget">
      <div className="widget__prompt">{widget.prompt}</div>
      <div className="widget__options">
        {widget.options.map((option) => (
          <button
            key={option.value}
            className="btn"
            {...(option.style && option.style !== 'default' ? { 'data-variant': option.style } : {})}
            data-picked={answered === option.value}
            disabled={Boolean(answered)}
            onClick={() => pick(option.value)}
          >
            {answered === option.value ? '✓ ' : ''}
            {option.label}
          </button>
        ))}
      </div>
      {own && <div className="widget__own">You answered: {answered}</div>}
      {widget.allowCustom && !answered && (
        <form
          className="widget__custom"
          onSubmit={(e) => {
            e.preventDefault();
            if (custom.trim()) pick(custom.trim());
          }}
        >
          <input className="input" value={custom} placeholder="Or type your own answer" aria-label="Your own answer" onChange={(e) => setCustom(e.target.value)} />
        </form>
      )}
    </div>
  );
}
