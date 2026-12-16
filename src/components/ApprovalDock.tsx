import { useState } from 'react';
import { approvalScope, type ApprovalScope } from '../../host/commands';
import type { ApprovalDecision, ApprovalRequest } from '../../host/types';
import { WarningIcon } from './Icons';

/** What "Always" would remember, in the words of the rule it writes. */
function scopeSentence(scope: ApprovalScope): string {
  switch (scope.kind) {
    case 'command':
      return scope.exact ? 'Always and Never cover this exact command, for every bot.' : `Always and Never cover commands starting “${scope.text}”, for every bot.`;
    case 'folder':
      return `Always and Never cover files in ${scope.path}, for every bot.`;
    case 'host':
      return `Always and Never cover ${scope.host}, for every bot.`;
    case 'site':
      return `Always lets this bot open ${scope.site} from now on. Never keeps every bot away from it and all that is under it.`;
    case 'tool':
      return 'Always and Never cover this one tool, for every bot.';
    default:
      return 'This is asked every time.';
  }
}

/** One question a bot stopped on. Above the composer in its chat, and in the list of work. */
export function ApprovalDock({ approval, waiting = 1 }: { approval: ApprovalRequest; waiting?: number }) {
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const scope = approvalScope(approval);
  const respond = (decision: ApprovalDecision) => {
    setBusy(true);
    void window.halo.respondApproval(approval.id, decision).finally(() => setBusy(false));
  };

  return (
    <div className="approval-dock" role="group" aria-label={`Permission required: ${approval.summary}`}>
      <div className="approval-dock__title" role="alert">
        <WarningIcon size={14} />
        <span>{approval.question}</span>
        {waiting > 1 && <span className="approval-dock__count">1 of {waiting}</span>}
      </div>
      {approval.reason && <div className="approval-dock__subtitle">{approval.reason}</div>}
      <button className="approval-dock__disclosure" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        {open ? '⌄' : '›'} {approval.summary}
      </button>
      {open && <div className="approval__detail">{approval.detail || '(no detail)'}</div>}
      <div className="approval-dock__actions">
        <button className="btn" data-variant="primary" disabled={busy} onClick={() => respond('once')}>
          Allow once
        </button>
        <button className="btn" disabled={busy} onClick={() => respond('no')}>
          Don&apos;t allow
        </button>
        {scope.kind !== 'none' && (
          <span className="approval-dock__standing">
            <button className="btn" data-variant="quiet" disabled={busy} onClick={() => respond('always')}>
              Always
            </button>
            <button className="btn" data-variant="quiet" disabled={busy} onClick={() => respond('never')}>
              Never
            </button>
          </span>
        )}
      </div>
      <div className="approval-dock__subtitle">{scopeSentence(scope)}</div>
    </div>
  );
}
