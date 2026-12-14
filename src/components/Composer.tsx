import { useEffect, useRef, useState } from 'react';
import type { Message } from '../../host/types';
import { ArrowUpIcon, CloseIcon, PaperclipIcon, StopIcon } from './Icons';

type Attachment = NonNullable<Message['attachments']>[number];
interface Draft {
  text: string;
  files: Attachment[];
}

/** What was typed in each conversation and not sent. Switching bots used to carry it over, or lose it. */
const drafts = new Map<string, Draft>();

const nameOf = (path: string) => path.split(/[\\/]/).pop() ?? path;

export function Composer({
  conversationId,
  name,
  working,
  onSend,
  onStop,
  insert,
  onInserted,
}: {
  conversationId: string;
  name: string;
  working: boolean;
  onSend: (text: string, files: Attachment[]) => Promise<void>;
  onStop: () => void;
  /** Text put in from outside: a quote, an idea that was clicked. */
  insert?: string;
  onInserted: () => void;
}) {
  const [draft, setDraft] = useState<Draft>(() => drafts.get(conversationId) ?? { text: '', files: [] });
  const [dragging, setDragging] = useState(false);
  const [error, setError] = useState('');
  const area = useRef<HTMLTextAreaElement>(null);
  const { text, files } = draft;

  const update = (next: Partial<Draft>) =>
    setDraft((cur) => {
      const merged = { ...cur, ...next };
      if (merged.text || merged.files.length) drafts.set(conversationId, merged);
      else drafts.delete(conversationId);
      return merged;
    });

  useEffect(() => {
    const el = area.current!;
    el.style.height = 'auto';
    el.style.height = `${Math.min(200, el.scrollHeight)}px`;
  }, [text]);

  useEffect(() => area.current?.focus(), []);

  useEffect(() => {
    if (!insert) return;
    update({ text: text ? `${text}\n${insert}` : insert });
    area.current?.focus();
    onInserted();
    // Only when something is put in, not on every key typed after it.
  }, [insert]);

  const attach = (added: { path: string; size?: number }[]) => {
    setDraft((cur) => {
      const fresh = added.filter((a) => a.path && !cur.files.some((f) => f.path === a.path)).map((a) => ({ path: a.path, name: nameOf(a.path), size: a.size ?? 0 }));
      const merged = { ...cur, files: [...cur.files, ...fresh] };
      drafts.set(conversationId, merged);
      return merged;
    });
  };

  /** A file from a folder has a path. A picture from the clipboard has none, and is given one. */
  const take = async (list: File[]) => {
    for (const file of list) attach([{ path: window.halo.filePath(file) || (await window.halo.pasteFile(file)), size: file.size }]);
  };

  const submit = async () => {
    const value = text.trim();
    if (!value && files.length === 0) return;
    update({ text: '', files: [] });
    setError('');
    try {
      await onSend(value, files);
    } catch (reason) {
      // What somebody wrote is not thrown away because sending it failed.
      update({ text, files });
      setError(`It was not sent: ${String((reason as Error).message ?? reason)}`);
    }
  };

  return (
    <div
      className="composer"
      data-dragging={dragging}
      onDragOver={(e) => {
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={(e) => !e.currentTarget.contains(e.relatedTarget as Node | null) && setDragging(false)}
      onDrop={(e) => {
        e.preventDefault();
        setDragging(false);
        void take([...e.dataTransfer.files]);
      }}
    >
      {files.length > 0 && (
        <div className="attachments">
          {files.map((file) => (
            <span className="attachment" key={file.path}>
              <PaperclipIcon size={12} />
              {file.name}
              <button onClick={() => update({ files: files.filter((f) => f.path !== file.path) })} aria-label={`Remove ${file.name}`}>
                <CloseIcon size={11} />
              </button>
            </span>
          ))}
        </div>
      )}
      {error && (
        <div className="composer__error" role="alert">
          {error}
        </div>
      )}
      <div className="composer__inner">
        <button className="icon-button" aria-label="Attach file" onClick={async () => attach((await window.halo.pickFiles()).map((path) => ({ path })))}>
          <PaperclipIcon />
        </button>
        <textarea
          ref={area}
          value={text}
          rows={1}
          placeholder={working ? `Add to what ${name} is doing` : `Message ${name}`}
          aria-label={`Message ${name}`}
          onChange={(e) => update({ text: e.target.value })}
          onKeyDown={(e) => {
            // Enter also finishes a word in an input method, and must not send half of it.
            if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing) return;
            e.preventDefault();
            void submit();
          }}
          onPaste={(e) => {
            if (e.clipboardData.files.length === 0) return;
            e.preventDefault();
            void take([...e.clipboardData.files]);
          }}
        />
        {working && (
          <button className="composer__send composer__stop" onClick={onStop} aria-label="Stop" title="Stop">
            <StopIcon />
          </button>
        )}
        <button className="composer__send" disabled={!text.trim() && files.length === 0} onClick={() => void submit()} aria-label="Send" title="Send">
          <ArrowUpIcon />
        </button>
      </div>
    </div>
  );
}
