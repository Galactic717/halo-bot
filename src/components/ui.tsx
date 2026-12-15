// The few controls every screen shares, done once so they all work from the keyboard.
import { useEffect, useRef, useState, type ReactNode } from 'react';

export function Switch({ on, label, disabled, onChange }: { on: boolean; label: string; disabled?: boolean; onChange: (on: boolean) => void }) {
  return <button type="button" className="switch" role="switch" aria-checked={on} data-on={on} aria-label={label} disabled={disabled} onClick={() => onChange(!on)} />;
}

const FOCUSABLE = 'button:not(:disabled), input:not(:disabled), textarea:not(:disabled), select:not(:disabled), a[href], [tabindex="0"]';

let dialogs = 0;
let covered = false;
/** A bot's page is a native view above this one: it has to be told when something is drawn over it. */
function dialogCount(change: 1 | -1) {
  dialogs += change;
  // Asked once the window has settled: one dialog giving way to another is not a moment without any.
  queueMicrotask(() => {
    if (covered === dialogs > 0) return;
    covered = dialogs > 0;
    void window.halo.computerSuspend(covered);
  });
}

/** A dialog over the window: Escape closes it, Tab stays in it, and focus goes back to where it was. */
export function Dialog({ label, className = '', onClose, children }: { label: string; className?: string; onClose: () => void; children: ReactNode }) {
  const panel = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;

  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    const el = panel.current!;
    if (!el.contains(document.activeElement)) el.focus();
    const onKey = (e: KeyboardEvent) => {
      // The dialog opened last is the one the key is for.
      if ([...document.querySelectorAll('[role="dialog"]')].at(-1) !== el) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        close.current();
      }
      if (e.key !== 'Tab') return;
      const stops = [...el.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((s) => s.offsetParent);
      const edge = e.shiftKey ? stops[0] : stops.at(-1);
      if (stops.length && (document.activeElement === edge || !el.contains(document.activeElement))) {
        e.preventDefault();
        (e.shiftKey ? stops.at(-1) : stops[0])!.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    dialogCount(1);
    return () => {
      dialogCount(-1);
      document.removeEventListener('keydown', onKey);
      before?.focus?.();
    };
  }, []);

  return (
    <div className="modal-backdrop" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={`modal ${className}`} role="dialog" aria-modal="true" aria-label={label} tabIndex={-1} ref={panel}>
        {children}
      </div>
    </div>
  );
}

/** "3 min", "2 h 5 min": how long something has been going on. */
export function duration(seconds: number): string {
  if (seconds < 60) return `${Math.max(0, Math.round(seconds))} s`;
  const minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

export function fileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  return bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export const clock = (at: number) => new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

/** "14:05" today, "Tue 14:05" this week, the date otherwise. */
export function when(at: number): string {
  const days = Math.round((new Date(at).setHours(0, 0, 0, 0) - new Date().setHours(0, 0, 0, 0)) / 86_400_000);
  if (days === 0) return clock(at);
  if (days === 1) return `tomorrow ${clock(at)}`;
  if (days === -1) return `yesterday ${clock(at)}`;
  return Math.abs(days) < 7 ? `${new Date(at).toLocaleDateString('en-GB', { weekday: 'short' })} ${clock(at)}` : new Date(at).toLocaleDateString();
}

/** A text box that saves when you are done with it, not on every key: half an address is not an address. */
export function TextSetting({ value, onSave, ...rest }: { value: string; onSave: (value: string) => void } & Omit<React.InputHTMLAttributes<HTMLInputElement>, 'value' | 'onChange' | 'onBlur'>) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  return (
    <input
      className="input"
      {...rest}
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => draft !== value && onSave(draft.trim())}
      onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()}
    />
  );
}

/** A number within limits, put right when you leave the box. Corrected on every key, "12" could not be typed past the "1". */
export function NumberSetting({ value, min, max, onSave, empty, ...rest }: { value: number; min: number; max: number; onSave: (value: number) => void; /** What an empty box means, when it means something. */ empty?: number } & Omit<React.InputHTMLAttributes<HTMLInputElement>, 'value' | 'min' | 'max' | 'onChange' | 'onBlur'>) {
  const shown = value === empty ? '' : String(value);
  const [draft, setDraft] = useState(shown);
  useEffect(() => setDraft(shown), [shown]);
  const save = () => {
    const next = draft.trim() === '' ? (empty ?? value) : Math.min(max, Math.max(min, Math.round(Number(draft)) || min));
    setDraft(next === empty ? '' : String(next));
    if (next !== value) onSave(next);
  };
  return <input className="input" type="number" min={min} max={max} {...rest} value={draft} onChange={(e) => setDraft(e.target.value)} onBlur={save} onKeyDown={(e) => e.key === 'Enter' && e.currentTarget.blur()} />;
}
