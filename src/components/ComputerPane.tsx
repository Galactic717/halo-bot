import { useEffect, useRef, useState } from 'react';
import type { ComputerState, ControlView } from '../App';
import { CloseIcon, RefreshIcon, RecordIcon } from './Icons';

interface Teaching {
  agentId: string;
  seconds: number;
  steps: number;
}

interface ComputerPaneProps {
  agentId: string;
  name: string;
  state: ComputerState;
  /** Owned by the app, not by this pane: a recording outlives the pane being closed and reopened. */
  teaching: Teaching | null;
  onTeaching: (teaching: Teaching | null) => void;
  /** Who is driving. While a person holds the wheel every bot action on this browser is refused. */
  control: ControlView;
  onControl: (next: Partial<ControlView>) => void;
  onClose: () => void;
}

function formatSeconds(total: number): string {
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

/**
 * The bot's screen. The actual page is an Electron WebContentsView owned by the main
 * process; this component only reserves the rectangle and tells main where it is.
 */
export function ComputerPane({ agentId, name, state, teaching, onTeaching, control, onControl, onClose }: ComputerPaneProps) {
  const host = useRef<HTMLDivElement>(null);
  const [url, setUrl] = useState(state.url);

  useEffect(() => setUrl(state.url), [state.url]);

  // Control belongs to the browser, not to this pane: a request made while the pane was closed is
  // still live when it opens.
  useEffect(() => {
    void window.halo.control(agentId).then((state) => onControl({ holder: state.holder, requested: state.requested }));
  }, [agentId]);

  const recording = Boolean(teaching);
  useEffect(() => {
    if (!recording) return;
    const timer = setInterval(() => {
      void window.halo.teachStatus().then((status) => onTeaching(status));
    }, 1000);
    return () => clearInterval(timer);
  }, [recording, onTeaching]);

  useEffect(() => {
    const el = host.current;
    if (!el) return;
    const report = () => {
      const r = el.getBoundingClientRect();
      const bounds = {
        x: Math.round(r.x),
        y: Math.round(r.y),
        width: Math.round(r.width),
        height: Math.round(r.height),
      };
      void window.halo.computerShow(agentId, bounds);
    };
    report();
    const observer = new ResizeObserver(report);
    observer.observe(el);
    window.addEventListener('resize', report);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', report);
    };
  }, [agentId]);

  return (
    <div className="chat">
      {/*
        One browser, one driver. A bot that hits a sign-in asks for the wheel; while a person holds
        it, every action the bot tries is refused rather than queued, because two drivers on one page
        is how a bot presses Confirm on a form somebody was still filling in.
      */}
      <div className="control-bar" data-holder={control.holder} data-requested={control.requested}>
        <span className="control-bar__text">
          {control.holder === 'human'
            ? `You are driving. ${name} cannot touch this page until you give it back.`
            : control.requested
              ? control.instruction || `${name} needs you to do something here.`
              : `${name} is driving. Take over to sign in, or to do a step yourself.`}
        </span>
        <button
          className="btn"
          data-variant={control.holder === 'human' || control.requested ? 'primary' : undefined}
          onClick={async () => {
            const taking = control.holder === 'bot';
            await (taking ? window.halo.takeControl(agentId) : window.halo.releaseControl(agentId));
            onControl({ holder: taking ? 'human' : 'bot', requested: false });
          }}
        >
          {control.holder === 'human' ? 'Give it back' : 'Take over'}
        </button>
      </div>
      <div className="computer-bar">
        <input
          className="computer-url"
          value={url}
          onChange={(e) => setUrl(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void window.halo.computerNavigate(agentId, url);
          }}
          aria-label="Address"
        />
        <button className="icon-button" onClick={() => void window.halo.computerNavigate(agentId, url)} aria-label="Go to this address" title="Go">
          <RefreshIcon />
        </button>
        {teaching ? (
          <button
            className="btn teach-btn"
            data-recording="true"
            onClick={async () => {
              onTeaching(null);
              await window.halo.teachStop();
            }}
            aria-label="Stop and save recording"
          >
            <span className="rec-dot" />
            {formatSeconds(teaching.seconds)} · {teaching.steps} steps · Stop &amp; teach
          </button>
        ) : (
          <button
            className="btn teach-btn"
            onClick={async () => {
              await window.halo.teachStart(agentId);
              onTeaching({ agentId, seconds: 0, steps: 0 });
            }}
            aria-label="Teach a task"
          >
            <RecordIcon size={13} /> Teach a task
          </button>
        )}
        <button className="icon-button" onClick={onClose} aria-label="Close computer">
          <CloseIcon />
        </button>
      </div>
      <div className="computer-host" ref={host} data-recording={recording} />
    </div>
  );
}
